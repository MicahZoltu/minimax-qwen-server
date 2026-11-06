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
import type { ArtifactSourceName, DeploymentSettings, Settings } from "../src/types.ts";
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

const noopWarn = (_message: string, _fields?: Record<string, unknown>): void => {};

function makeStore(
	secrets: MemorySecretsStore,
	warn: (message: string, fields?: Record<string, unknown>) => void,
): DbSettingsStore {
	return new DbSettingsStore(
		store,
		DEPLOYMENT,
		secrets,
		SECRETS_DIR,
		defaultRuntimeSettings(ARTIFACTS_DIR),
		warn,
	);
}

interface LegacyArtifactCase {
	description: string;
	artifacts: Record<string, unknown>;
	expectedModels: ArtifactSourceName;
	expectedImage: ArtifactSourceName;
	expectedChanges: Array<{ key: string; from: unknown; to: unknown }>;
}

const LEGACY_ARTIFACT_CASES: LegacyArtifactCase[] = [
	{
		description: "maps control-server models and hf-download images",
		artifacts: {
			models: { source: "control-server" },
			image: { source: "hf-download" },
			cases: { source: "massed-persistent" },
		},
		expectedModels: "hf-download",
		expectedImage: "control-server",
		expectedChanges: [
			{ key: "settings.artifacts.cases", from: { source: "massed-persistent" }, to: null },
			{ key: "settings.artifacts.models.source", from: "control-server", to: "hf-download" },
			{ key: "settings.artifacts.image.source", from: "hf-download", to: "control-server" },
		],
	},
	{
		description: "maps registry models while preserving a valid persistent image source",
		artifacts: {
			models: { source: "registry" },
			image: { source: "massed-persistent" },
		},
		expectedModels: "hf-download",
		expectedImage: "massed-persistent",
		expectedChanges: [
			{ key: "settings.artifacts.models.source", from: "registry", to: "hf-download" },
		],
	},
	{
		description: "maps unknown source values to the defaults",
		artifacts: {
			models: { source: "smb" },
			image: { source: 7 },
		},
		expectedModels: "hf-download",
		expectedImage: "control-server",
		expectedChanges: [
			{ key: "settings.artifacts.models.source", from: "smb", to: "hf-download" },
			{ key: "settings.artifacts.image.source", from: 7, to: "control-server" },
		],
	},
	{
		description: "drops cases even when the remaining sources are valid",
		artifacts: {
			models: { source: "massed-persistent" },
			image: { source: "registry" },
			cases: { source: "control-server" },
		},
		expectedModels: "massed-persistent",
		expectedImage: "registry",
		expectedChanges: [
			{ key: "settings.artifacts.cases", from: { source: "control-server" }, to: null },
		],
	},
];

