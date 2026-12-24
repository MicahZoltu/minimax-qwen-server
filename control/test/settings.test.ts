import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import {
	DbSettingsStore,
	SETTINGS_KV_KEY,
	defaultRuntimeSettings,
	mergeSettings,
	runtimeFromSettings,
	unconfiguredSettingsWarnings,
	validateRuntimeSettings,
} from "../src/settings.ts";
import type { SettingsKvStore } from "../src/settings.ts";
import type { RuntimeSettings, Settings } from "../src/types.ts";
import { makeSettings } from "./fakes.ts";

const SECRETS_DIR = "/control-test/secrets";
const SSH_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const PUBLIC_ORIGIN_ERROR = /settings\.web\.publicOrigin must be an absolute http or https origin/;

class FlakyKvStore implements SettingsKvStore {
	private readonly values = new Map<string, string>();
	failWrites = false;

	getKv(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setKv(key: string, value: string): void {
		if (this.failWrites) throw new Error("kv write failed");
		this.values.set(key, value);
	}
}

function makeStore(secrets: MemorySecretsStore = new MemorySecretsStore()): DbSettingsStore {
	return new DbSettingsStore(
		store,
		secrets,
		SECRETS_DIR,
		defaultRuntimeSettings(),
	);
}

let store: Store;

beforeEach(() => {
	store = Store.open(":memory:");
});

describe("DbSettingsStore", () => {
	test("seeds the built-in runtime defaults on a fresh database", () => {
		const settingsStore = makeStore();
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "http://localhost" },
			massed: { imageId: null, imageName: null, sshKeyName: null },
		});
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(JSON.stringify(settingsStore.runtime()));

		const reopened = makeStore();
		expect(reopened.runtime()).toEqual(settingsStore.runtime());
	});

	test("updates runtime settings and validates the merged document", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { imageId: 7, imageName: null, sshKeyName: "control" },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.imageId).toBe(7);
		expect(next.massed.sshKeyName).toBe("control");

		const reopened = makeStore();
		expect(reopened.runtime().web.publicOrigin).toBe("https://control.example");
		expect(reopened.runtime().massed.imageId).toBe(7);
	});

	test("ignores removed and unknown fields when updating", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example", sessionHours: 2 },
			massed: { imageName: "runtime", inventoryPollSec: 60 },
			watchdog: { idleMinutes: 5 },
		});
		expect(next).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { imageId: null, imageName: "runtime", sshKeyName: null },
		});
	});

	test("leaves the stored document unchanged when a patch is invalid", () => {
		const settingsStore = makeStore();
		const storedBefore = store.getKv(SETTINGS_KV_KEY);
		expect(() => settingsStore.update({ web: { publicOrigin: "not-an-origin" } })).toThrow(PUBLIC_ORIGIN_ERROR);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(storedBefore);
		expect(settingsStore.runtime()).toEqual(defaultRuntimeSettings());
	});

	test("keeps the previous cache when persisting an update fails", () => {
		const kv = new FlakyKvStore();
		const settingsStore = new DbSettingsStore(
			kv,
			new MemorySecretsStore(),
			SECRETS_DIR,
			defaultRuntimeSettings(),
		);
		const previous = settingsStore.update({ web: { publicOrigin: "https://control.example" } });
		const storedBefore = kv.getKv(SETTINGS_KV_KEY);

		kv.failWrites = true;
		expect(() => settingsStore.update({ massed: { imageId: 7 } })).toThrow("kv write failed");

		expect(settingsStore.runtime()).toEqual(previous);
		expect(kv.getKv(SETTINGS_KV_KEY)).toBe(storedBefore);
	});
});

describe("stored legacy settings", () => {
	test("reads only the retained keys from an existing stored document", () => {
		const legacy = {
			web: { publicOrigin: "https://control.example", sessionHours: 168 },
			massed: {
				baseUrl: "https://vm.example/api/v1",
				productName: "gpu_1x_pro_6000_blackwell",
				imageId: 7,
				imageName: null,
				sshKeyName: "control",
			},
			queue: { concurrency: 1, maxDepth: 1000 },
			artifacts: { models: { source: "massed-persistent" } },
		};
		store.setKv(SETTINGS_KV_KEY, JSON.stringify(legacy));
		const settingsStore = makeStore();
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { imageId: 7, imageName: null, sshKeyName: "control" },
		});
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(JSON.stringify(legacy));
	});

	test("rejects a stored document that is not valid JSON without overwriting it", () => {
		const corrupt = "{not json";
		store.setKv(SETTINGS_KV_KEY, corrupt);
		expect(() => makeStore()).toThrow(/not valid JSON/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(corrupt);
	});
});

