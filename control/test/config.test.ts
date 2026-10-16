import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, resolvePaths, resolveRoot } from "../src/config.ts";

const ENV_KEYS = [
	"CONTROL_ROOT",
	"CONTROL_CONFIG",
	"CONTROL_DB_PATH",
	"CONTROL_SECRETS_DIR",
	"CONTROL_TLS_CERT",
	"CONTROL_TLS_KEY",
	"CONTROL_TRUST_PROXY",
	"CONTROL_SSH_KNOWN_HOSTS",
	"MASSED_API_BASE",
	"MASSED_API_TOKEN",
	"MASSED_SSH_KEY_FILE",
	"MASSED_SSH_KEY_NAME",
];

const SETTINGS = {
	web: {
		host: "0.0.0.0",
		port: 8443,
		sessionHours: 168,
		publicOrigin: "https://CONTROL_HOST:8443",
		trustProxy: false,
	},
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
	queue: { concurrency: 1, maxDepth: 1000, defaultTimeoutSec: 3600 },
	security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	ssh: {
		user: "root",
		port: 22,
		connectTimeoutSec: 20,
		keepaliveSec: 15,
		tunnels: { comfyui: 8188, h3: 30010, qwen: 30011 },
	},
	host: {
		bootstrapScript: "host/bootstrap.sh",
		upScript: "host/up.sh",
		downScript: "host/down.sh",
		teardownScript: "host/teardown.sh",
		statusScript: "host/status.sh",
		warmupScript: "host/warmup.sh",
		envFile: "host/env.sh",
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

function clone(): typeof SETTINGS {
	return structuredClone(SETTINGS);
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
		expect(paths.tlsCert).toBe("/srv/repo/control/secrets/tls.crt");
		expect(paths.tlsKey).toBe("/srv/repo/control/secrets/tls.key");
	});

	test("honours the control env overrides", () => {
		process.env.CONTROL_DB_PATH = "/var/lib/control/db.sqlite";
		process.env.CONTROL_SECRETS_DIR = "/var/lib/control/secrets";
		process.env.CONTROL_TLS_CERT = "/etc/control/tls.crt";
		process.env.CONTROL_TLS_KEY = "/etc/control/tls.key";
		process.env.CONTROL_CONFIG = "/etc/control/settings.json";
		const paths = resolvePaths("/srv/repo");
		expect(paths.dbPath).toBe("/var/lib/control/db.sqlite");
		expect(paths.secrets).toBe("/var/lib/control/secrets");
		expect(paths.tlsCert).toBe("/etc/control/tls.crt");
		expect(paths.tlsKey).toBe("/etc/control/tls.key");
		expect(paths.settingsPath).toBe("/etc/control/settings.json");
	});
});

