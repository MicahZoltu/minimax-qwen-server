import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import { buildApp, type AppDeps } from "../src/index.ts";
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
	FakeHostStatus,
	FakeMassed,
	FakeProvisioner,
	FakeSsh,
	FakeTunnel,
	FakeVolumes,
	FakeWatchdog,
	fakeArtifacts,
	grantSession,
	makeInstanceRecord,
	makePaths,
	makeSettings,
	WEB_DIR,
} from "./fakes.ts";

let dir: string;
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
	const watchdog = new FakeWatchdog();
	const tunnels = new FakeTunnel();
	const provisioner = new FakeProvisioner();
	const sse = new SseHub();
	const fetch = new FakeFetch();
	const deps: AppDeps = {
		settings: makeSettings(),
		paths: makePaths(dir),
		webDir: WEB_DIR,
		logger: new Logger("error", () => {}),
		store,
		auth: new Auth(store, { sessionHours: 1, maxLoginAttempts: 5, lockoutMinutes: 15 }),
		sse,
		massed: new FakeMassed(),
		billing: new FakeBilling(),
		volumes: new FakeVolumes(),
		artifacts: fakeArtifacts(),
		ssh: new FakeSsh(),
		tunnels,
		queue,
		admission: new FakeAdmission(),
		hostStatus: new FakeHostStatus(),
		dispatcher,
		adapters: new FakeAdapters(),
		provisioner,
		watchdog,
		fetch: fetch.fetch,
		adminCredentials: null,
		...overrides,
	};
	return { deps, dispatcher, watchdog, tunnels, provisioner, sse };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-index-"));
	store = Store.open(join(dir, "test.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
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
		const job = store.enqueue({ ownerUserId: user.id, model: "h3", kind: "t2va", params: {} });
		store.updateJob(job.id, { status: "running" });

		const { deps } = makeDeps();
		await buildApp(deps);
		expect(store.getJob(job.id)?.status).toBe("interrupted");
	});

	test("creates the first admin only once", async () => {
		const first = makeDeps({ adminCredentials: { username: "root", password: "pw" } });
		await buildApp(first.deps);
		expect(store.listUsers().map((user) => user.username)).toEqual(["root"]);
		expect(store.getUserByUsername("root")?.isAdmin).toBe(true);

		const second = makeDeps({ adminCredentials: { username: "other", password: "pw" } });
		await buildApp(second.deps);
		expect(store.listUsers().map((user) => user.username)).toEqual(["root"]);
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