describe("validateRuntimeSettings", () => {
	test("merges a partial patch over the defaults", () => {
		const defaults = defaultRuntimeSettings();
		const validated = validateRuntimeSettings({ massed: { imageName: "runtime" } }, defaults);
		expect(validated.massed.imageName).toBe("runtime");
		expect(validated.massed.imageId).toBeNull();
		expect(validated.web.publicOrigin).toBe(defaults.web.publicOrigin);
	});

	test("accepts http and https origins", () => {
		const defaults = defaultRuntimeSettings();
		for (const origin of ["http://localhost", "https://control.example"]) {
			const validated = validateRuntimeSettings({ web: { publicOrigin: origin } }, defaults);
			expect(validated.web.publicOrigin).toBe(origin);
		}
	});

	test("rejects an origin that is not an absolute http or https origin", () => {
		const defaults = defaultRuntimeSettings();
		const bareHost = { web: { publicOrigin: "control.example" } };
		const relativePath = { web: { publicOrigin: "/relative" } };
		expect(() => validateRuntimeSettings(bareHost, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
		expect(() => validateRuntimeSettings(relativePath, defaults)).toThrow(
			/settings\.web\.publicOrigin/,
		);
	});

	test("rejects non-http schemes and extra path, query, or fragment components", () => {
		const defaults = defaultRuntimeSettings();
		const patches = [
			{ web: { publicOrigin: "ftp://control.example" } },
			{ web: { publicOrigin: "https://control.example/foo" } },
			{ web: { publicOrigin: "https://control.example?x=1" } },
			{ web: { publicOrigin: "https://control.example#x" } },
			{ web: { publicOrigin: "https://control.example/" } },
		];
		for (const patch of patches) {
			expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
		}
	});

	test("rejects a non-integer image id", () => {
		const defaults = defaultRuntimeSettings();
		expect(() => validateRuntimeSettings({ massed: { imageId: 1.5 } }, defaults)).toThrow(
			/settings\.massed\.imageId/,
		);
	});
});

describe("unconfiguredSettingsWarnings", () => {
	test("reports no warnings for a fully configured install", () => {
		expect(unconfiguredSettingsWarnings(makeSettings())).toEqual([]);
	});

	test("warns when the launch image is unset", () => {
		const settings: Settings = makeSettings();
		settings.massed.imageId = null;
		settings.massed.imageName = null;
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.massed\.imageId and settings\.massed\.imageName/);
	});

	test("does not warn when an image id is set", () => {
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
		settings.web.publicOrigin = "http://localhost";
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.web\.publicOrigin/);
	});
});

describe("runtimeFromSettings", () => {
	test("drops secrets and derived fields", () => {
		const runtime = runtimeFromSettings(makeSettings());
		expect(runtime).toEqual({
			web: { publicOrigin: "https://control.example:8443" },
			massed: { imageId: null, imageName: "tela-runtime", sshKeyName: "control" },
		});
	});
});

describe("mergeSettings", () => {
	test("composes runtime settings and secrets", () => {
		const runtime: RuntimeSettings = defaultRuntimeSettings();
		const secrets = new MemorySecretsStore();
		secrets.write("massedToken", "token");
		secrets.write("sshPrivateKey", SSH_PRIVATE_KEY);

		const settings = mergeSettings(runtime, secrets, SECRETS_DIR);
		expect(settings.web.publicOrigin).toBe("http://localhost");
		expect(settings.massed.token).toBe("token");
		expect(settings.ssh.privateKeyPath).toBe("/control-test/secrets/ssh_key");
	});

	test("leaves absent secrets null", () => {
		const settings = mergeSettings(defaultRuntimeSettings(), new MemorySecretsStore(), SECRETS_DIR);
		expect(settings.massed.token).toBeNull();
		expect(settings.ssh.privateKeyPath).toBeNull();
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