describe("DbSettingsStore", () => {
	test("seeds built-in defaults and persists them to the kv table", () => {
		const settingsStore = makeStore(new MemorySecretsStore(), noopWarn);
		expect(settingsStore.runtime().massed.volumeName).toBe("comfy-artifacts");
		expect(settingsStore.runtime().massed.productName).toBe("gpu_1x_h200_nvl");
		expect(store.getKv(SETTINGS_KV_KEY)).not.toBeNull();

		const reloaded = makeStore(new MemorySecretsStore(), noopWarn);
		expect(reloaded.runtime().massed.volumeName).toBe("comfy-artifacts");
	});

	test("keeps warning when a persisted product name is still the placeholder", () => {
		store.setKv(SETTINGS_KV_KEY, JSON.stringify({ massed: { productName: "MASSED_PRODUCT_NAME" } }));
		const settingsStore = makeStore(new MemorySecretsStore(), noopWarn);
		const warnings = unconfiguredSettingsWarnings(settingsStore.get());
		expect(warnings.some((warning) => /settings\.massed\.productName/.test(warning))).toBe(true);
	});

	test("updates runtime settings and validates the merged document", () => {
		const settingsStore = makeStore(new MemorySecretsStore(), noopWarn);
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { productName: "gpu_1x_h200_nvl" },
			queue: { maxDepth: 25 },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.productName).toBe("gpu_1x_h200_nvl");
		expect(next.queue.maxDepth).toBe(25);
		expect(next.massed.volumeName).toBe("comfy-artifacts");

		const reopened = makeStore(new MemorySecretsStore(), noopWarn);
		expect(reopened.runtime().web.publicOrigin).toBe("https://control.example");
		expect(reopened.runtime().queue.maxDepth).toBe(25);
	});

	test("fails fast without overwriting a corrupt stored document", () => {
		const corrupt = "{ this is not json";
		store.setKv(SETTINGS_KV_KEY, corrupt);
		expect(() => makeStore(new MemorySecretsStore(), noopWarn)).toThrow(/not valid JSON/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(corrupt);
	});

	test("fails fast without overwriting a stored document that fails validation", () => {
		const invalid = JSON.stringify({ queue: { concurrency: 2 } });
		store.setKv(SETTINGS_KV_KEY, invalid);
		expect(() => makeStore(new MemorySecretsStore(), noopWarn)).toThrow(/settings\.queue\.concurrency/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(invalid);
	});

	test("rejects an invalid patch and leaves the stored document unchanged", () => {
		const settingsStore = makeStore(new MemorySecretsStore(), noopWarn);
		expect(() => settingsStore.update({ queue: { concurrency: 2 } })).toThrow(/settings\.queue\.concurrency/);
		expect(() => settingsStore.update({ watchdog: { idleMinutes: 0 } })).toThrow(/settings\.watchdog\.idleMinutes/);
		expect(settingsStore.runtime().queue.concurrency).toBe(1);
	});

	test("ignores deployment fields injected into a runtime patch", () => {
		const settingsStore = makeStore(new MemorySecretsStore(), noopWarn);
		const next = settingsStore.update({ web: { host: "0.0.0.0", port: 1234 } });
		expect("host" in next.web).toBe(false);
		expect(settingsStore.get().web.host).toBe("127.0.0.1");
		expect(settingsStore.get().web.port).toBe(8080);
	});

	test("merges secrets into the effective settings at read time", () => {
		const secrets = new MemorySecretsStore();
		const settingsStore = makeStore(secrets, noopWarn);
		expect(settingsStore.get().massed.token).toBeNull();
		expect(settingsStore.get().ssh.privateKeyPath).toBeNull();

		secrets.write("massedToken", "user_uuid.api_key");
		secrets.write("sshPrivateKey", "PRIVATE KEY");
		const effective = settingsStore.get();
		expect(effective.massed.token).toBe("user_uuid.api_key");
		expect(effective.ssh.privateKeyPath).toBe(secretPath(SECRETS_DIR, "sshPrivateKey"));
	});
});

describe("legacy artifact settings normalization", () => {
	for (const testCase of LEGACY_ARTIFACT_CASES) {
		test(`normalizes in memory without rewriting a stored document that ${testCase.description}`, () => {
			const original = JSON.stringify({ artifacts: testCase.artifacts });
			store.setKv(SETTINGS_KV_KEY, original);
			const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];

			const settingsStore = makeStore(new MemorySecretsStore(), (message, fields) => {
				warnings.push({ message, fields });
			});

			expect(settingsStore.runtime().artifacts.models.source).toBe(testCase.expectedModels);
			expect(settingsStore.runtime().artifacts.image.source).toBe(testCase.expectedImage);

			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.fields?.source).toBe("persisted");
			const serialized = JSON.stringify(warnings);
			for (const expected of testCase.expectedChanges) {
				expect(serialized).toContain(JSON.stringify(expected));
			}

			expect(store.getKv(SETTINGS_KV_KEY)).toBe(original);
		});
	}

	test("labels a normalized first-boot seed separately from a persisted document", () => {
		const seed = defaultRuntimeSettings(ARTIFACTS_DIR);
		seed.artifacts.models.source = "control-server";
		const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];

		const settingsStore = new DbSettingsStore(
			store,
			DEPLOYMENT,
			new MemorySecretsStore(),
			SECRETS_DIR,
			seed,
			(message, fields) => {
				warnings.push({ message, fields });
			},
		);

		expect(settingsStore.runtime().artifacts.models.source).toBe("hf-download");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.fields?.source).toBe("seed");
	});

	test("leaves a valid stored document unchanged and does not rewrite it", () => {
		const valid = JSON.stringify({
			artifacts: {
				models: { source: "massed-persistent" },
				image: { source: "registry" },
			},
		});
		store.setKv(SETTINGS_KV_KEY, valid);
		const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];

		const settingsStore = makeStore(new MemorySecretsStore(), (message, fields) => {
			warnings.push({ message, fields });
		});

		expect(settingsStore.runtime().artifacts.models.source).toBe("massed-persistent");
		expect(settingsStore.runtime().artifacts.image.source).toBe("registry");
		expect(warnings).toEqual([]);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(valid);
	});

	test("uses fixed built-in fallbacks rather than a non-default seed", () => {
		const seed = defaultRuntimeSettings(ARTIFACTS_DIR);
		seed.artifacts.models.source = "massed-persistent";
		seed.artifacts.image.source = "massed-persistent";
		store.setKv(
			SETTINGS_KV_KEY,
			JSON.stringify({
				artifacts: {
					models: { source: "control-server" },
					image: { source: "hf-download" },
				},
			}),
		);
		const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];

		const settingsStore = new DbSettingsStore(
			store,
			DEPLOYMENT,
			new MemorySecretsStore(),
			SECRETS_DIR,
			seed,
			(message, fields) => {
				warnings.push({ message, fields });
			},
		);

		expect(settingsStore.runtime().artifacts.models.source).toBe("hf-download");
		expect(settingsStore.runtime().artifacts.image.source).toBe("control-server");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.fields?.source).toBe("persisted");
		const serialized = JSON.stringify(warnings);
		expect(serialized).toContain(
			JSON.stringify({
				key: "settings.artifacts.models.source",
				from: "control-server",
				to: "hf-download",
			}),
		);
		expect(serialized).toContain(
			JSON.stringify({
				key: "settings.artifacts.image.source",
				from: "hf-download",
				to: "control-server",
			}),
		);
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
