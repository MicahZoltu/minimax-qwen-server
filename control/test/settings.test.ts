import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { MemorySecretsStore, secretPath } from "../src/secrets.ts";
import {
	DbSettingsStore,
	defaultRuntimeSettings,
	mergeSettings,
	runtimeFromSettings,
	SETTINGS_KV_KEY,
	unconfiguredSettingsWarnings,
	validateRuntimeSettings,
} from "../src/settings.ts";
import type { DeploymentSettings, Settings } from "../src/types.ts";
import { makeSettings } from "./fakes.ts";

const DEPLOYMENT: DeploymentSettings = { host: "127.0.0.1", port: 8080, trustProxy: false };
const SECRETS_DIR = "/control-test/secrets";
const ARTIFACTS_DIR = "/control-test/artifacts";
const PUBLIC_ORIGIN_ERROR = /settings\.web\.publicOrigin must be an absolute http or https origin/;

let store: Store;

beforeEach(() => {
	store = Store.open(":memory:");
});

afterEach(() => {
	store.close();
});

function makeStore(secrets = new MemorySecretsStore()): DbSettingsStore {
	return new DbSettingsStore(
		store,
		DEPLOYMENT,
		secrets,
		SECRETS_DIR,
		defaultRuntimeSettings(ARTIFACTS_DIR),
	);
}

describe("DbSettingsStore", () => {
	test("seeds built-in defaults and persists them to the kv table", () => {
		const settingsStore = makeStore();
		expect(settingsStore.runtime().massed.volumeName).toBe("h3-artifacts");
		expect(settingsStore.runtime().massed.productName).toBe("gpu_1x_h200_nvl");
		expect(store.getKv(SETTINGS_KV_KEY)).not.toBeNull();

		const reloaded = makeStore();
		expect(reloaded.runtime().massed.volumeName).toBe("h3-artifacts");
	});

	test("keeps warning when a persisted product name is still the placeholder", () => {
		store.setKv(SETTINGS_KV_KEY, JSON.stringify({ massed: { productName: "MASSED_PRODUCT_NAME" } }));
		const settingsStore = makeStore();
		const warnings = unconfiguredSettingsWarnings(settingsStore.get());
		expect(warnings.some((warning) => /settings\.massed\.productName/.test(warning))).toBe(true);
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
		expect(() => settingsStore.update({ queue: { concurrency: 2 } })).toThrow(/settings\.queue\.concurrency/);
		expect(() => settingsStore.update({ watchdog: { idleMinutes: 0 } })).toThrow(/settings\.watchdog\.idleMinutes/);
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
		expect(effective.ssh.privateKeyPath).toBe(secretPath(SECRETS_DIR, "sshPrivateKey"));
	});
});

describe("validateRuntimeSettings", () => {
	test("fills missing fields from the defaults", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const validated = validateRuntimeSettings({ massed: { regionName: "us-east" } }, defaults);
		expect(validated.massed.regionName).toBe("us-east");
		expect(validated.massed.baseUrl).toBe(defaults.massed.baseUrl);
		expect(validated.storage.artifactsDir).toBe(ARTIFACTS_DIR);
	});

	test("replaces arrays rather than concatenating them", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const validated = validateRuntimeSettings(
			{ watchdog: { reminderMinutes: [9, 4] } },
			defaults,
		);
		expect(validated.watchdog.reminderMinutes).toEqual([9, 4]);
	});

	test("accepts absolute http and https public origins", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		for (const origin of [
			"http://localhost:8080",
			"https://control.example",
			"https://control.example:8443",
		]) {
			const validated = validateRuntimeSettings({ web: { publicOrigin: origin } }, defaults);
			expect(validated.web.publicOrigin).toBe(origin);
		}
		expect(validateRuntimeSettings({}, defaults).web.publicOrigin).toBe("http://localhost:8080");
	});

	test("rejects a public origin that is not an absolute URL", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const bareHost = { web: { publicOrigin: "control.example" } };
		const relativePath = { web: { publicOrigin: "/relative" } };
		expect(() => validateRuntimeSettings(bareHost, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
		expect(() => validateRuntimeSettings(relativePath, defaults)).toThrow(/settings\.web\.publicOrigin/);
	});

	test("rejects a public origin with a non-http scheme", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const patch = { web: { publicOrigin: "ftp://control.example" } };
		expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
	});

	test("rejects a public origin with a path", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const patch = { web: { publicOrigin: "https://control.example/foo" } };
		expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
	});

	test("rejects a public origin with a query", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const patch = { web: { publicOrigin: "https://control.example?x=1" } };
		expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
	});

	test("rejects a public origin with a fragment", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const patch = { web: { publicOrigin: "https://control.example#x" } };
		expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
	});

	test("rejects a trailing-slash origin because it is not the exact origin", () => {
		const defaults = defaultRuntimeSettings(ARTIFACTS_DIR);
		const patch = { web: { publicOrigin: "https://control.example/" } };
		expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
	});
});

describe("unconfiguredSettingsWarnings", () => {
	test("returns no warnings when every runtime setting is configured", () => {
		expect(unconfiguredSettingsWarnings(makeSettings())).toEqual([]);
	});

	test("warns when the product name is still the placeholder", () => {
		const settings: Settings = makeSettings();
		settings.massed.productName = "MASSED_PRODUCT_NAME";
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.massed\.productName/);
	});

	test("warns when neither an image id nor an image name is set", () => {
		const settings: Settings = makeSettings();
		settings.massed.imageId = null;
		settings.massed.imageName = null;
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.massed\.imageId and settings\.massed\.imageName/);
	});

	test("does not warn when only an image id is set", () => {
		const settings: Settings = makeSettings();
		settings.massed.imageId = 42;
		settings.massed.imageName = null;
		expect(unconfiguredSettingsWarnings(settings)).toEqual([]);
	});

	test("warns when the SSH key name is unset", () => {
		const settings: Settings = makeSettings();
		settings.massed.sshKeyName = null;
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.massed\.sshKeyName/);
	});

	test("warns when the public origin is not https", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = "http://localhost:8080";
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.web\.publicOrigin/);
	});

	test("warns once per unconfigured item", () => {
		const settings: Settings = makeSettings();
		settings.massed.productName = "MASSED_PRODUCT_NAME";
		settings.massed.imageName = null;
		settings.massed.sshKeyName = null;
		settings.web.publicOrigin = "http://localhost:8080";
		expect(unconfiguredSettingsWarnings(settings)).toHaveLength(4);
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
		const runtime = defaultRuntimeSettings(ARTIFACTS_DIR);
		const secrets = new MemorySecretsStore();
		secrets.write("hfToken", "hf_x");
		const settings = mergeSettings(DEPLOYMENT, runtime, secrets, SECRETS_DIR);
		expect(settings.web.host).toBe("127.0.0.1");
		expect(settings.web.port).toBe(8080);
		expect(settings.massed.token).toBeNull();
	});
});

describe("MemorySecretsStore", () => {
	test("writes, reads, lists, and removes secrets without touching disk", () => {
		const secrets = new MemorySecretsStore();
		expect(secrets.has("massedToken")).toBe(false);
		secrets.write("massedToken", "user_uuid.api_key");
		expect(secrets.has("massedToken")).toBe(true);
		expect(secrets.read("massedToken")).toBe("user_uuid.api_key");
		expect(secrets.list()).toEqual(["massedToken"]);

		secrets.remove("massedToken");
		expect(secrets.has("massedToken")).toBe(false);
		expect(secrets.read("massedToken")).toBeNull();
	});
});
