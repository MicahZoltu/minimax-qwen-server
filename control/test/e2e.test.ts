import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAccountsStore } from "../src/accounts.ts";
import { Auth } from "../src/auth.ts";
import { hostScriptPath } from "../src/config.ts";
import { CONTENT_FIRST_BYTE_TIMEOUT_MS, createContentProxy } from "../src/content-proxy.ts";
import { MAX_CONCURRENT_CONTENT_STREAMS, MAX_MEDIA_BYTES, type ControlConstants } from "../src/constants.ts";
import { createInstanceRecordStore } from "../src/instance-record.ts";
import { createJobStore } from "../src/jobs.ts";
import { createBillingClient } from "../src/massed/billing.ts";
import { createLoginAttempts } from "../src/login-attempts.ts";
import { engineExcerptDeadline } from "../src/models/support.ts";
import { TELA_MODEL } from "../src/model-identity.ts";
import { TelaAdapter, createTelaHealthProbe } from "../src/models/tela.ts";
import { HostAdmission, SshHostStatusProvider } from "../src/queue/admission.ts";
import { QueueDispatcher, type AdapterRegistry } from "../src/queue/dispatcher.ts";
import { createHostDelivery, hostStateRecordPath } from "../src/provisioner/host-delivery.ts";
import { MutableControlKeyRegistrationState } from "../src/provisioner/control-key.ts";
import { createProvisioner } from "../src/provisioner/instance.ts";
import { MutablePrerequisiteState } from "../src/provisioner/prerequisites.ts";
import { createWatchdog } from "../src/provisioner/watchdog.ts";
import { resolveSshUser } from "../src/remote/ssh.ts";
import { createStagedInputBytes, createStagedInputDiscarder } from "../src/staged-inputs.ts";
import { createSessionStore } from "../src/sessions.ts";
import { SseHub } from "../src/sse.ts";
import { createTelaApiKey } from "../src/tela-api-key.ts";
import { toJobView } from "../src/routes/shared.ts";import { listOutputs } from "../src/outputs.ts";
import { buildApp, type App } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
import { createMassedClient } from "../src/massed/client.ts";
import { MemorySecretsStore } from "../src/secrets.ts";

import { hostPayloadArchivePath, hostSecretsPath } from "../src/provisioner/host-delivery.ts";
import { IdleWatchdog, TeardownGate } from "../src/provisioner/watchdog.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import type { Settings } from "../src/types.ts";
import {
	FakeFileAccess,
	FakeHostSsh,
	FakeTunnel,
	immediateSleep,
	makeConfigFiles,
	makePaths,
	makeConstants,
	makeRuntimeSettingsStore,
	RecordingFetch,
	requireArray,
	requireNumber,
	requireRecord,
	requireString,
	WEB_DIR,
} from "./fakes.ts";
import { defaultInstance, MockMassed } from "./mock-massed.ts";
import { MockTela } from "./mock-tela.ts";

const MINUTE = 60_000;
const MASSED_BASE_URL = "https://massed.test";
// The command the watchdog's host teardown runs on the instance, whose script sits in the payload directory the constants name.
const TEARDOWN_SCRIPT = hostScriptPath(makeConstants().host.payloadDir, makeConstants().host.teardownScript);
const HOST_TEARDOWN_COMMAND = `if [ -f '${TEARDOWN_SCRIPT}' ]; then bash '${TEARDOWN_SCRIPT}'; fi`;

class FakeClock {
	now: number;
	constructor(now: number) {
		this.now = now;
	}
	clock = (): number => this.now;
	sleep = async (ms: number): Promise<void> => {
		this.now += ms;
	};
}

interface E2E {
	massed: MockMassed;
	tela: MockTela;
	ssh: FakeHostSsh;
	tunnels: FakeTunnel;
	fetch: RecordingFetch;
	settings: Settings;
	constants: ControlConstants;
	app: App;
}

function seedMassed(massed: MockMassed): void {
	massed.instances = [defaultInstance("instance-uuid-1")];
	massed.override("POST", "/instance/terminate", () => {
		massed.instances = [];
		return { status: 202, body: { response: {} } };
	});
}

