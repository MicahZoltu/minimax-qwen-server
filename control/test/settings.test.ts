import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { MemorySecretsStore, FileSecretsStore, secretPath } from "../src/secrets.ts";
import {
	DbSettingsStore,
	defaultRuntimeSettings,
	mergeSettings,
	runtimeFromSettings,
	SETTINGS_KV_KEY,
	validateRuntimeSettings,
} from "../src/settings.ts";
import type { DeploymentSettings } from "../src/types.ts";
import { makeSettings } from "./fakes.ts";

const DEPLOYMENT: DeploymentSettings = { host: "127.0.0.1", port: 8080, trustProxy: false };

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-settings-"));
	store = Store.open(join(dir, "test.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function makeStore(secrets = new MemorySecretsStore()): DbSettingsStore {
	return new DbSettingsStore(
		store,
		DEPLOYMENT,
		secrets,
		join(dir, "secrets"),
		defaultRuntimeSettings(join(dir, "artifacts")),
	);
}

describe("DbSettingsStore", () => {
	test("seeds built-in defaults and persists them to the kv table", () => {
		const settingsStore = makeStore();
		expect(settingsStore.runtime().massed.volumeName).toBe("h3-artifacts");
		expect(store.getKv(SETTINGS_KV_KEY)).not.toBeNull();

		const reloaded = makeStore();
		expect(reloaded.runtime().massed.volumeName).toBe("h3-artifacts");
	});

	test("updates runtime settings and validates the merged document", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { productName: "gpu_1x_h200_nvl" },
			queue: { maxDepth: 25 },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.productName).toBe("gpu_1x_h200_nvl");
		expect(next.queue.maxDepth).toBe(25);
		expect(next.massed.volumeName).toBe("h3-artifacts");

		const reopened = makeStore();
		expect(reopened.runtime().web.publicOrigin).toBe("https://control.example");
		expect(reopened.runtime().queue.maxDepth).toBe(25);
	});

	test("fails fast without overwriting a corrupt stored document", () => {
		const corrupt = "{ this is not json";
		store.setKv(SETTINGS_KV_KEY, corrupt);
		expect(() => makeStore()).toThrow(/not valid JSON/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(corrupt);
	});

	test("fails fast without overwriting a stored document that fails validation", () => {
		const invalid = JSON.stringify({ queue: { concurrency: 2 } });
		store.setKv(SETTINGS_KV_KEY, invalid);
		expect(() => makeStore()).toThrow(/settings\.queue\.concurrency/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(invalid);
	});

	test("rejects an invalid patch and leaves the stored document unchanged", () => {
		const settingsStore = makeStore();
		expect(() => settingsStore.update({ queue: { concurrency: 2 } })).toThrow(
			/settings\.queue\.concurrency/,
		);
		expect(() => settingsStore.update({ watchdog: { idleMinutes: 0 } })).toThrow(
			/settings\.watchdog\.idleMinutes/,
		);
		expect(settingsStore.runtime().queue.concurrency).toBe(1);
	});

	test("ignores deployment fields injected into a runtime patch", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({ web: { host: "0.0.0.0", port: 1234 } });
		expect("host" in next.web).toBe(false);
		expect(settingsStore.get().web.host).toBe("127.0.0.1");
		expect(settingsStore.get().web.port).toBe(8080);
	});

	test("merges secrets into the effective settings at read time", () => {
		const secrets = new MemorySecretsStore();
		const settingsStore = makeStore(secrets);
		expect(settingsStore.get().massed.token).toBeNull();
		expect(settingsStore.get().ssh.privateKeyPath).toBeNull();

		secrets.write("massedToken", "user_uuid.api_key");
		secrets.write("sshPrivateKey", "PRIVATE KEY");
		const effective = settingsStore.get();
		expect(effective.massed.token).toBe("user_uuid.api_key");
		expect(effective.ssh.privateKeyPath).toBe(secretPath(join(dir, "secrets"), "sshPrivateKey"));
	});
});

describe("validateRuntimeSettings", () => {
	test("fills missing fields from the defaults", () => {
		const defaults = defaultRuntimeSettings("/tmp/artifacts");
		const validated = validateRuntimeSettings({ massed: { regionName: "us-east" } }, defaults);
		expect(validated.massed.regionName).toBe("us-east");
		expect(validated.massed.baseUrl).toBe(defaults.massed.baseUrl);
		expect(validated.storage.artifactsDir).toBe("/tmp/artifacts");
	});

	test("replaces arrays rather than concatenating them", () => {
		const defaults = defaultRuntimeSettings("/tmp/artifacts");
		const validated = validateRuntimeSettings(
			{ watchdog: { reminderMinutes: [9, 4] } },
			defaults,
		);
		expect(validated.watchdog.reminderMinutes).toEqual([9, 4]);
	});
});

describe("runtimeFromSettings", () => {
	test("drops deployment and derived fields", () => {
		const runtime = runtimeFromSettings(makeSettings());
		expect("host" in runtime.web).toBe(false);
		expect("token" in runtime.massed).toBe(false);
		expect("privateKeyPath" in runtime.ssh).toBe(false);
		expect(runtime.web.publicOrigin).toBe("https://control.example:8443");
	});
});

describe("mergeSettings", () => {
	test("composes deployment, runtime, and secrets", () => {
		const runtime = defaultRuntimeSettings("/tmp/artifacts");
		const secrets = new MemorySecretsStore();
		secrets.write("hfToken", "hf_x");
		const settings = mergeSettings(DEPLOYMENT, runtime, secrets, "/tmp/secrets");
		expect(settings.web.host).toBe("127.0.0.1");
		expect(settings.web.port).toBe(8080);
		expect(settings.massed.token).toBeNull();
	});
});

describe("FileSecretsStore", () => {
	test("writes mode 0600 files and reads them back", () => {
		const secrets = new FileSecretsStore(join(dir, "secrets"));
		expect(secrets.has("massedToken")).toBe(false);
		secrets.write("massedToken", "user_uuid.api_key");
		expect(secrets.has("massedToken")).toBe(true);
		expect(secrets.read("massedToken")).toBe("user_uuid.api_key");
		expect(statSync(secretPath(join(dir, "secrets"), "massedToken")).mode & 0o777).toBe(0o600);
		expect(secrets.list()).toEqual(["massedToken"]);

		secrets.remove("massedToken");
		expect(secrets.has("massedToken")).toBe(false);
		expect(secrets.read("massedToken")).toBeNull();
	});
});
