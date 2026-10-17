import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { buildApp } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { handleComfyProxy } from "../src/routes/tools.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { DbSettingsStore, defaultRuntimeSettings } from "../src/settings.ts";
import {
	FakeAdapters,
	FakeAdmission,
	FakeBilling,
	FakeDispatcher,
	FakeFetch,
	FakeMassed,
	FakeProvisioner,
	FakeSsh,
	FakeTunnel,
	FakeVolumes,
	FakeWatchdog,
	makePaths,
	WEB_DIR,
} from "./fakes.ts";

let dir: string;
let store: Store;
let server: ReturnType<typeof Bun.serve> | null;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-smoke-"));
	store = Store.open(join(dir, "smoke.sqlite"));
	server = null;
});

afterEach(() => {
	if (server !== null) server.stop(true);
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("startup smoke test", () => {
	test("boots on plain HTTP and serves the host payload with a launch token", async () => {
		const paths = makePaths(dir);
		const deployment = { host: "127.0.0.1", port: 0, trustProxy: false };
		const secrets = new MemorySecretsStore();
		const settingsStore = new DbSettingsStore(
			store,
			deployment,
			secrets,
			paths.secrets,
			defaultRuntimeSettings(join(dir, "artifacts")),
		);
		const app = await buildApp({
			settings: settingsStore.get(),
			settingsStore,
			secrets,
			paths,
			webDir: WEB_DIR,
			store,
			logger: new Logger("error", () => {}),
			adminPassword: "initial-pw",
			massed: new FakeMassed(),
			billing: new FakeBilling(),
			volumes: new FakeVolumes(),
			ssh: new FakeSsh(),
			tunnels: new FakeTunnel(),
			admission: new FakeAdmission(),
			dispatcher: new FakeDispatcher(new DbQueueStore(store)),
			adapters: new FakeAdapters(),
			provisioner: new FakeProvisioner(),
			watchdog: new FakeWatchdog(),
			fetch: new FakeFetch().fetch,
			now: () => Date.now(),
		});

		server = Bun.serve({
			hostname: deployment.host,
			port: 0,
			idleTimeout: 0,
			fetch: (req, srv) => {
				const url = new URL(req.url);
				if (url.pathname === "/comfy" || url.pathname.startsWith("/comfy/")) {
					return handleComfyProxy(req, app.context);
				}
				return app.context.router.handle(req, srv.requestIP(req)?.address ?? "unknown");
			},
		});
		const base = `http://127.0.0.1:${server.port}`;

		const unauthorized = await fetch(`${base}/host/payload.tar.gz`);
		expect(unauthorized.status).toBe(401);

		const token = app.context.launchSecrets.issue("smoke-session");
		const res = await fetch(`${base}/host/payload.tar.gz`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/gzip");
		const bytes = new Uint8Array(await res.arrayBuffer());
		expect(bytes.length).toBeGreaterThan(0);
		expect(bytes[0]).toBe(0x1f);
		expect(bytes[1]).toBe(0x8b);

		const page = await fetch(`${base}/`);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
	});
});