async function setup(statuses: string[] = ["completed"]): Promise<E2E> {
	const massed = new MockMassed({ sleep: immediateSleep });
	const tela = new MockTela({ statuses });
	seedMassed(massed);
	const ssh = new FakeHostSsh();
	const tunnels = new FakeTunnel();
	const recordingFetch = new RecordingFetch(tela.fetch);
	// The settings come from the store the app writes its generated control-plane key into, so a launch reads the public line of the key this run actually registered with the mock vendor.
	const secrets = new MemorySecretsStore();
	// A deployment with a Hugging Face token stored is the one a launch command must keep the credential out of, so the fixture stores one.
	secrets.write("hfToken", "hf-secret");
	// The probe recorded this instance's host key under its uuid, which is what lets the payload and the secrets document cross the channel.
	const paths = makePaths("/control-e2e-test");
	const files = new FakeFileAccess();
	files.files.set(
		makeConstants().ssh.knownHostsPath,
		new TextEncoder().encode("instance-uuid-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpin\n"),
	);
	// A launch delivers the payload the instance boots, so the payload source carries the bootstrap script a launch ships.
	files.files.set(
		join(paths.host, "bootstrap.sh"),
		new TextEncoder().encode("#!/usr/bin/env bash\n"),
	);
	const configFiles = makeConfigFiles();
	const settingsStore = makeRuntimeSettingsStore(configFiles, secrets);
	settingsStore.update({ web: { publicOrigin: "https://control.example:8443" } });
	const settings = settingsStore.get();
	const constants = makeConstants({
		provision: { bootTimeoutSec: 5, sshTimeoutSec: 5, teardownTimeoutSec: 5 },
	});
	const massedConfig = { baseUrl: MASSED_BASE_URL, token: "test-token" };
	const logger = new Logger("error", () => {}, null);
	const now = (): number => Date.now();
	const massedClient = createMassedClient(massedConfig, undefined, {
		fetch: massed.fetch,
			random: () => 1,
		sleep: immediateSleep,
	});
	// The composition root the real main assembles, over the in-memory stand-ins for the vendor, the host, the filesystem, and the clock.
	const telaApiKey = createTelaApiKey({ path: paths.telaApiKeyPath, files: configFiles, randomKey: () => "f".repeat(64) });
	const records = createInstanceRecordStore({ path: paths.instancePath, files: configFiles, now });
	const accounts = createAccountsStore({ path: paths.usersConfigPath, files: configFiles, now });
	const sessions = createSessionStore({ now });
	const auth = new Auth({
		accounts,
		sessions,
		loginAttempts: createLoginAttempts({ now }),
		now,
		config: {
			sessionHours: constants.web.sessionHours,
			maxLoginAttempts: constants.security.maxLoginAttempts,
			lockoutMinutes: constants.security.lockoutMinutes,
		},
	});
	const sse = new SseHub();
	const gate = new TeardownGate();
	const queue = createJobStore({ now });
	const stagedInputs = createStagedInputBytes();
	const controlKeyRegistration = new MutableControlKeyRegistrationState();
	const operatorLocalValues = () => ({
		privateKeyPath: settingsStore.get().ssh.privateKeyPath,
		controlPath: null,
		knownHostsPath: constants.ssh.knownHostsPath,
		loginUser: resolveSshUser(records.current()?.sshUser ?? null, constants.ssh.user),
	});
	const hostStatus = new SshHostStatusProvider({
		transport: ssh,
		statusScript: hostScriptPath(constants.host.payloadDir, constants.host.statusScript),
		operatorLocalValues,
	});
	const telaBaseUrl = (): string => `http://127.0.0.1:${constants.ssh.tunnels[TELA_MODEL]}`;
	const adapters: AdapterRegistry = {
		get: (model) =>
			model === TELA_MODEL
				? new TelaAdapter({
						baseUrl: telaBaseUrl,
						apiKey: () => telaApiKey.telaApiKey(),
						fetch: recordingFetch.fetch,
						stagedInputs,
						logger,
						excerptReadDeadline: () => engineExcerptDeadline(now),
					})
				: undefined,
	};
	const provisioner = createProvisioner({
		records,
		massed: massedClient,
		ssh,
		tunnels,
		settings,
		constants,
		gate,
		settingsProvider: settingsStore,
		hub: sse,
		logger,
		clock: now,
		sleep: immediateSleep,
		random: () => 1,
		telaApiKey,
		hfTokenProvider: () => secrets.read("hfToken"),
		hostDelivery: createHostDelivery({
			ssh,
			files,
			hostDir: paths.host,
			payloadDir: constants.host.payloadDir,
			bootstrapScript: constants.host.bootstrapScript,
			stateRecordPath: hostStateRecordPath(),
			knownHostsPath: constants.ssh.knownHostsPath,
			logger,
			operatorLocalValues,
		}),
		controlKeyRegistration,
	});
	const watchdog = createWatchdog({
		queue,
		hub: sse,
		provisioner,
		constants,
		gate,
		ssh,
		logger,
		clock: now,
		sleep: immediateSleep,
	});
	const dispatcher = new QueueDispatcher({
		store: queue,
		accounts,
		admission: new HostAdmission(hostStatus),
		adapters,
		instance: {
			status: () => provisioner.current()?.status ?? "absent",
			exclusive: () => gate.exclusive(),
			ensureInstance: () => provisioner.ensureInstance(),
		},
		hub: sse,
		presenter: { queue: () => queue.list().map((job) => toJobView(accounts, job)) },
		logger,
		fetch: recordingFetch.fetch,
		clock: now,
		discardStaged: createStagedInputDiscarder(stagedInputs, queue),
		config: {
			resumeInterrupted: true,
			jobTimeoutMs: constants.queue.defaultTimeoutSec * 1000,
			maxAttempts: constants.queue.maxAttempts,
		},
	});
	const app = await buildApp({
		settings,
		settingsStore,
		secrets,
		configFiles,
		constants,
		paths,
		webDir: WEB_DIR,
		files,
		logger,
		logs: createLogBuffer(),
		contentProxy: createContentProxy({
			fetch: recordingFetch.fetch,
			baseUrl: telaBaseUrl,
			apiKey: () => telaApiKey.telaApiKey(),
			maxStreamBytes: MAX_MEDIA_BYTES,
			maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
			firstByteTimeoutMs: CONTENT_FIRST_BYTE_TIMEOUT_MS,
		}),
		records,
		stagedInputs,
		accounts,
		sessions,
		auth,
		sse,
		ssh,
		tunnels,
		massed: massedClient,
		billing: createBillingClient(massedConfig, logger, { fetch: massed.fetch, random: () => 1, sleep: immediateSleep }),
		credentials: { test: async () => [] },
		queue,
		admission: new HostAdmission(hostStatus),
		hostStatus,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		engine: createTelaHealthProbe({
			fetch: recordingFetch.fetch,
			baseUrl: telaBaseUrl,
			apiKey: () => telaApiKey.telaApiKey(),
			clock: now,
		}),
		telaApiKey,
		prerequisites: new MutablePrerequisiteState(),
		controlKeyRegistration,
		fetch: recordingFetch.fetch,
		now,
		adminPassword: "secret",
	});
	const admin = app.context.accounts.getUserByUsername("admin");
	if (admin !== null) app.context.accounts.updateUser(admin.id, { mustChangePassword: false });
	return { massed, tela, ssh, tunnels, fetch: recordingFetch, settings, constants, app };
}

