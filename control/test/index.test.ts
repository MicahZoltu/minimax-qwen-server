import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AccountsStore } from "../src/accounts.ts";
import { Auth, hashToken } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import { createLoginAttempts } from "../src/login-attempts.ts";
import { createSessionStore, type SessionStore } from "../src/sessions.ts";
import { buildApp, type AppDeps } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
import { MassedAuthError } from "../src/massed/types.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { TELA_MODEL } from "../src/model-identity.ts";
import { ProvisionError } from "../src/provisioner/instance.ts";

import { handleUnhandledRejection } from "../src/unhandled-rejection.ts";
import { MemorySecretsStore, secretValueProblem } from "../src/secrets.ts";
import { SseHub } from "../src/sse.ts";
import type { InstanceRecord, PrerequisiteReport } from "../src/types.ts";
import {
	FakeAdapters,
	FakeAdmission,
	FakeBilling,
	FakeDispatcher,
	FakeFetch,
	FakeFileAccess,
	FakeHostStatus,
	FakeMassed,
	FakeProvisioner,
	FakeSsh,
	FakeTunnel,
	FakeWatchdog,
	grantSession,
	immediateSleep,
	jsonRecord,
	makeAccountsStore,
	makeConfigFiles,
	makeConstants,
	makeInstanceRecord,
	makePaths,
	makeRuntimeSettingsStore,
	makeSettings,
	WEB_DIR,
} from "./fakes.ts";

let store: Store;

interface Built {
	deps: AppDeps;
	accounts: AccountsStore;
	sessions: SessionStore;
	dispatcher: FakeDispatcher;
	watchdog: FakeWatchdog;
	tunnels: FakeTunnel;
	provisioner: FakeProvisioner;
	sse: SseHub;
}

function makeDeps(overrides: Partial<AppDeps> = {}): Built {
	const queue = new DbQueueStore(store);
	const dispatcher = new FakeDispatcher(queue);
	const tunnels = new FakeTunnel();
	const provisioner = new FakeProvisioner();
	const watchdog = new FakeWatchdog(provisioner);
	const sse = new SseHub();
	const fetch = new FakeFetch();
	const accounts = overrides.accounts ?? makeAccountsStore();
	const sessions = createSessionStore({ now: () => Date.now() });
	const loginAttempts = createLoginAttempts({ now: () => Date.now() });
	const deps: AppDeps = {
		settings: makeSettings(),
		accounts,
		configFiles: makeConfigFiles(),
		constants: makeConstants(),
		paths: makePaths("/control-test"),
		webDir: WEB_DIR,
		logger: new Logger("error", () => {}, null),
		logs: createLogBuffer(),
		store,
		auth: new Auth({
			accounts,
			sessions,
			loginAttempts,
			now: () => Date.now(),
			config: { sessionHours: 1, maxLoginAttempts: 5, lockoutMinutes: 15 },
		}),
		sessions,
		sse,
		massed: new FakeMassed(),
		billing: new FakeBilling(),
		ssh: new FakeSsh(),
		tunnels,
		queue,
		admission: new FakeAdmission(),
		dispatcher,
		adapters: new FakeAdapters(),
		provisioner,
		watchdog,
		fetch: fetch.fetch,
		now: () => Date.now(),
		adminPassword: "pw",
		...overrides,
	};
	return { deps, accounts, sessions, dispatcher, watchdog, tunnels, provisioner, sse };
}

async function waitFor(predicate: () => boolean, max = 200): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (predicate()) return;
		await immediateSleep(1);
	}
	throw new Error("condition not met");
}

// The status snapshot carries one prerequisite item per check, so a test names the row it reads instead of matching the whole report.
function sshKeyItem(report: PrerequisiteReport | null): { ok: boolean; detail: string } {
	const item = report?.items.find((entry) => entry.name === "ssh-key");
	if (item === undefined) throw new Error("expected an ssh-key prerequisite item");
	return { ok: item.ok, detail: item.detail };
}

beforeEach(() => {
	store = Store.open(":memory:");
});

afterEach(() => {
	store.close();
});