describe("loadSettings", () => {
	test("parses the full settings file", () => {
		writeSettings(SETTINGS);
		const settings = loadSettings(root);
		expect(settings.web.port).toBe(8443);
		expect(settings.web.publicOrigin).toBe("https://CONTROL_HOST:8443");
		expect(settings.massed.volumeName).toBe("h3-artifacts");
		expect(settings.ssh.tunnels.qwen).toBe(30011);
		expect(settings.watchdog.reminderMinutes).toEqual([15, 10, 5]);
		expect(settings.artifacts.models.source).toBe("massed-persistent");
		expect(settings.queue.concurrency).toBe(1);
		expect(settings.web.bootstrapInsecureTls).toBe(false);
		expect(settings.queue.maxAttempts).toBe(5);
		expect(settings.host.payloadDir).toBe("/opt/massed");
		expect(settings.storage.artifactsDir).toBe(join(root, "control", "artifacts"));
	});

	test("parses explicit new keys", () => {
		const configured = clone();
		(configured.web as Record<string, unknown>).bootstrapInsecureTls = true;
		(configured.storage as Record<string, unknown>).artifactsDir = "/srv/artifacts";
		(configured.queue as Record<string, unknown>).maxAttempts = 9;
		(configured.host as Record<string, unknown>).payloadDir = "/opt/custom";
		writeSettings(configured);
		const settings = loadSettings(root);
		expect(settings.web.bootstrapInsecureTls).toBe(true);
		expect(settings.storage.artifactsDir).toBe("/srv/artifacts");
		expect(settings.queue.maxAttempts).toBe(9);
		expect(settings.host.payloadDir).toBe("/opt/custom");
	});

	test("rejects a non-boolean bootstrapInsecureTls", () => {
		const broken = clone();
		(broken.web as Record<string, unknown>).bootstrapInsecureTls = "yes";
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.web\.bootstrapInsecureTls/);
	});

	test("parses the shipped example", () => {
		const example = join(import.meta.dir, "..", "config", "settings.example.json");
		const paths = resolvePaths(root);
		mkdirSync(paths.config, { recursive: true });
		const text = readFileSync(example, "utf8");
		writeFileSync(paths.settingsPath, text, "utf8");
		const settings = loadSettings(root);
		expect(settings.massed.instanceNamePrefix).toBe("h3-control");
		expect(settings.provision.teardownTimeoutSec).toBe(600);
	});

	test("parses JSONC comments and trailing commas", () => {
		const paths = resolvePaths(root);
		mkdirSync(paths.config, { recursive: true });
		const text = `{
			// top-level comment
			"web": { "host": "0.0.0.0", "port": 8443, "sessionHours": 168, "publicOrigin": "https://x", "trustProxy": false },
			/* block comment */
			"massed": { "baseUrl": "https://massed.example.test/api/v1", "regionName": "any", "productName": "P", "imageId": null, "imageName": null, "volumeName": "v", "instanceNamePrefix": "i", "inventoryPollSec": 60, "launchTimeoutSec": 300, },
			"provision": { "bootTimeoutSec": 1, "sshTimeoutSec": 1, "teardownTimeoutSec": 1 },
			"watchdog": { "idleMinutes": 2, "reminderMinutes": [1], "pollIntervalSec": 1, "activityDebounceSec": 1 },
			"storage": { "localRoot": "/a", "persistentMount": "/b", "outputCopyTimeoutSec": 1, "syncTimeoutSec": 1 },
			"artifacts": { "models": { "source": "registry" }, "image": { "source": "registry" }, "cases": { "source": "registry" } },
			"queue": { "concurrency": 1, "maxDepth": 1, "defaultTimeoutSec": 1 },
			"security": { "maxLoginAttempts": 1, "lockoutMinutes": 1 },
			"ssh": { "user": "root", "port": 22, "connectTimeoutSec": 1, "keepaliveSec": 1, "tunnels": { "comfyui": 1, "h3": 2, "qwen": 3 } },
			"host": { "bootstrapScript": "a", "upScript": "b", "downScript": "c", "teardownScript": "d", "statusScript": "e", "warmupScript": "f", "envFile": "g" }
		}`;
		writeFileSync(paths.settingsPath, text, "utf8");
		const settings = loadSettings(root);
		expect(settings.massed.baseUrl).toBe("https://massed.example.test/api/v1");
	});

	test("does not corrupt string values containing comma-brace sequences", () => {
		const paths = resolvePaths(root);
		mkdirSync(paths.config, { recursive: true });
		const text = `{
			"web": { "host": "0.0.0.0", "port": 8443, "sessionHours": 168, "publicOrigin": "https://control.example.test/,}/", "trustProxy": false },
			"massed": { "baseUrl": "https://massed.example.test/api/v1", "regionName": "any", "productName": "P", "imageId": null, "imageName": null, "volumeName": "v,]", "instanceNamePrefix": "i", "inventoryPollSec": 60, "launchTimeoutSec": 300 },
			"provision": { "bootTimeoutSec": 1, "sshTimeoutSec": 1, "teardownTimeoutSec": 1 },
			"watchdog": { "idleMinutes": 2, "reminderMinutes": [1], "pollIntervalSec": 1, "activityDebounceSec": 1 },
			"storage": { "localRoot": "/a", "persistentMount": "/b", "outputCopyTimeoutSec": 1, "syncTimeoutSec": 1 },
			"artifacts": { "models": { "source": "registry" }, "image": { "source": "registry" }, "cases": { "source": "registry" } },
			"queue": { "concurrency": 1, "maxDepth": 1, "defaultTimeoutSec": 1 },
			"security": { "maxLoginAttempts": 1, "lockoutMinutes": 1 },
			"ssh": { "user": "root", "port": 22, "connectTimeoutSec": 1, "keepaliveSec": 1, "tunnels": { "comfyui": 1, "h3": 2, "qwen": 3 } },
			"host": { "bootstrapScript": "a", "upScript": "b", "downScript": "c", "teardownScript": "d", "statusScript": "e", "warmupScript": "f", "envFile": "g" },
		}`;
		writeFileSync(paths.settingsPath, text, "utf8");
		const settings = loadSettings(root);
		expect(settings.web.publicOrigin).toBe("https://control.example.test/,}/");
		expect(settings.massed.volumeName).toBe("v,]");
	});

	test("throws a descriptive error for a missing key", () => {
		const broken = clone();
		delete (broken as Record<string, unknown>).provision;
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.provision/);
	});

	test("throws for an out-of-range port", () => {
		const broken = clone();
		broken.web.port = 70000;
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.web\.port/);
	});

	test("throws for an out-of-range tunnel port", () => {
		const broken = clone();
		broken.ssh.tunnels.h3 = 0;
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.ssh\.tunnels\.h3/);
	});

	test("rejects an invalid artifact source enum", () => {
		const broken = clone();
		(broken.artifacts.models as { source: string }).source = "ftp";
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.artifacts\.models\.source/);
	});

	test("rejects a missing artifact kind", () => {
		const broken = clone();
		delete (broken.artifacts as Record<string, unknown>).cases;
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.artifacts\.cases/);
	});

	test("rejects a non-1 queue concurrency", () => {
		const broken = clone();
		broken.queue.concurrency = 2;
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.queue\.concurrency/);
	});

	test("rejects zero and fractional positive integers", () => {
		const zero = clone();
		zero.watchdog.idleMinutes = 0;
		writeSettings(zero);
		expect(() => loadSettings(root)).toThrow(/settings\.watchdog\.idleMinutes/);

		const fractional = clone();
		fractional.security.maxLoginAttempts = 2.5;
		writeSettings(fractional);
		expect(() => loadSettings(root)).toThrow(/settings\.security\.maxLoginAttempts/);
	});

	test("rejects an empty reminderMinutes array", () => {
		const broken = clone();
		broken.watchdog.reminderMinutes = [];
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.watchdog\.reminderMinutes/);
	});

	test("requires reminderMinutes to be strictly descending", () => {
		const ascending = clone();
		ascending.watchdog.reminderMinutes = [5, 10, 15];
		writeSettings(ascending);
		expect(() => loadSettings(root)).toThrow(/strictly descending/);

		const repeated = clone();
		repeated.watchdog.reminderMinutes = [10, 10];
		writeSettings(repeated);
		expect(() => loadSettings(root)).toThrow(/strictly descending/);
	});

	test("requires each reminder to be less than idleMinutes", () => {
		const broken = clone();
		broken.watchdog.idleMinutes = 20;
		broken.watchdog.reminderMinutes = [25, 10];
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/idleMinutes/);
	});

	test("accepts null imageId and imageName", () => {
		writeSettings(SETTINGS);
		const settings = loadSettings(root);
		expect(settings.massed.imageId).toBeNull();
		expect(settings.massed.imageName).toBeNull();
	});

	test("defaults trustProxy to false and parses an explicit boolean", () => {
		const withoutTrust = clone();
		delete (withoutTrust.web as Record<string, unknown>).trustProxy;
		writeSettings(withoutTrust);
		expect(loadSettings(root).web.trustProxy).toBe(false);

		const trusted = clone();
		trusted.web.trustProxy = true;
		writeSettings(trusted);
		expect(loadSettings(root).web.trustProxy).toBe(true);

		const broken = clone();
		(broken.web as { trustProxy: unknown }).trustProxy = "yes";
		writeSettings(broken);
		expect(() => loadSettings(root)).toThrow(/settings\.web\.trustProxy/);
	});

	test("throws when the config file is unreadable", () => {
		expect(() => loadSettings(root)).toThrow(/cannot read config file/);
	});
});