async function teardown(e2e: E2E): Promise<void> {
	await e2e.app.stop();
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://control.test${path}`, init);
}

// The HTTP surface tests drive the real router, so they sign in the way the page does and reuse the session cookie it sets.
async function adminCookie(context: App["context"]): Promise<string> {
	const login = await context.router.handle(
		request("/api/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ username: "admin", password: "secret" }),
		}),
	);
	expect(login.status).toBe(200);
	const setCookie = login.headers.get("set-cookie") ?? "";
	const cookie = setCookie.split(";")[0] ?? "";
	expect(cookie.startsWith(`${COOKIE_NAME}=`)).toBe(true);
	return cookie;
}

async function drain(e2e: E2E, max = 100): Promise<void> {
	const dispatcher = e2e.app.context.dispatcher;
	const queue = e2e.app.context.queue;
	for (let i = 0; i < max; i += 1) {
		const running = queue.list({ status: "running" }).length > 0;
		if (!dispatcher.isBusy() && queue.depth() === 0 && !running) return;
		await dispatcher.pump();
		await immediateSleep(0);
	}
	throw new Error("queue did not drain");
}

function stringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		out.push(entry);
	}
	return out;
}

function launchBody(value: unknown): { command: string; sshKeys: string[] } {
	if (typeof value !== "object" || value === null) throw new Error("launch body is not an object");
	if (!("command" in value) || typeof value.command !== "string") {
		throw new Error("launch body has no command");
	}
	const sshKeys = "sshKeys" in value ? stringArray(value.sshKeys) : null;
	if (sshKeys === null) throw new Error("launch body has malformed sshKeys");
	return { command: value.command, sshKeys };
}

