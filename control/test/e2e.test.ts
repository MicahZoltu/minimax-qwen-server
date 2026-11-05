import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// The model adapters persist collected output bytes through node:fs/promises; this in-memory stand-in keeps the end-to-end run off the filesystem.
let writeFailure: Error | null = null;
mock.module("node:fs/promises", () => ({
	mkdir: async (): Promise<void> => {},
	rename: async (): Promise<void> => {},
	unlink: async (): Promise<void> => {},
	open: async () => ({
		writeFile: async (): Promise<void> => {
			if (writeFailure !== null) throw writeFailure;
		},
		sync: async (): Promise<void> => {},
		close: async (): Promise<void> => {},
	}),
}));

import { Store } from "../src/db.ts";
import { buildApp, type App } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { createMassedClient } from "../src/massed/client.ts";
import { IdleWatchdog, storeActivity, TeardownGate } from "../src/provisioner/watchdog.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { MassedVolumeStore } from "../src/storage/volumes.ts";
import type { Settings } from "../src/types.ts";
import {
	FakeFileAccess,
	FakeHostSsh,
	FakeTunnel,
	immediateSleep,
	makePaths,
	makeSettings,
	RecordingFetch,
	requireArray,
	requireRecord,
	requireString,
	WEB_DIR,
} from "./fakes.ts";
import { defaultInstance, MockMassed } from "./mock-massed.ts";
import { MockSglang } from "./mock-sglang.ts";

const MINUTE = 60_000;
const MASSED_BASE_URL = "https://massed.test";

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
	store: Store;
	massed: MockMassed;
	sglang: MockSglang;
	ssh: FakeHostSsh;
	tunnels: FakeTunnel;
	fetch: RecordingFetch;
	settings: Settings;
	app: App;
}

function activeVolume(): Record<string, unknown> {
	return {
		id: "vol-1",
		name: "h3-artifacts",
		status: "active",
		createdAt: "2026-01-01T00:00:00.000Z",
		mountPath: "/persistent/h3-artifacts",
		canManage: true,
		attachedTo: [],
		hiddenAttachedCount: 0,
	};
}

function seedMassed(massed: MockMassed): void {
	massed.instances = [defaultInstance("instance-uuid-1")];
	massed.override("GET", "/storage-volumes", () => ({
		body: { storageVolumes: [activeVolume()] },
	}));
	massed.override("POST", "/storage-volumes", () => ({
		status: 201,
		body: { storageVolume: activeVolume() },
	}));
	massed.override("POST", "/instance/terminate", () => {
		massed.instances = [];
		return { status: 202, body: { response: {} } };
	});
}

async function setup(h3PollStatuses: string[] = ["running", "completed"]): Promise<E2E> {
	const store = Store.open(":memory:");
	const massed = new MockMassed({ sleep: immediateSleep });
	const sglang = new MockSglang({ h3PollStatuses, sleep: immediateSleep });
	seedMassed(massed);
	const ssh = new FakeHostSsh();
	const tunnels = new FakeTunnel();
	const recordingFetch = new RecordingFetch(sglang.fetch);
	const base = makeSettings();
	const settings = makeSettings({
		massed: { ...base.massed, baseUrl: MASSED_BASE_URL, token: "test-token" },
		provision: { bootTimeoutSec: 5, sshTimeoutSec: 5, teardownTimeoutSec: 5 },
	});
	const massedConfig = { baseUrl: MASSED_BASE_URL, token: "test-token" };
	const massedClient = createMassedClient(massedConfig, undefined, {
		fetch: massed.fetch,
		random: () => 1,
		sleep: immediateSleep,
	});
	const volumes = new MassedVolumeStore(
		massedConfig,
		{
			store,
			persistentMount: settings.storage.persistentMount,
			sleep: immediateSleep,
			now: () => Date.now(),
		},
		{ fetch: massed.fetch, random: () => 1, sleep: immediateSleep, maxAttempts: 1 },
	);
	const app = await buildApp({
		settings,
		paths: makePaths("/control-e2e-test"),
		webDir: WEB_DIR,
		files: new FakeFileAccess(),
		store,
		ssh,
		tunnels,
		massed: massedClient,
		volumes,
		fetch: recordingFetch.fetch,
		now: () => Date.now(),
		adminPassword: "secret",
		logger: new Logger("error", () => {}),
	});
	const admin = store.getUserByUsername("admin");
	if (admin !== null) store.updateUser(admin.id, { mustChangePassword: false });
	return { store, massed, sglang, ssh, tunnels, fetch: recordingFetch, settings, app };
}

