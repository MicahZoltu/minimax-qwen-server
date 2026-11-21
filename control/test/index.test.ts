import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Auth } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import { buildApp, handleUnhandledRejection, type AppDeps } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { COOKIE_NAME } from "../src/router.ts";
import { SseHub } from "../src/sse.ts";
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
	FakeVolumes,
	FakeWatchdog,
	grantSession,
	makeConstants,
	makeInstanceRecord,
	makePaths,
	makeSettings,
	WEB_DIR,
} from "./fakes.ts";

let store: Store;

interface Built {
	deps: AppDeps;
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
	const deps: AppDeps = {
		settings: makeSettings(),
		constants: makeConstants(),
		paths: makePaths("/control-test"),
		webDir: WEB_DIR,
		logger: new Logger("error", () => {}),
		store,
		auth: new Auth(store, { sessionHours: 1, maxLoginAttempts: 5, lockoutMinutes: 15 }),
		sse,
		massed: new FakeMassed(),
		billing: new FakeBilling(),
		volumes: new FakeVolumes(),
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
	return { deps, dispatcher, watchdog, tunnels, provisioner, sse };
}

beforeEach(() => {
	store = Store.open(":memory:");
});

afterEach(() => {
	store.close();
});

describe("buildApp wiring", () => {
	test("constructs an app with the injected dependencies and routes", async () => {
		const { deps } = makeDeps();
		const app = await buildApp(deps);
		expect(app.context.settings).toBe(deps.settings);
		expect(app.context.router).toBeDefined();

		const user = store.createUser({ username: "member", passwordHash: "h" });
		grantSession(store, user.id, "token");
		const res = await app.context.router.handle(
			new Request("https://localhost/api/instance", { headers: { cookie: `${COOKIE_NAME}=token` } }),
		);
		expect(res.status).toBe(200);
	});

	test("marks running jobs interrupted on boot", async () => {
		const user = store.createUser({ username: "member", passwordHash: "h" });
		const job = store.enqueue({ ownerUserId: user.id, model: "comfy", kind: "t2va", params: {} });
		store.updateJob(job.id, { status: "running" });

		const { deps } = makeDeps();
		await buildApp(deps);
		expect(store.getJob(job.id)?.status).toBe("interrupted");
	});

	test("reconciles available outputs with missing files on boot", async () => {
		const user = store.createUser({ username: "member", passwordHash: "h" });
		const job = store.enqueue({ ownerUserId: user.id, model: "comfy", kind: "t2va", params: {} });
		store.updateJob(job.id, { status: "completed" });
		const output = store.upsertOutput({
			jobId: job.id,
			ownerUserId: user.id,
			model: "comfy",
			filename: "gone.mp4",
			mime: "video/mp4",
			sizeBytes: 4,
			state: "available",
			localPath: "/control-test/outputs/gone.mp4",
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});

		const { deps } = makeDeps({ files: new FakeFileAccess() });
		await buildApp(deps);

		expect(store.getOutput(output.id)?.state).toBe("lost");
		expect(store.getJob(job.id)?.status).toBe("interrupted");
	});

	test("creates the first admin only once and forces a password change", async () => {
		const first = makeDeps({ adminPassword: "pw" });
		await buildApp(first.deps);
		expect(store.listUsers().map((user) => user.username)).toEqual(["admin"]);
		expect(store.getUserByUsername("admin")?.isAdmin).toBe(true);
		expect(store.getUserByUsername("admin")?.mustChangePassword).toBe(true);

		const second = makeDeps({ adminPassword: "other" });
		await buildApp(second.deps);
		expect(store.listUsers().map((user) => user.username)).toEqual(["admin"]);
	});

	test("refreshes a live instance on boot but not when absent", async () => {
		const absent = makeDeps();
		await buildApp(absent.deps);
		expect(absent.provisioner.refreshCalls).toBe(0);

		const live = makeDeps();
		live.provisioner.record = makeInstanceRecord();
		await buildApp(live.deps);
		expect(live.provisioner.refreshCalls).toBe(1);
	});
});

describe("unhandled rejection guard", () => {
	test("logs only the rejection kind and exits non-zero", () => {
		const lines: string[] = [];
		const exits: number[] = [];
		handleUnhandledRejection(new Error("secret-bearing detail"), {
			logger: new Logger("error", (line) => lines.push(line)),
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
			logger: new Logger("error", (line) => lines.push(line)),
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