let e2e: E2E | null = null;

beforeEach(() => {
	e2e = null;
});

afterEach(async () => {
	if (e2e !== null) {
		await teardown(e2e);
		e2e = null;
	}
});

describe("e2e: provisioning lifecycle", () => {
	test("launches through the real MassedHttpClient and reaches ready", async () => {
		e2e = await setup();
		const record = await e2e.app.context.provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.uuid).toBe("instance-uuid-1");
		expect(record.ip).toBe("203.0.113.10");
		expect(record.readyAt).not.toBeNull();

		const launch = e2e.massed.requests.find((entry) => entry.path === "/instance/launch");
		expect(launch).toBeDefined();
		if (launch === undefined) throw new Error("launch request was not recorded");
		const body = launchBody(launch.body);
		const payloadDir = e2e.constants.host.payloadDir;
		expect(body.sshKeys).toEqual(["tela control"]);
		// The startup command the vendor stores carries no credential and no control-plane address: the instance is served over the SSH channel the control plane opens to it.
		expect(body.command).toContain("bootstrap.sh");
		expect(body.command).toContain(`HOST_SECRETS_FILE='${hostSecretsPath(payloadDir)}'`);
		expect(body.command).not.toContain("CONTROL_URL");
		expect(body.command).not.toContain("hf-secret");

		// The secrets document and then the payload archive cross the channel on standard input, in that order, so a boot that starts on the archive finds the secrets beside it.
		expect(e2e.ssh.pushed).toHaveLength(2);
		expect(e2e.ssh.pushed[0]?.command).toContain(hostSecretsPath(payloadDir));
		expect(e2e.ssh.pushed[1]?.command).toContain(hostPayloadArchivePath(payloadDir));
		const secrets = e2e.ssh.pushed[0]?.bytes ?? new Uint8Array();
		expect(new TextDecoder().decode(secrets)).toContain("TELA_API_KEY=");
		expect(new TextDecoder().decode(secrets)).toContain("HF_TOKEN=");
		// Neither push may record a host key: the probe recorded the pin first and every credential-carrying connection only verifies it.
		expect(e2e.ssh.pushed.every((push) => push.acceptNewHostKey === undefined)).toBe(true);
		expect(e2e.ssh.pushed[0]?.command).not.toContain("TELA_API_KEY");

		expect(e2e.tunnels.named).toEqual(["tela"]);
		expect(e2e.ssh.execCalls).toContain("true");
		expect(e2e.ssh.execCalls.some((command) => command.includes("status.sh"))).toBe(true);
	});
});

