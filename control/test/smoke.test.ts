import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { buildApp } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { DbSettingsStore, defaultRuntimeSettings } from "../src/settings.ts";
import {
	FakeAdapters,
	FakeAdmission,
	FakeBilling,
	FakeDispatcher,
	FakeFetch,
	FakeFileAccess,
	FakeMassed,
	FakeProvisioner,
	FakeSsh,
	FakeTunnel,
	FakeVolumes,
	FakeWatchdog,
	makePaths,
	WEB_DIR,
} from "./fakes.ts";

const TEST_ROOT = "/control-smoke-test";

let store: Store;

beforeEach(() => {
	store = Store.open(":memory:");
});

afterEach(() => {
	store.close();
});

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://control.test${path}`, init);
}

describe("startup smoke test", () => {
	test("boots on plain HTTP and serves the host payload with a launch token", async () => {
		const paths = makePaths(TEST_ROOT);
		const files = new FakeFileAccess();
		files.files.set(join(paths.host, "bootstrap.sh"), new TextEncoder().encode("#!/bin/sh\n"));
		files.files.set(
			join(WEB_DIR, "index.html"),
			new TextEncoder().encode("<html><body>app</body></html>"),
		);
		const deployment = { host: "control.test", port: 8080, trustProxy: false };
		const secrets = new MemorySecretsStore();
		const settingsStore = new DbSettingsStore(
			store,
			deployment,
			secrets,
			paths.secrets,
			defaultRuntimeSettings(join(TEST_ROOT, "artifacts")),
			() => {},
		);
		const app = await buildApp({
			settings: settingsStore.get(),
			settingsStore,
			secrets,
			paths,
			webDir: WEB_DIR,
			files,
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

		const unauthorized = await app.context.router.handle(request("/host/payload.tar.gz"));
		expect(unauthorized.status).toBe(401);

		const token = app.context.launchSecrets.issue("smoke-session");
		const res = await app.context.router.handle(
			request("/host/payload.tar.gz", { headers: { authorization: `Bearer ${token}` } }),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/gzip");
		const bytes = new Uint8Array(await res.arrayBuffer());
		expect(bytes.length).toBeGreaterThan(0);
		expect(bytes[0]).toBe(0x1f);
		expect(bytes[1]).toBe(0x8b);

		const page = await app.context.router.handle(request("/"));
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
	});
});