async function teardown(e2e: E2E): Promise<void> {
	await e2e.app.stop();
	e2e.store.close();
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://control.test${path}`, init);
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

function launchBody(value: unknown): { command: string; sshKeys: string[]; volumeIds: string[] } {
	if (typeof value !== "object" || value === null) throw new Error("launch body is not an object");
	if (!("command" in value) || typeof value.command !== "string") {
		throw new Error("launch body has no command");
	}
	const sshKeys = "sshKeys" in value ? stringArray(value.sshKeys) : null;
	const volumeIds = "volumeIds" in value ? stringArray(value.volumeIds) : null;
	if (sshKeys === null || volumeIds === null) {
		throw new Error("launch body has malformed sshKeys or volumeIds");
	}
	return { command: value.command, sshKeys, volumeIds };
}

let e2e: E2E | null = null;

beforeEach(() => {
	e2e = null;
	writeFailure = null;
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
		expect(record.volumeIds).toEqual(["vol-1"]);
		expect(record.readyAt).not.toBeNull();

		const launch = e2e.massed.requests.find((entry) => entry.path === "/instance/launch");
		expect(launch).toBeDefined();
		if (launch === undefined) throw new Error("launch request was not recorded");
		const body = launchBody(launch.body);
		expect(body.sshKeys).toEqual(["control"]);
		expect(body.volumeIds).toEqual(["vol-1"]);
		expect(body.command).toContain("MASSED_CP_URL=");
		expect(body.command).toContain("bootstrap.sh");

		expect(e2e.tunnels.named).toEqual(["h3", "qwen", "comfyui"]);
		expect(e2e.ssh.execCalls).toContain("true");
		expect(e2e.ssh.execCalls.some((command) => command.includes("status.sh"))).toBe(true);
	});
});