describe("buildApp wiring", () => {
	test("constructs an app with the injected dependencies and routes", async () => {
		const { deps, accounts, sessions } = makeDeps();
		const app = await buildApp(deps);
		expect(app.context.settings).toBe(deps.settings);
		expect(app.context.router).toBeDefined();

		const user = accounts.createUser({ username: "member", passwordHash: "h" });
		grantSession(sessions, user.id, "token");
		const res = await app.context.router.handle(
			new Request("https://localhost/api/instance", { headers: { cookie: `${COOKIE_NAME}=token` } }),
		);
		expect(res.status).toBe(200);
	});

	test("serves the tela façade through the same handler as the session router", async () => {
		const { deps, accounts } = makeDeps();
		const app = await buildApp(deps);
		const user = accounts.createUser({ username: "member", passwordHash: "h" });
		accounts.setTelaSecret(user.id, hashToken("tela-secret"));

		const tela = await app.handle(
			new Request(`https://localhost/${TELA_MODEL}/health`, {
				headers: { authorization: "Bearer tela-secret" },
			}),
		);
		expect(tela.status).toBe(200);
		expect(tela.headers.get("access-control-allow-origin")).toBe("*");
		// With no instance running the queue still takes a submission and the dispatcher provisions one, so the façade reports itself as accepting work.
		const health = await jsonRecord(tela);
		expect(health).toMatchObject({ status: "ok", ready: true });

		const unauthorized = await app.handle(new Request(`https://localhost/${TELA_MODEL}/health`));
		expect(unauthorized.status).toBe(401);

		const healthz = await app.handle(new Request("https://localhost/healthz"));
		expect(healthz.status).toBe(200);
	});

	test("serves a request that arrived without a Host header", async () => {
		const files = new FakeFileAccess();
		files.files.set(join(WEB_DIR, "index.html"), new TextEncoder().encode("<html>app</html>"));
		const { deps } = makeDeps({ files });
		const app = await buildApp(deps);
		// Bun hands a request with no Host header to the fetch handler with the origin-form target as its url, which the Request constructor cannot build, so an ordinary request carries it instead.
		const req = new Request("https://localhost/");
		Object.defineProperty(req, "url", { value: "/" });

		const res = await app.handle(req);

		expect(res.status).toBe(200);
		expect(await res.text()).toContain("app");
	});

	test("marks running jobs interrupted on boot", async () => {
		const user = { id: 1 };
		const job = store.enqueue({ ownerUserId: user.id, model: "tela", kind: "t2va", params: {} });
		store.moveJob(job.id, "running");

		const { deps } = makeDeps();
		await buildApp(deps);
		expect(store.getJob(job.id)?.status).toBe("interrupted");
	});

	test("reconciles available outputs with missing files on boot", async () => {
		const user = { id: 1 };
		const job = store.enqueue({ ownerUserId: user.id, model: "tela", kind: "t2va", params: {} });
		store.moveJob(job.id, "completed");
		const output = store.upsertOutput({
			jobId: job.id,
			ownerUserId: user.id,
			model: "tela",
			filename: "gone.mp4",
			mime: "video/mp4",
			sizeBytes: 4,
			state: "available",
			localPath: "/control-test/outputs/gone.mp4",
			createdAt: "2026-01-01T00:00:00.000Z",
		});

		const { deps } = makeDeps({ files: new FakeFileAccess() });
		await buildApp(deps);

		expect(store.getOutput(output.id)?.state).toBe("lost");
		expect(store.getJob(job.id)?.status).toBe("completed");
	});

	test("prunes staged inputs that no job still needs and keeps those a still-runnable job may reuse", async () => {
		const files = new FakeFileAccess();
		const paths = makePaths("/control-test");
		const orphan = join(paths.inputs, "orphan-ref");
		const cancelled = join(paths.inputs, "cancelled-ref");
		const failed = join(paths.inputs, "failed-ref");
		const live = join(paths.inputs, "live-ref");
		files.files.set(orphan, new Uint8Array([1]));
		files.files.set(cancelled, new Uint8Array([2]));
		files.files.set(failed, new Uint8Array([3]));
		files.files.set(live, new Uint8Array([4]));
		const user = { id: 1 };
		const record = (ref: string) => ({
			index: 0,
			ref,
			mime: "image/png",
			target: "first_frame",
			ownerUserId: user.id,
		});
		const cancelledJob = store.enqueue({
			ownerUserId: user.id,
			model: "tela",
			kind: "v",
			params: { request: { prompt: "x" }, inputs: [record("cancelled-ref")] },
		});
		store.moveJob(cancelledJob.id, "cancelled");
		const failedJob = store.enqueue({
			ownerUserId: user.id,
			model: "tela",
			kind: "v",
			params: { request: { prompt: "x" }, inputs: [record("failed-ref")] },
		});
		store.moveJob(failedJob.id, "failed", { attempt: 0 });
		const interruptedJob = store.enqueue({
			ownerUserId: user.id,
			model: "tela",
			kind: "v",
			params: { request: { prompt: "x" }, inputs: [record("live-ref")] },
		});
		store.moveJob(interruptedJob.id, "interrupted");

		const { deps } = makeDeps({ files, paths });
		await buildApp(deps);

		expect(files.files.has(orphan)).toBe(false);
		expect(files.files.has(cancelled)).toBe(false);
		expect(files.files.has(failed)).toBe(false);
		expect(files.files.has(live)).toBe(true);
	});

	test("presents the deployment's stored engine api key to the engine health probe after a restart", async () => {
		const configFiles = makeConfigFiles();
		const firstFetch = new FakeFetch();
		const first = await buildApp(makeDeps({ fetch: firstFetch.fetch, configFiles }).deps);
		// A control plane that holds no key yet answers null rather than minting one an instance's engine was never started with.
		expect(await first.context.engine.health()).toBeNull();
		expect(firstFetch.calls).toHaveLength(0);

		const persistedKey = "a".repeat(64);
		configFiles.files.set(makePaths("/control-test").telaApiKeyPath, `${persistedKey}\n`);
		const secondFetch = new FakeFetch();
		const second = await buildApp(makeDeps({ fetch: secondFetch.fetch, configFiles }).deps);
		await second.context.engine.health();

		expect(secondFetch.calls).toHaveLength(1);
		const headers = secondFetch.calls[0]?.init?.headers;
		expect(new Headers(headers).get("authorization")).toBe(`Bearer ${persistedKey}`);
	});

	test("creates the first admin only once and forces a password change", async () => {
		const first = makeDeps({ adminPassword: "pw" });
		await buildApp(first.deps);
		expect(first.accounts.listUsers().map((user) => user.username)).toEqual(["admin"]);
		expect(first.accounts.getUserByUsername("admin")?.isAdmin).toBe(true);
		expect(first.accounts.getUserByUsername("admin")?.mustChangePassword).toBe(true);

		const second = makeDeps({ adminPassword: "other", accounts: first.accounts });
		await buildApp(second.deps);
		expect(first.accounts.listUsers().map((user) => user.username)).toEqual(["admin"]);
	});

	test("recovers a live instance when asked and leaves an absent one alone", async () => {
		const absent = makeDeps();
		const absentApp = await buildApp(absent.deps);
		await absentApp.recoverInstance();
		expect(absent.provisioner.refreshCalls).toBe(0);

		const live = makeDeps();
		live.provisioner.record = makeInstanceRecord();
		const liveApp = await buildApp(live.deps);
		// The recovery waits for the caller to ask, so the listener can bind before a slow refresh starts.
		expect(live.provisioner.refreshCalls).toBe(0);
		await liveApp.recoverInstance();
		expect(live.provisioner.refreshCalls).toBe(1);
	});

	test("does not wait for an instance refresh before the app is ready", async () => {
		const built = makeDeps();
		built.provisioner.record = makeInstanceRecord();
		let release: (record: InstanceRecord) => void = () => {};
		built.provisioner.refresh = () => {
			built.provisioner.refreshCalls += 1;
			return new Promise<InstanceRecord>((resolve) => {
				release = resolve;
			});
		};

		const app = await buildApp(built.deps);
		const recovery = app.recoverInstance();

		expect(built.provisioner.refreshCalls).toBe(1);
		release(built.provisioner.record);
		await recovery;
	});

	test("logs a failed boot recovery with its detail", async () => {
		const lines: string[] = [];
		const built = makeDeps({ logger: new Logger("debug", (line) => lines.push(line), null) });
		built.provisioner.record = makeInstanceRecord();
		built.provisioner.refresh = () =>
			Promise.reject(new ProvisionError("boot", "instance never registered with Massed"));

		const app = await buildApp(built.deps);
		await app.recoverInstance();

		const line = lines.find((entry) => entry.includes("instance refresh on boot failed"));
		if (line === undefined) throw new Error("no boot recovery log line");
		expect(line).toContain("\"level\":\"warn\"");
		expect(line).toContain("instance never registered with Massed");
	});

	test("logs a defect from the current-instance read instead of rejecting", async () => {
		const lines: string[] = [];
		const built = makeDeps({ logger: new Logger("debug", (line) => lines.push(line), null) });
		built.provisioner.current = () => {
			throw new TypeError("current defect");
		};

		const app = await buildApp(built.deps);
		await expect(app.recoverInstance()).resolves.toBeUndefined();

		const line = lines.find((entry) => entry.includes("instance refresh on boot failed unexpectedly"));
		if (line === undefined) throw new Error("no boot recovery log line");
		expect(line).toContain("current defect");
	});

	test("logs an unexpected boot recovery defect with its detail instead of rejecting", async () => {
		const lines: string[] = [];
		const built = makeDeps({ logger: new Logger("debug", (line) => lines.push(line), null) });
		built.provisioner.record = makeInstanceRecord();
		built.provisioner.refresh = () => Promise.reject(new TypeError("recovery defect"));

		const app = await buildApp(built.deps);
		await expect(app.recoverInstance()).resolves.toBeUndefined();

		const line = lines.find((entry) => entry.includes("instance refresh on boot failed unexpectedly"));
		if (line === undefined) throw new Error("no boot recovery log line");
		expect(line).toContain("\"level\":\"error\"");
		expect(line).toContain("recovery defect");
	});
});