describe("e2e: queue with real adapters", () => {
	test("runs two tela renders at global concurrency 1 and attributes outputs", async () => {
		e2e = await setup();
		await e2e.app.context.provisioner.ensureInstance();
		const alice = e2e.app.context.accounts.createUser({ username: "alice", passwordHash: "h" }).id;
		const bob = e2e.app.context.accounts.createUser({ username: "bob", passwordHash: "h" }).id;
		const queue = e2e.app.context.queue;
		const dispatcher = e2e.app.context.dispatcher;

		const first = queue.enqueue({
			ownerUserId: alice,
			model: "tela",
			kind: "video",
			params: { request: { prompt: "x" } },
		});
		const second = queue.enqueue({
			ownerUserId: bob,
			model: "tela",
			kind: "video",
			params: { request: { prompt: "y" } },
		});

		await dispatcher.pump();
		expect(queue.get(first.id)?.status).toBe("completed");
		expect(queue.get(second.id)?.status).toBe("queued");
		expect(dispatcher.isBusy()).toBe(false);

		await dispatcher.pump();
		expect(queue.get(second.id)?.status).toBe("completed");
		expect(dispatcher.isBusy()).toBe(false);

		expect(e2e.tela.maxActiveRequests).toBe(1);

		const adapterPaths = e2e.fetch.calls.map((url) => new URL(url).pathname);
		expect(adapterPaths).toContain("/health");
		expect(adapterPaths).toContain("/v1/videos");
		expect(adapterPaths.some((path) => path.startsWith("/v1/videos/video-"))).toBe(true);
		expect(adapterPaths.some((path) => path.endsWith("/content"))).toBe(false);

		const outputs = listOutputs(queue);
		expect(outputs).toHaveLength(2);
		const byJob = new Map(outputs.map((output) => [output.jobId, output]));
		const firstOutput = byJob.get(first.id);
		const secondOutput = byJob.get(second.id);
		expect(firstOutput?.mime).toBe("video/mp4");
		expect(secondOutput?.mime).toBe("video/mp4");
		expect(e2e.app.context.accounts.getUser(firstOutput?.ownerUserId ?? 0)?.username).toBe("alice");
		expect(e2e.app.context.accounts.getUser(secondOutput?.ownerUserId ?? 0)?.username).toBe("bob");
		expect(firstOutput?.state).toBe("available");
		expect(secondOutput?.state).toBe("available");
	});

	test("runs a tela render against the mock tela endpoints", async () => {
		e2e = await setup();
		await e2e.app.context.provisioner.ensureInstance();
		const carol = e2e.app.context.accounts.createUser({ username: "carol", passwordHash: "h" }).id;
		const queue = e2e.app.context.queue;
		const job = queue.enqueue({
			ownerUserId: carol,
			model: "tela",
			kind: "workflow",
			params: { request: { prompt: "z" } },
		});

		await drain(e2e);

		expect(queue.get(job.id)?.status).toBe("completed");
		expect(e2e.tela.requests.some((entry) => entry.method === "POST" && entry.path === "/v1/videos")).toBe(true);
		expect(e2e.tela.requests.some((entry) => entry.path.startsWith("/v1/videos/video-"))).toBe(true);
		expect(e2e.tela.requests.some((entry) => entry.path.endsWith("/content"))).toBe(false);

		const outputs = listOutputs(queue, { jobId: job.id });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.mime).toBe("video/mp4");
		expect(outputs[0]?.filename).toBe(`${job.id}.mp4`);
		expect(e2e.app.context.accounts.getUser(outputs[0]?.ownerUserId ?? 0)?.username).toBe("carol");
	});
});

describe("e2e: on-demand provisioning", () => {
	test("provisions the instance from the dispatcher when a job is queued", async () => {
		e2e = await setup();
		const alice = e2e.app.context.accounts.createUser({ username: "alice", passwordHash: "h" }).id;
		const job = e2e.app.context.queue.enqueue({
			ownerUserId: alice,
			model: "tela",
			kind: "t2i",
			params: { request: { prompt: "x" } },
		});

		expect(e2e.app.context.provisioner.current()).toBeNull();
		await drain(e2e);

		expect(e2e.app.context.provisioner.current()?.status).toBe("ready");
		expect(e2e.massed.requests.some((entry) => entry.path === "/instance/launch")).toBe(true);
		expect(e2e.app.context.queue.get(job.id)?.status).toBe("completed");
	});
});

