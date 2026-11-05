import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	artifactsBaseUrl,
	hostScriptPath,
	loadConfig,
	resolvePaths,
	resolveRoot,
} from "../src/config.ts";
import { defaultRuntimeSettings, validateRuntimeSettings } from "../src/settings.ts";

const ENV_KEYS = [
	"CONTROL_ROOT",
	"CONTROL_CONFIG",
	"CONTROL_DB_PATH",
	"CONTROL_SECRETS_DIR",
	"CONTROL_LOGS_DIR",
	"CONTROL_OUTPUTS_DIR",
	"CONTROL_HOST",
	"CONTROL_PORT",
	"CONTROL_TRUST_PROXY",
];

const ROOT = "/control-test";
const ARTIFACTS_DIR = join(ROOT, "control", "data", "artifacts");

const RUNTIME = {
	web: { publicOrigin: "https://control.example.test", sessionHours: 168 },
	massed: {
		baseUrl: "https://massed.example.test/api/v1",
		regionName: "any",
		productName: "MASSED_PRODUCT_NAME",
		imageId: null,
		imageName: null,
		volumeName: "h3-artifacts",
		instanceNamePrefix: "h3-control",
		sshKeyName: null,
		inventoryPollSec: 60,
		launchTimeoutSec: 300,
	},
	provision: { bootTimeoutSec: 240, sshTimeoutSec: 300, teardownTimeoutSec: 600 },
	watchdog: {
		idleMinutes: 20,
		reminderMinutes: [15, 10, 5],
		pollIntervalSec: 30,
		activityDebounceSec: 30,
	},
	storage: {
		localRoot: "/scratch",
		persistentMount: "/persistent",
	},
	artifacts: {
		models: { source: "hf-download" },
		image: { source: "control-server" },
	},
	queue: { concurrency: 1, maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
	security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	ssh: {
		user: "root",
		port: 22,
		knownHostsPath: null,
		connectTimeoutSec: 20,
		keepaliveSec: 15,
		tunnels: { comfyui: 8188, h3: 30010, qwen: 30011 },
	},
	host: {
		payloadDir: "/opt/massed",
		bootstrapScript: "host/bootstrap.sh",
		upScript: "host/up.sh",
		teardownScript: "host/teardown.sh",
		statusScript: "host/status.sh",
	},
};

function clone<T>(value: T): T {
	return structuredClone(value);
}

const CONTROL_ROOT = join(import.meta.dir, "..");
const EXAMPLE_SETTINGS = join(CONTROL_ROOT, "config", "settings.example.json");
const JSONC_SETTINGS = join(CONTROL_ROOT, "bun.lock");
const NOT_JSON_SETTINGS = join(import.meta.dir, "fixtures", "not-json.txt");
const LEGACY_CONTROL_SERVER_SEED = join(
	import.meta.dir,
	"fixtures",
	"seed-legacy-control-server.json",
);
const LEGACY_REGISTRY_SEED = join(import.meta.dir, "fixtures", "seed-legacy-registry.json");

const NO_WARN = {
	warn: (_message: string, _fields?: Record<string, unknown>): void => {},
};

interface CapturedWarning {
	message: string;
	fields?: Record<string, unknown>;
}

function collectingWarn(warnings: CapturedWarning[]) {
	return (message: string, fields?: Record<string, unknown>): void => {
		warnings.push({ message, fields });
	};
}

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
});

describe("resolveRoot", () => {
	test("defaults to the repository root derived from the module location", () => {
		expect(resolveRoot()).toBe(join(import.meta.dir, "..", ".."));
	});

	test("honours CONTROL_ROOT", () => {
		process.env.CONTROL_ROOT = "/srv/repo";
		expect(resolveRoot()).toBe("/srv/repo");
	});

	test("trims CONTROL_ROOT", () => {
		process.env.CONTROL_ROOT = "  /srv/repo  ";
		expect(resolveRoot()).toBe("/srv/repo");
	});
});

describe("resolvePaths", () => {
	test("derives every path from the repository root", () => {
		const paths = resolvePaths("/srv/repo");
		expect(paths.root).toBe("/srv/repo");
		expect(paths.control).toBe("/srv/repo/control");
		expect(paths.config).toBe("/srv/repo/control/config");
		expect(paths.data).toBe("/srv/repo/control/data");
		expect(paths.logs).toBe("/srv/repo/control/logs");
		expect(paths.secrets).toBe("/srv/repo/control/secrets");
		expect(paths.models).toBe("/srv/repo/control/models");
		expect(paths.outputs).toBe("/srv/repo/control/outputs");
		expect(paths.host).toBe("/srv/repo/host");
		expect(paths.tools).toBe("/srv/repo/tools");
		expect(paths.dbPath).toBe("/srv/repo/control/data/control.sqlite");
		expect(paths.settingsPath).toBe("/srv/repo/control/config/settings.json");
	});

	test("honours the control env overrides", () => {
		process.env.CONTROL_DB_PATH = "/var/lib/control/db.sqlite";
		process.env.CONTROL_SECRETS_DIR = "/var/lib/control/secrets";
		process.env.CONTROL_LOGS_DIR = "/data/logs";
		process.env.CONTROL_OUTPUTS_DIR = "/data/outputs";
		process.env.CONTROL_CONFIG = "/etc/control/settings.json";
		const paths = resolvePaths("/srv/repo");
		expect(paths.dbPath).toBe("/var/lib/control/db.sqlite");
		expect(paths.secrets).toBe("/var/lib/control/secrets");
		expect(paths.logs).toBe("/data/logs");
		expect(paths.outputs).toBe("/data/outputs");
		expect(paths.settingsPath).toBe("/etc/control/settings.json");
	});
});