describe("buildApp control-plane SSH key", () => {
	const OPERATOR_KEY = [
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
		"-----END OPENSSH PRIVATE KEY-----",
	].join("\n");

	test("generates and registers its own key on a first boot", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const built = makeDeps({ massed, secrets });

		await buildApp(built.deps);

		const stored = secrets.read("sshPrivateKey");
		if (stored === null) throw new Error("expected a generated SSH private key");
		expect(secretValueProblem("sshPrivateKey", stored)).toBeNull();
		expect(massed.sshKeyCreations).toHaveLength(1);
		expect(massed.sshKeyCreations[0]?.name).toBe("tela control");
	});

	test("registers and reports the control-plane key name its constants carry", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		// The settings store derives the stored key's public line when it is read, so the probe after the boot compares the vendor listing against the key this boot generated.
		const settingsStore = makeRuntimeSettingsStore(makeConfigFiles(), secrets);
		const base = makeConstants();
		const constants = { ...base, massed: { ...base.massed, controlKeyName: "tela control local" } };
		const app = await buildApp(
			makeDeps({ massed, secrets, settingsStore, settings: settingsStore.get(), constants }).deps,
		);
		await waitFor(() => app.context.prerequisites.current() !== null);

		const publicKeyLine = settingsStore.controlKeyPublicLine();
		if (publicKeyLine === null) throw new Error("expected a recorded control-key public line");
		expect(massed.sshKeyCreations).toEqual([{ name: "tela control local", publicKey: publicKeyLine }]);
		expect(sshKeyItem(app.context.prerequisites.current())).toEqual({
			ok: true,
			detail: "tela control local",
		});
	});

	test("reuses the key it registered on the next boot", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		await buildApp(makeDeps({ massed, secrets }).deps);
		const stored = secrets.read("sshPrivateKey");

		await buildApp(makeDeps({ massed, secrets }).deps);

		expect(secrets.read("sshPrivateKey")).toBe(stored);
		expect(massed.sshKeyCreations).toHaveLength(1);
	});

	test("leaves a stored operator key untouched and registers nothing", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", OPERATOR_KEY);
		const built = makeDeps({ massed, secrets });

		await buildApp(built.deps);

		expect(secrets.read("sshPrivateKey")).toBe(`${OPERATOR_KEY}\n`);
		expect(massed.sshKeyCreations).toHaveLength(0);
	});

	test("registers the boot key when the Massed token is saved after a boot without one", async () => {
		const secrets = new MemorySecretsStore();
		const settingsStore = makeRuntimeSettingsStore(makeConfigFiles(), secrets);
		const massed = new FakeMassed();
		// The vendor refuses every call until a token is stored, which is the state a fresh install boots in.
		const refuseWithoutToken = (): void => {
			if (secrets.read("massedToken") === null) {
				throw new MassedAuthError(401, "unauthorized", "missing Massed token");
			}
		};
		const listSshKeys = massed.listSshKeys.bind(massed);
		massed.listSshKeys = async () => {
			refuseWithoutToken();
			return listSshKeys();
		};
		const createSshKey = massed.createSshKey.bind(massed);
		massed.createSshKey = async (name, publicKey) => {
			refuseWithoutToken();
			await createSshKey(name, publicKey);
		};
		const validateToken = massed.validateToken.bind(massed);
		massed.validateToken = async () => {
			refuseWithoutToken();
			return validateToken();
		};
		const inventory = massed.inventory.bind(massed);
		massed.inventory = async () => {
			refuseWithoutToken();
			return inventory();
		};
		const built = makeDeps({ massed, secrets, settingsStore, settings: settingsStore.get() });
		const operator = built.accounts.createUser({ username: "operator", passwordHash: "h", isAdmin: true });
		grantSession(built.sessions, operator.id, "operator-token");

		const app = await buildApp(built.deps);

		// The boot generated the control-plane key and kept it, but the registration had no token to go through.
		const storedKey = secrets.read("sshPrivateKey");
		if (storedKey === null) throw new Error("expected the boot to generate a control-plane SSH key");
		await waitFor(() => app.context.prerequisites.current() !== null);
		expect(sshKeyItem(app.context.prerequisites.current()).ok).toBe(false);
		expect(massed.sshKeyCreations).toHaveLength(0);

		const saved = await app.context.router.handle(
			new Request("https://localhost/api/settings/secrets/massedToken", {
				method: "PUT",
				headers: {
					cookie: `${COOKIE_NAME}=operator-token`,
					"content-type": "application/json",
					[CSRF_HEADER]: "1",
				},
				body: JSON.stringify({ value: "user_uuid.api_key" }),
			}),
		);
		expect(saved.status).toBe(200);
		await waitFor(() => {
			const report = app.context.prerequisites.current();
			return report !== null && sshKeyItem(report).ok;
		});

		expect(secrets.read("sshPrivateKey")).toBe(storedKey);
		const publicKeyLine = settingsStore.controlKeyPublicLine();
		if (publicKeyLine === null) throw new Error("expected a recorded control-key public line");
		expect(massed.sshKeyCreations).toEqual([{ name: "tela control", publicKey: publicKeyLine }]);
		const sshKey = sshKeyItem(app.context.prerequisites.current());
		expect(sshKey.ok).toBe(true);
		expect(sshKey.detail).toContain("tela control");
	});
});

