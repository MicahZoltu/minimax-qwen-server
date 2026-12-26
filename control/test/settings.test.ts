import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { CONTROL_KEY_MARKER_KV_KEY } from "../src/constants.ts";
import { generateControlKeyPair } from "../src/provisioner/control-key.ts";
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
			massed: { extraSshKeyName: null },
		});
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(JSON.stringify(settingsStore.runtime()));

		const reopened = makeStore();
		expect(reopened.runtime()).toEqual(settingsStore.runtime());
	});

	test("updates runtime settings and validates the merged document", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.extraSshKeyName).toBe("laptop");

		const reopened = makeStore();
		expect(reopened.runtime().web.publicOrigin).toBe("https://control.example");
		expect(reopened.runtime().massed.extraSshKeyName).toBe("laptop");
	});

	test("ignores removed and unknown fields when updating", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example", sessionHours: 2 },
			massed: { imageId: 7, imageName: "runtime", extraSshKeyName: "laptop", inventoryPollSec: 60 },
			watchdog: { idleMinutes: 5 },
		});
		expect(next).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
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
		expect(() => settingsStore.update({ massed: { extraSshKeyName: "laptop" } })).toThrow(
			"kv write failed",
		);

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
				imageName: "tela-runtime",
				extraSshKeyName: "laptop",
			},
			queue: { concurrency: 1, maxDepth: 1000 },
			artifacts: { models: { source: "massed-persistent" } },
		};
		store.setKv(SETTINGS_KV_KEY, JSON.stringify(legacy));
		const settingsStore = makeStore();
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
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
		const validated = validateRuntimeSettings({ massed: { extraSshKeyName: "laptop" } }, defaults);
		expect(validated.massed.extraSshKeyName).toBe("laptop");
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
});

describe("unconfiguredSettingsWarnings", () => {
	test("reports no warnings for a fully configured install", () => {
		expect(unconfiguredSettingsWarnings(makeSettings())).toEqual([]);
	});

	test("reports no warning for the optional extra SSH key, which is unset by default", () => {
		const settings: Settings = makeSettings();
		settings.massed.extraSshKeyName = null;
		expect(unconfiguredSettingsWarnings(settings)).toEqual([]);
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
			massed: { extraSshKeyName: null },
		});
	});
});

describe("mergeSettings", () => {
	test("composes runtime settings and secrets", () => {
		const runtime: RuntimeSettings = defaultRuntimeSettings();
		const secrets = new MemorySecretsStore();
		secrets.write("massedToken", "token");
		secrets.write("sshPrivateKey", SSH_PRIVATE_KEY);

		const settings = mergeSettings(runtime, secrets, SECRETS_DIR, null);
		expect(settings.web.publicOrigin).toBe("http://localhost");
		expect(settings.massed.token).toBe("token");
		expect(settings.ssh.privateKeyPath).toBe("/control-test/secrets/ssh_key");
	});

	test("leaves absent secrets null", () => {
		const settings = mergeSettings(defaultRuntimeSettings(), new MemorySecretsStore(), SECRETS_DIR, null);
		expect(settings.massed.token).toBeNull();
		expect(settings.ssh.privateKeyPath).toBeNull();
		expect(settings.ssh.keyOwner).toBe("none");
		expect(settings.ssh.storedPublicKeyLine).toBeNull();
	});

	test("reports the control plane's own key when the stored key matches the recorded public line", () => {
		const pair = generateControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);

		const settings = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, pair.publicKeyLine);

		expect(settings.ssh.keyOwner).toBe("control-plane");
		expect(settings.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);
	});

	test("reports a stored key the control plane did not record as the operator's", () => {
		const pair = generateControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);

		const recorded = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, null);
		expect(recorded.ssh.keyOwner).toBe("operator");
		// The operator's key is still the key the control plane connects with, so the line a launch compares the vendor's entry against is derived from it too.
		expect(recorded.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);

		const replaced = mergeSettings(
			defaultRuntimeSettings(),
			secrets,
			SECRETS_DIR,
			generateControlKeyPair().publicKeyLine,
		);
		expect(replaced.ssh.keyOwner).toBe("operator");
		expect(replaced.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);
	});

	test("leaves the derived line null for a stored key this build cannot read", () => {
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", SSH_PRIVATE_KEY);

		const settings = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, null);

		expect(settings.ssh.keyOwner).toBe("operator");
		expect(settings.ssh.storedPublicKeyLine).toBeNull();
	});

	test("reads the recorded public line from the kv row to decide ownership", () => {
		const pair = generateControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		const settingsStore = new DbSettingsStore(
			store,
			secrets,
			SECRETS_DIR,
			defaultRuntimeSettings(),
		);
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");

		store.setKv(CONTROL_KEY_MARKER_KV_KEY, pair.publicKeyLine);

		expect(settingsStore.get().ssh.keyOwner).toBe("control-plane");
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