describe("loadConfig", () => {
	test("starts with built-in defaults when nothing is configured", () => {
		const config = loadConfig(ROOT, NO_WARN);
		expect(config.deployment.host).toBe("127.0.0.1");
		expect(config.deployment.port).toBe(8080);
		expect(config.deployment.trustProxy).toBe(false);
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.runtime.storage.artifactsDir).toBe(ARTIFACTS_DIR);
		expect(config.runtime.artifacts.models.source).toBe("hf-download");
		expect(config.runtime.artifacts.image.source).toBe("control-server");
	});

	test("parses the shipped example", () => {
		process.env.CONTROL_CONFIG = EXAMPLE_SETTINGS;
		const config = loadConfig(ROOT, NO_WARN);
		expect(config.deployment.host).toBe("127.0.0.1");
		expect(config.deployment.port).toBe(8080);
		expect(config.deployment.trustProxy).toBe(false);
		expect(config.runtime.web.publicOrigin).toBe("https://control.example");
		expect(config.runtime.massed.instanceNamePrefix).toBe("h3-control");
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.runtime.ssh.tunnels.qwen).toBe(30011);
		expect(config.runtime.watchdog.reminderMinutes).toEqual([15, 10, 5]);
		expect(config.runtime.queue.concurrency).toBe(1);
		expect(config.runtime.provision.teardownTimeoutSec).toBe(600);
	});

	test("normalizes a legacy runtime seed before validating it", () => {
		for (const fixture of [LEGACY_CONTROL_SERVER_SEED, LEGACY_REGISTRY_SEED]) {
			process.env.CONTROL_CONFIG = fixture;
			const config = loadConfig(ROOT, NO_WARN);
			expect(config.runtime.artifacts.models.source).toBe("hf-download");
			expect(config.runtime.artifacts.image.source).toBe("control-server");
			expect(Object.keys(config.runtime.artifacts).sort()).toEqual(["image", "models"]);
		}
	});

	test("reports the seed normalization changes with their old and new values", () => {
		const cases = [
			{
				fixture: LEGACY_CONTROL_SERVER_SEED,
				changes: [
					{ key: "settings.artifacts.cases", from: { source: "massed-persistent" }, to: null },
					{ key: "settings.artifacts.models.source", from: "control-server", to: "hf-download" },
					{ key: "settings.artifacts.image.source", from: "hf-download", to: "control-server" },
				],
			},
			{
				fixture: LEGACY_REGISTRY_SEED,
				changes: [
					{ key: "settings.artifacts.cases", from: { source: "control-server" }, to: null },
					{ key: "settings.artifacts.models.source", from: "registry", to: "hf-download" },
					{ key: "settings.artifacts.image.source", from: "hf-download", to: "control-server" },
				],
			},
		];
		for (const testCase of cases) {
			process.env.CONTROL_CONFIG = testCase.fixture;
			const warnings: CapturedWarning[] = [];
			loadConfig(ROOT, { warn: collectingWarn(warnings) });
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.message).toBe(
				"runtime settings were normalized to supported artifact sources",
			);
			expect(warnings[0]?.fields).toEqual({ source: "seed", changes: testCase.changes });
		}
	});

	test("does not report normalization when every seeded source is supported", () => {
		process.env.CONTROL_CONFIG = EXAMPLE_SETTINGS;
		const warnings: CapturedWarning[] = [];
		loadConfig(ROOT, { warn: collectingWarn(warnings) });
		expect(warnings).toEqual([]);
	});

	test("merges a partial runtime block over the built-in defaults", () => {
		const config = validateRuntimeSettings(
			{ massed: { productName: "custom-product" } },
			defaultRuntimeSettings(ARTIFACTS_DIR),
		);
		expect(config.massed.productName).toBe("custom-product");
		expect(config.massed.volumeName).toBe("h3-artifacts");
		expect(config.queue.maxAttempts).toBe(5);
	});

	test("tolerates JSONC trailing commas", () => {
		process.env.CONTROL_CONFIG = JSONC_SETTINGS;
		const config = loadConfig(ROOT, NO_WARN);
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.deployment.port).toBe(8080);
	});

	test("throws a descriptive error for an invalid runtime value", () => {
		const broken = clone(RUNTIME);
		broken.watchdog.reminderMinutes = [25, 10];
		expect(() =>
			validateRuntimeSettings(broken, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/idleMinutes/);
	});

	test("rejects a non-1 queue concurrency", () => {
		const broken = clone(RUNTIME);
		broken.queue.concurrency = 2;
		expect(() =>
			validateRuntimeSettings(broken, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/settings\.queue\.concurrency/);
	});

	test("rejects an invalid artifact source enum", () => {
		const broken = clone(RUNTIME);
		broken.artifacts.models.source = "ftp";
		expect(() =>
			validateRuntimeSettings(broken, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/settings\.artifacts\.models\.source/);
	});

	test("accepts only host-executable model sources", () => {
		const unsupported = clone(RUNTIME);
		unsupported.artifacts.models.source = "control-server";
		expect(() =>
			validateRuntimeSettings(unsupported, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/settings\.artifacts\.models\.source/);

		const persistent = clone(RUNTIME);
		persistent.artifacts.models.source = "massed-persistent";
		expect(() =>
			validateRuntimeSettings(persistent, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).not.toThrow();
	});

	test("rejects hf-download for images and accepts executable image sources", () => {
		const unsupported = clone(RUNTIME);
		unsupported.artifacts.image.source = "hf-download";
		expect(() =>
			validateRuntimeSettings(unsupported, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/settings\.artifacts\.image\.source/);

		for (const source of ["control-server", "registry", "massed-persistent"] as const) {
			const supported = clone(RUNTIME);
			supported.artifacts.image.source = source;
			expect(() =>
				validateRuntimeSettings(supported, defaultRuntimeSettings(ARTIFACTS_DIR)),
			).not.toThrow();
		}
	});

	test("ignores a legacy cases artifact key when validating the effective document", () => {
		const legacy = clone(RUNTIME);
		const withCases: Record<string, unknown> = { ...legacy.artifacts, cases: { source: "massed-persistent" } };
		const parsed = validateRuntimeSettings(
			{ ...legacy, artifacts: withCases },
			defaultRuntimeSettings(ARTIFACTS_DIR),
		);
		expect(parsed.artifacts).toEqual({
			models: { source: "hf-download" },
			image: { source: "control-server" },
		});
	});

	test("requires reminderMinutes to be strictly descending", () => {
		const ascending = clone(RUNTIME);
		ascending.watchdog.reminderMinutes = [5, 10, 15];
		expect(() =>
			validateRuntimeSettings(ascending, defaultRuntimeSettings(ARTIFACTS_DIR)),
		).toThrow(/strictly descending/);
	});

	test("throws when the config file is unreadable JSON", () => {
		process.env.CONTROL_CONFIG = NOT_JSON_SETTINGS;
		expect(() => loadConfig(ROOT, NO_WARN)).toThrow(/invalid JSON/);
	});
});

describe("deployment environment overrides", () => {
	test("CONTROL_HOST and CONTROL_PORT override the listen address", () => {
		process.env.CONTROL_HOST = " 10.0.0.9 ";
		process.env.CONTROL_PORT = "9443";
		const config = loadConfig(ROOT, NO_WARN);
		expect(config.deployment.host).toBe("10.0.0.9");
		expect(config.deployment.port).toBe(9443);
	});

	test("CONTROL_TRUST_PROXY overrides deployment.trustProxy", () => {
		process.env.CONTROL_TRUST_PROXY = "true";
		expect(loadConfig(ROOT, NO_WARN).deployment.trustProxy).toBe(true);

		process.env.CONTROL_TRUST_PROXY = "false";
		expect(loadConfig(ROOT, NO_WARN).deployment.trustProxy).toBe(false);
	});

	test("rejects an invalid CONTROL_TRUST_PROXY", () => {
		process.env.CONTROL_TRUST_PROXY = "maybe";
		expect(() => loadConfig(ROOT, NO_WARN)).toThrow(/CONTROL_TRUST_PROXY/);
	});

	test("rejects an invalid CONTROL_PORT", () => {
		process.env.CONTROL_PORT = "not-a-port";
		expect(() => loadConfig(ROOT, NO_WARN)).toThrow(/CONTROL_PORT/);
	});
});

describe("host script and artifact URLs", () => {
	test("resolves host script paths against the payload directory", () => {
		expect(hostScriptPath("/opt/massed", "host/bootstrap.sh")).toBe(
			"/opt/massed/host/bootstrap.sh",
		);
		expect(hostScriptPath("/opt/massed", "/abs/script.sh")).toBe("/abs/script.sh");
	});

	test("derives the artifacts base URL from the public origin", () => {
		expect(artifactsBaseUrl("https://control.example")).toBe("https://control.example/artifacts");
		expect(artifactsBaseUrl("https://control.example/")).toBe("https://control.example/artifacts");
	});
});