describe("e2e: idle teardown", () => {
	test("tears down host then terminates after idleMinutes, but never while busy", async () => {
		e2e = await setup();
		const record = await e2e.app.context.provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		if (record.readyAt === null) throw new Error("instance has no readyAt");
		const base = Date.parse(record.readyAt);
		const clock = new FakeClock(base);
		const provisioner = e2e.app.context.provisioner;
		const queue = e2e.app.context.queue;
		const watchdog = new IdleWatchdog({
			queue,
			hub: e2e.app.context.sse,
			provisioner,
			constants: e2e.constants,
			ssh: e2e.ssh,
			gate: new TeardownGate(),
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		const alice = e2e.app.context.accounts.createUser({ username: "alice", passwordHash: "h" }).id;
		const job = queue.enqueue({ ownerUserId: alice, model: "tela", kind: "t2va", params: {} });

		const past = base + (e2e.constants.watchdog.idleMinutes + 1) * MINUTE;
		let decision = await watchdog.runOnce(past);
		expect(decision.action).toBe("none");
		expect(decision.reason).toBe("queue non-empty");
		expect(e2e.ssh.teardownCalls).toHaveLength(0);
		expect(e2e.massed.requests.some((entry) => entry.path === "/instance/terminate")).toBe(false);

		queue.setStatus(job.id, "running");
		decision = await watchdog.runOnce(past);
		expect(decision.action).toBe("none");
		expect(decision.reason).toBe("job running");
		expect(e2e.ssh.teardownCalls).toHaveLength(0);
		expect(e2e.massed.requests.some((entry) => entry.path === "/instance/terminate")).toBe(false);

		queue.settle(job.id, "completed");
		decision = await watchdog.runOnce(past);
		expect(decision.action).toBe("teardown");
		expect(e2e.ssh.teardownCalls).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(e2e.massed.requests.some((entry) => entry.path === "/instance/terminate")).toBe(true);
		expect(provisioner.current()).toBeNull();
	});
});

describe("e2e: HTTP surface", () => {
	test("drives login, queue submission, and outputs through the router", async () => {
		e2e = await setup();
		await e2e.app.context.provisioner.ensureInstance();
		const context = e2e.app.context;

		const login = await context.router.handle(
			request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "secret" }),
			}),
		);
		expect(login.status).toBe(200);
		const setCookie = login.headers.get("set-cookie") ?? "";
		const cookie = setCookie.split(";")[0] ?? "";
		expect(cookie.startsWith(`${COOKIE_NAME}=`)).toBe(true);

		const submit = await context.router.handle(
			request("/api/queue", {
				method: "POST",
				headers: {
					cookie,
					"content-type": "application/json",
					[CSRF_HEADER]: "1",
				},
				body: JSON.stringify({
					model: "tela",
					kind: "t2i",
					params: { request: { prompt: "x" }, tag: "demo" },
				}),
			}),
		);
		expect(submit.status).toBe(201);
		const submitBody = requireRecord(await submit.json(), "submit body");
		const jobId = requireString(requireRecord(submitBody.job, "job").id, "job id");

		await drain(e2e);

		const queueRes = await context.router.handle(request("/api/queue", { headers: { cookie } }));
		const queueBody = requireRecord(await queueRes.json(), "queue body");
		const jobs = requireArray(queueBody.jobs, "jobs").map((entry) => requireRecord(entry, "job"));
		const job = jobs.find((entry) => requireString(entry.id, "job id") === jobId);
		expect(job?.status).toBe("completed");
		expect(job?.owner).toBe("admin");
		expect(job?.tag).toBe("demo");

		const outputsRes = await context.router.handle(request("/api/outputs", { headers: { cookie } }));
		const outputsBody = requireRecord(await outputsRes.json(), "outputs body");
		const outputs = requireArray(outputsBody.outputs, "outputs").map((entry) =>
			requireRecord(entry, "output"),
		);
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.owner).toBe("admin");
		expect(outputs[0]?.model).toBe("tela");
		expect(outputs[0]?.mime).toBe("video/mp4");

		const outputId = requireNumber(outputs[0]?.id, "output id");
		const content = await context.router.handle(
			request(`/api/outputs/${outputId}/content`, { headers: { cookie } }),
		);
		expect(content.status).toBe(200);
		expect(content.headers.get("content-type")).toBe("video/mp4");
		expect(content.headers.get("content-disposition")).toBe(`attachment; filename="${jobId}.mp4"`);
		expect(await content.text()).toBe("mock-mp4");
		expect(e2e.fetch.calls.some((url) => new URL(url).pathname.endsWith("/content"))).toBe(true);
	});

	test("answers a restart refusal with the redacted Massed transport failure", async () => {
		e2e = await setup();
		const context = e2e.app.context;
		await context.provisioner.ensureInstance();
		const cookie = await adminCookie(context);
		e2e.massed.override("POST", "/instance/restart", () => ({
			networkError: "connect ECONNREFUSED 203.0.113.9:443 for TELA_API_KEY='restart-conflict-secret'",
		}));

		const res = await context.router.handle(
			request("/api/instance/restart", {
				method: "POST",
				headers: { cookie, [CSRF_HEADER]: "1" },
			}),
		);

		expect(res.status).toBe(409);
		const body = requireRecord(await res.json(), "restart refusal body");
		const reason = requireString(body.error, "restart refusal reason");
		expect(reason).toContain("ECONNREFUSED 203.0.113.9:443");
		expect(reason).not.toContain("restart-conflict-secret");
	});
});