describe("environment overrides", () => {
	test("MASSED_API_BASE overrides the base URL", () => {
		writeSettings(SETTINGS);
		process.env.MASSED_API_BASE = "https://massed.example.test/api/v1";
		const settings = loadSettings(root);
		expect(settings.massed.baseUrl).toBe("https://massed.example.test/api/v1");
	});

	test("MASSED_API_BASE is trimmed", () => {
		writeSettings(SETTINGS);
		process.env.MASSED_API_BASE = "  https://massed.example.test/api/v1  ";
		const settings = loadSettings(root);
		expect(settings.massed.baseUrl).toBe("https://massed.example.test/api/v1");
	});

	test("CONTROL_SSH_KNOWN_HOSTS populates the known-hosts path", () => {
		writeSettings(SETTINGS);
		expect(loadSettings(root).ssh.knownHostsPath).toBeNull();
		process.env.CONTROL_SSH_KNOWN_HOSTS = "/etc/control/known_hosts";
		expect(loadSettings(root).ssh.knownHostsPath).toBe("/etc/control/known_hosts");
	});

	test("MASSED_API_TOKEN populates the token", () => {
		writeSettings(SETTINGS);
		expect(loadSettings(root).massed.token).toBeNull();
		process.env.MASSED_API_TOKEN = "user_uuid.api_key";
		expect(loadSettings(root).massed.token).toBe("user_uuid.api_key");
	});

	test("MASSED_SSH_KEY_FILE populates the ssh private key path", () => {
		writeSettings(SETTINGS);
		expect(loadSettings(root).ssh.privateKeyPath).toBeNull();
		process.env.MASSED_SSH_KEY_FILE = "/etc/control/id_ed25519";
		expect(loadSettings(root).ssh.privateKeyPath).toBe("/etc/control/id_ed25519");
	});

	test("MASSED_SSH_KEY_NAME overrides the registered key name", () => {
		writeSettings(SETTINGS);
		expect(loadSettings(root).massed.sshKeyName).toBeNull();
		process.env.MASSED_SSH_KEY_NAME = "  control-key  ";
		expect(loadSettings(root).massed.sshKeyName).toBe("control-key");
	});

	test("reads massed.sshKeyName from the config file", () => {
		const withKey = clone();
		(withKey.massed as { sshKeyName: string | null }).sshKeyName = "config-key";
		writeSettings(withKey);
		expect(loadSettings(root).massed.sshKeyName).toBe("config-key");
	});

	test("CONTROL_TRUST_PROXY overrides web.trustProxy", () => {
		writeSettings(SETTINGS);
		process.env.CONTROL_TRUST_PROXY = "true";
		expect(loadSettings(root).web.trustProxy).toBe(true);

		const trusted = clone();
		trusted.web.trustProxy = true;
		writeSettings(trusted);
		process.env.CONTROL_TRUST_PROXY = "false";
		expect(loadSettings(root).web.trustProxy).toBe(false);
	});

	test("rejects an invalid CONTROL_TRUST_PROXY", () => {
		writeSettings(SETTINGS);
		process.env.CONTROL_TRUST_PROXY = "maybe";
		expect(() => loadSettings(root)).toThrow(/CONTROL_TRUST_PROXY/);
	});
});
