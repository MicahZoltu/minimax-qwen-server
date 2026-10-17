import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolvePaths, resolveRoot } from "../src/config.ts";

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
		outputCopyTimeoutSec: 900,
		syncTimeoutSec: 900,
	},
	artifacts: {
		models: { source: "massed-persistent" },
		image: { source: "massed-persistent" },
		cases: { source: "massed-persistent" },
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

let root: string;

function writeSettings(value: unknown): void {
	mkdirSync(join(root, "control", "config"), { recursive: true });
	writeFileSync(
		join(root, "control", "config", "settings.json"),
		JSON.stringify(value),
		"utf8",
	);
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "control-config-"));
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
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
		const config = loadConfig(root);
		expect(config.deployment.host).toBe("127.0.0.1");
		expect(config.deployment.port).toBe(8080);
		expect(config.deployment.trustProxy).toBe(false);
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.runtime.storage.artifactsDir).toBe(join(root, "control", "data", "artifacts"));
		expect(config.runtime.artifacts.models.source).toBe("massed-persistent");
	});

	test("parses the deployment and runtime blocks", () => {
		writeSettings({ deployment: { host: "10.0.0.5", port: 9000 }, runtime: RUNTIME });
		const config = loadConfig(root);
		expect(config.deployment.host).toBe("10.0.0.5");
		expect(config.deployment.port).toBe(9000);
		expect(config.runtime.web.publicOrigin).toBe("https://control.example.test");
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.runtime.ssh.tunnels.qwen).toBe(30011);
		expect(config.runtime.watchdog.reminderMinutes).toEqual([15, 10, 5]);
		expect(config.runtime.queue.concurrency).toBe(1);
	});

	test("merges a partial runtime block over the built-in defaults", () => {
		writeSettings({ runtime: { massed: { productName: "custom-product" } } });
		const config = loadConfig(root);
		expect(config.runtime.massed.productName).toBe("custom-product");
		expect(config.runtime.massed.volumeName).toBe("h3-artifacts");
		expect(config.runtime.queue.maxAttempts).toBe(5);
	});

	test("parses the shipped example", () => {
		const example = join(import.meta.dir, "..", "config", "settings.example.json");
		const paths = resolvePaths(root);
		mkdirSync(paths.config, { recursive: true });
		const text = readFileSync(example, "utf8");
		writeFileSync(paths.settingsPath, text, "utf8");
		const config = loadConfig(root);
		expect(config.runtime.massed.instanceNamePrefix).toBe("h3-control");
		expect(config.runtime.provision.teardownTimeoutSec).toBe(600);
	});

	test("parses JSONC comments and trailing commas", () => {
		const paths = resolvePaths(root);
		mkdirSync(paths.config, { recursive: true });
		const text = `{
			// top-level comment
			"deployment": { "host": "127.0.0.1", "port": 8080, },
			"runtime": {
				/* block comment */
				"massed": { "baseUrl": "https://massed.example.test/api/v1" },
			},
		}`;
		writeFileSync(paths.settingsPath, text, "utf8");
		const config = loadConfig(root);
		expect(config.runtime.massed.baseUrl).toBe("https://massed.example.test/api/v1");
	});

	test("throws a descriptive error for an invalid runtime value", () => {
		const broken = clone(RUNTIME);
		broken.watchdog.reminderMinutes = [25, 10];
		writeSettings({ runtime: broken });
		expect(() => loadConfig(root)).toThrow(/idleMinutes/);
	});

	test("rejects an out-of-range listen port", () => {
		writeSettings({ deployment: { port: 70000 } });
		expect(() => loadConfig(root)).toThrow(/settings\.deployment\.port/);
	});

	test("rejects a non-1 queue concurrency", () => {
		const broken = clone(RUNTIME);
		broken.queue.concurrency = 2;
		writeSettings({ runtime: broken });
		expect(() => loadConfig(root)).toThrow(/settings\.queue\.concurrency/);
	});

	test("rejects an invalid artifact source enum", () => {
		const broken = clone(RUNTIME);
		(broken.artifacts.models as { source: string }).source = "ftp";
		writeSettings({ runtime: broken });
		expect(() => loadConfig(root)).toThrow(/settings\.artifacts\.models\.source/);
	});

	test("requires reminderMinutes to be strictly descending", () => {
		const ascending = clone(RUNTIME);
		ascending.watchdog.reminderMinutes = [5, 10, 15];
		writeSettings({ runtime: ascending });
		expect(() => loadConfig(root)).toThrow(/strictly descending/);
	});

	test("throws when the config file is unreadable JSON", () => {
		mkdirSync(join(root, "control", "config"), { recursive: true });
		writeFileSync(join(root, "control", "config", "settings.json"), "{not json", "utf8");
		expect(() => loadConfig(root)).toThrow(/invalid JSON/);
	});
});

describe("deployment environment overrides", () => {
	test("CONTROL_HOST and CONTROL_PORT override the listen address", () => {
		writeSettings({ deployment: { host: "127.0.0.1", port: 8080 } });
		process.env.CONTROL_HOST = " 10.0.0.9 ";
		process.env.CONTROL_PORT = "9443";
		const config = loadConfig(root);
		expect(config.deployment.host).toBe("10.0.0.9");
		expect(config.deployment.port).toBe(9443);
	});

	test("CONTROL_TRUST_PROXY overrides deployment.trustProxy", () => {
		writeSettings({ deployment: { trustProxy: false } });
		process.env.CONTROL_TRUST_PROXY = "true";
		expect(loadConfig(root).deployment.trustProxy).toBe(true);

		writeSettings({ deployment: { trustProxy: true } });
		process.env.CONTROL_TRUST_PROXY = "false";
		expect(loadConfig(root).deployment.trustProxy).toBe(false);
	});

	test("rejects an invalid CONTROL_TRUST_PROXY", () => {
		writeSettings({ deployment: {} });
		process.env.CONTROL_TRUST_PROXY = "maybe";
		expect(() => loadConfig(root)).toThrow(/CONTROL_TRUST_PROXY/);
	});

	test("rejects an invalid CONTROL_PORT", () => {
		writeSettings({ deployment: {} });
		process.env.CONTROL_PORT = "not-a-port";
		expect(() => loadConfig(root)).toThrow(/CONTROL_PORT/);
	});
});
