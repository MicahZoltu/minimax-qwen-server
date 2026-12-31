import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { buildApp } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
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
	FakeWatchdog,
	makeConstants,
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
	test("boots on plain HTTP and serves the dashboard", async () => {
		const paths = makePaths(TEST_ROOT);
		const files = new FakeFileAccess();
		files.files.set(join(paths.host, "bootstrap.sh"), new TextEncoder().encode("#!/bin/sh\n"));
		files.files.set(
			join(WEB_DIR, "index.html"),
			new TextEncoder().encode("<html><body>app</body></html>"),
		);
		const secrets = new MemorySecretsStore();
		const settingsStore = new DbSettingsStore(
			store,
			secrets,
			paths.secrets,
			defaultRuntimeSettings(),
		);
		const app = await buildApp({
			settings: settingsStore.get(),
			constants: makeConstants(),
			settingsStore,
			secrets,
			paths,
			webDir: WEB_DIR,
			files,
			store,
			logger: new Logger("error", () => {}, null),
			logs: createLogBuffer(),
			adminPassword: "initial-pw",
			massed: new FakeMassed(),
			billing: new FakeBilling(),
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

		// Nothing an instance used to pull from the control plane is served any more: the control plane opens the SSH channel to the instance and pushes the payload over it, so a host path falls through to the dashboard page.
		const payload = await app.context.router.handle(request("/host/payload.tar.gz"));
		expect(payload.headers.get("content-type")).not.toBe("application/gzip");

		const page = await app.context.router.handle(request("/"));
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
	});
});