describe("unhandled rejection guard", () => {
	test("logs only the rejection kind and exits non-zero", () => {
		const lines: string[] = [];
		const exits: number[] = [];
		handleUnhandledRejection(new Error("secret-bearing detail"), {
			logger: new Logger("error", (line) => lines.push(line), null),
			exit: (code) => exits.push(code),
		});

		expect(exits).toEqual([1]);
		const output = lines.join("");
		expect(output).toContain("unhandled promise rejection");
		expect(output).toContain("Error");
		expect(output).not.toContain("secret-bearing detail");
	});

	test("logs the type of a non-error rejection reason", () => {
		const lines: string[] = [];
		handleUnhandledRejection("secret-bearing detail", {
			logger: new Logger("error", (line) => lines.push(line), null),
			exit: () => {},
		});
		const output = lines.join("");
		expect(output).toContain("string");
		expect(output).not.toContain("secret-bearing detail");
	});
});

describe("app lifecycle", () => {
	test("start and stop drive the dispatcher, watchdog, and tunnels", async () => {
		const built = makeDeps();
		const app = await buildApp(built.deps);
		app.start();
		expect(built.dispatcher.started).toBe(true);
		expect(built.watchdog.started).toBe(true);
		await app.stop();
		expect(built.dispatcher.stopped).toBe(true);
		expect(built.watchdog.stopped).toBe(true);
		expect(built.tunnels.closed).toBeGreaterThanOrEqual(1);
	});

	test("tick syncs tunnels and emits an instance status event", async () => {
		const built = makeDeps();
		built.provisioner.record = makeInstanceRecord();
		const app = await buildApp(built.deps);
		await app.tick();
		expect(built.tunnels.synced).toHaveLength(1);
		expect(built.tunnels.synced[0]?.status).toBe("ready");
		expect(built.sse.bufferedCount).toBeGreaterThanOrEqual(1);
	});
});