describe("e2e: queue with real adapters", () => {
	test("runs H3 then Qwen at global concurrency 1 and attributes outputs", async () => {
		e2e = await setup(["running", "completed"]);
		await e2e.app.context.provisioner.ensureInstance();
		const alice = e2e.store.createUser({ username: "alice", passwordHash: "h" }).id;
		const bob = e2e.store.createUser({ username: "bob", passwordHash: "h" }).id;
		const queue = e2e.app.context.queue;
		const dispatcher = e2e.app.context.dispatcher;

		const h3 = queue.enqueue({
			ownerUserId: alice,
			model: "h3",
			kind: "t2va",
			params: { prompt: "clip" },
		});
		const qwen = queue.enqueue({
			ownerUserId: bob,
			model: "qwen",
			kind: "t2i",
			params: { prompt: "still" },
		});

		await dispatcher.pump();
		expect(queue.get(h3.id)?.status).toBe("running");
		expect(queue.get(qwen.id)?.status).toBe("queued");
		expect(dispatcher.isBusy()).toBe(true);

		await dispatcher.pump();
		expect(queue.get(h3.id)?.status).toBe("completed");
		expect(queue.get(qwen.id)?.status).toBe("queued");
		expect(dispatcher.isBusy()).toBe(false);

		await dispatcher.pump();
		expect(queue.get(qwen.id)?.status).toBe("completed");
		expect(dispatcher.isBusy()).toBe(false);

		expect(e2e.sglang.maxActiveRequests).toBe(1);

		const adapterPaths = e2e.fetch.calls.map((url) => new URL(url).pathname);
		expect(adapterPaths).toContain("/health");
		expect(adapterPaths).toContain("/v1/videos");
		expect(adapterPaths).toContain("/v1/images/generations");

		const outputs = e2e.store.listOutputs();
		expect(outputs).toHaveLength(2);
		const byJob = new Map(outputs.map((output) => [output.jobId, output]));
		const h3Output = byJob.get(h3.id);
		const qwenOutput = byJob.get(qwen.id);
		expect(h3Output?.mime).toBe("video/mp4");
		expect(qwenOutput?.mime).toBe("image/png");
		expect(e2e.store.getUser(h3Output?.ownerUserId ?? 0)?.username).toBe("alice");
		expect(e2e.store.getUser(qwenOutput?.ownerUserId ?? 0)?.username).toBe("bob");
		expect(h3Output?.state).toBe("available");
		expect(qwenOutput?.state).toBe("available");
	});

	test("runs a ComfyUI workflow against the mock ComfyUI endpoints", async () => {
		e2e = await setup();
		await e2e.app.context.provisioner.ensureInstance();
		const carol = e2e.store.createUser({ username: "carol", passwordHash: "h" }).id;
		const queue = e2e.app.context.queue;
		const job = queue.enqueue({
			ownerUserId: carol,
			model: "comfy",
			kind: "workflow",
			params: { graph: { "1": { class_type: "Sampler" } } },
		});

		await drain(e2e);

		expect(queue.get(job.id)?.status).toBe("completed");
		expect(e2e.sglang.requests.some((entry) => entry.path === "/prompt")).toBe(true);
		expect(e2e.sglang.requests.some((entry) => entry.path.startsWith("/history/"))).toBe(true);
		expect(e2e.sglang.requests.some((entry) => entry.path === "/view")).toBe(true);

		const outputs = e2e.store.listOutputs({ jobId: job.id });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.mime).toBe("image/png");
		expect(outputs[0]?.filename).toMatch(/^[0-9a-f_]+$/);
		expect(e2e.store.getUser(outputs[0]?.ownerUserId ?? 0)?.username).toBe("carol");
	});

	test("fails the job and marks the output lost when the durable write fails", async () => {
		e2e = await setup(["completed"]);
		await e2e.app.context.provisioner.ensureInstance();
		const dave = e2e.store.createUser({ username: "dave", passwordHash: "h" }).id;
		const queue = e2e.app.context.queue;
		const job = queue.enqueue({
			ownerUserId: dave,
			model: "qwen",
			kind: "t2i",
			params: { prompt: "will not persist" },
		});
		writeFailure = new Error("disk full");
		Object.assign(writeFailure, { code: "ENOSPC" });

		await drain(e2e);

		expect(queue.get(job.id)?.status).toBe("failed");
		const outputs = e2e.store.listOutputs({ jobId: job.id });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.state).toBe("lost");
	});
});

describe("e2e: on-demand provisioning", () => {
	test("provisions the instance from the dispatcher when a job is queued", async () => {
		e2e = await setup(["completed"]);
		const alice = e2e.store.createUser({ username: "alice", passwordHash: "h" }).id;
		const job = e2e.app.context.queue.enqueue({
			ownerUserId: alice,
			model: "qwen",
			kind: "t2i",
			params: { prompt: "lazy" },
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
			activity: storeActivity(e2e.store),
			hub: e2e.app.context.sse,
			provisioner,
			settings: e2e.settings,
			settingsProvider: null,
			ssh: e2e.ssh,
			gate: new TeardownGate(),
			logger: new Logger("error", () => {}),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		const alice = e2e.store.createUser({ username: "alice", passwordHash: "h" }).id;
		const job = queue.enqueue({ ownerUserId: alice, model: "h3", kind: "t2va", params: {} });

		const past = base + (e2e.settings.watchdog.idleMinutes + 1) * MINUTE;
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

		queue.setStatus(job.id, "completed");
		decision = await watchdog.runOnce(past);
		expect(decision.action).toBe("teardown");
		expect(e2e.ssh.teardownCalls).toEqual(["'/opt/massed/host/teardown.sh'"]);
		expect(e2e.massed.requests.some((entry) => entry.path === "/instance/terminate")).toBe(true);
		expect(provisioner.current()).toBeNull();
	});
});

describe("e2e: HTTP surface", () => {
	test("drives login, queue submission, and outputs through the router", async () => {
		e2e = await setup(["completed"]);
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
					model: "qwen",
					kind: "t2i",
					params: { prompt: "hello", tag: "demo" },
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
		expect(outputs[0]?.model).toBe("qwen");
		expect(outputs[0]?.mime).toBe("image/png");
	});
});
