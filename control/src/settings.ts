import type { Store } from "./db.ts";
import { secretPath, type SecretsStore } from "./secrets.ts";
import type {
	ArtifactConfig,
	ArtifactSourceName,
	ArtifactsSettings,
	DeploymentSettings,
	HostSettings,
	MassedRuntimeSettings,
	ProvisionSettings,
	QueueSettings,
	RuntimeSettings,
	SecuritySettings,
	Settings,
	SshRuntimeSettings,
	StorageSettings,
	WatchdogSettings,
	WebRuntimeSettings,
} from "./types.ts";

export const SETTINGS_KV_KEY = "runtime.settings";

const ARTIFACT_SOURCES: readonly ArtifactSourceName[] = [
	"massed-persistent",
	"control-server",
	"registry",
	"hf-download",
];

export interface SettingsProvider {
	get(): Settings;
}

export interface RuntimeSettingsStore extends SettingsProvider {
	runtime(): RuntimeSettings;
	update(patch: unknown): RuntimeSettings;
}

export function defaultRuntimeSettings(artifactsDir: string): RuntimeSettings {
	return {
		web: { publicOrigin: "http://localhost:8080", sessionHours: 168 },
		massed: {
			baseUrl: "https://vm.massedcompute.com/api/v1",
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
			artifactsDir,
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${where} must be an object`);
	return value;
}

function requireString(value: unknown, where: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${where} must be a non-empty string`);
	}
	return value;
}

function requireNumber(value: unknown, where: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${where} must be a finite number`);
	}
	return value;
}

function requireInt(value: unknown, where: string): number {
	const n = requireNumber(value, where);
	if (!Number.isInteger(n)) throw new Error(`${where} must be an integer`);
	return n;
}

function requirePositiveInt(value: unknown, where: string): number {
	const n = requireInt(value, where);
	if (n <= 0) throw new Error(`${where} must be a positive integer`);
	return n;
}

function isEnumValue<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	if (typeof value !== "string") return false;
	return allowed.some((allowedValue) => allowedValue === value);
}

function requireEnum<T extends string>(
	value: unknown,
	allowed: readonly T[],
	where: string,
): T {
	if (!isEnumValue(value, allowed)) {
		throw new Error(`${where} must be one of: ${allowed.join(", ")}`);
	}
	return value;
}

function requirePort(value: unknown, where: string): number {
	const port = requireNumber(value, where);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`${where} must be an integer between 1 and 65535`);
	}
	return port;
}

function optionalString(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	return requireString(value, where);
}

function optionalInt(value: unknown, where: string): number | null {
	if (value === null || value === undefined) return null;
	return requireInt(value, where);
}

function parseArtifactConfig(raw: unknown, where: string): ArtifactConfig {
	const entry = requireRecord(raw, where);
	return { source: requireEnum(entry.source, ARTIFACT_SOURCES, `${where}.source`) };
}

function parseArtifacts(raw: unknown): ArtifactsSettings {
	const rec = requireRecord(raw, "settings.artifacts");
	return {
		models: parseArtifactConfig(rec.models, "settings.artifacts.models"),
		image: parseArtifactConfig(rec.image, "settings.artifacts.image"),
		cases: parseArtifactConfig(rec.cases, "settings.artifacts.cases"),
	};
}

function parseReminderMinutes(raw: unknown, idleMinutes: number): number[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error("settings.watchdog.reminderMinutes must be a non-empty array");
	}
	const reminders = raw.map((entry, index) =>
		requirePositiveInt(entry, `settings.watchdog.reminderMinutes[${index}]`),
	);
	for (const [index, value] of reminders.entries()) {
		if (value >= idleMinutes) {
			throw new Error(
				`settings.watchdog.reminderMinutes[${index}] must be less than settings.watchdog.idleMinutes`,
			);
		}
		const previous = reminders[index - 1];
		if (previous !== undefined && value >= previous) {
			throw new Error("settings.watchdog.reminderMinutes must be strictly descending");
		}
	}
	return reminders;
}

function deepMerge(base: unknown, patch: unknown): unknown {
	if (!isRecord(patch)) return patch;
	if (!isRecord(base)) return patch;
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		merged[key] = deepMerge(base[key], value);
	}
	return merged;
}

export function validateRuntimeSettings(input: unknown, defaults: RuntimeSettings): RuntimeSettings {
	const raw = requireRecord(deepMerge(defaults, input), "settings");
	const web = requireRecord(raw.web, "settings.web");
	const massed = requireRecord(raw.massed, "settings.massed");
	const provision = requireRecord(raw.provision, "settings.provision");
	const watchdog = requireRecord(raw.watchdog, "settings.watchdog");
	const storage = requireRecord(raw.storage, "settings.storage");
	const queue = requireRecord(raw.queue, "settings.queue");
	const security = requireRecord(raw.security, "settings.security");
	const ssh = requireRecord(raw.ssh, "settings.ssh");
	const tunnels = requireRecord(ssh.tunnels, "settings.ssh.tunnels");
	const host = requireRecord(raw.host, "settings.host");

	const concurrency = requirePositiveInt(queue.concurrency, "settings.queue.concurrency");
	if (concurrency !== 1) {
		throw new Error("settings.queue.concurrency must be 1 (global concurrency is fixed)");
	}
	const idleMinutes = requirePositiveInt(watchdog.idleMinutes, "settings.watchdog.idleMinutes");

	const webSettings: WebRuntimeSettings = {
		publicOrigin: requireString(web.publicOrigin, "settings.web.publicOrigin"),
		sessionHours: requirePositiveInt(web.sessionHours, "settings.web.sessionHours"),
	};
	const massedSettings: MassedRuntimeSettings = {
		baseUrl: requireString(massed.baseUrl, "settings.massed.baseUrl"),
		regionName: requireString(massed.regionName, "settings.massed.regionName"),
		productName: requireString(massed.productName, "settings.massed.productName"),
		imageId: optionalInt(massed.imageId, "settings.massed.imageId"),
		imageName: optionalString(massed.imageName, "settings.massed.imageName"),
		volumeName: requireString(massed.volumeName, "settings.massed.volumeName"),
		instanceNamePrefix: requireString(
			massed.instanceNamePrefix,
			"settings.massed.instanceNamePrefix",
		),
		sshKeyName: optionalString(massed.sshKeyName, "settings.massed.sshKeyName"),
		inventoryPollSec: requirePositiveInt(
			massed.inventoryPollSec,
			"settings.massed.inventoryPollSec",
		),
		launchTimeoutSec: requirePositiveInt(
			massed.launchTimeoutSec,
			"settings.massed.launchTimeoutSec",
		),
	};
	const provisionSettings: ProvisionSettings = {
		bootTimeoutSec: requirePositiveInt(
			provision.bootTimeoutSec,
			"settings.provision.bootTimeoutSec",
		),
		sshTimeoutSec: requirePositiveInt(
			provision.sshTimeoutSec,
			"settings.provision.sshTimeoutSec",
		),
		teardownTimeoutSec: requirePositiveInt(
			provision.teardownTimeoutSec,
			"settings.provision.teardownTimeoutSec",
		),
	};
	const watchdogSettings: WatchdogSettings = {
		idleMinutes,
		reminderMinutes: parseReminderMinutes(watchdog.reminderMinutes, idleMinutes),
		pollIntervalSec: requirePositiveInt(
			watchdog.pollIntervalSec,
			"settings.watchdog.pollIntervalSec",
		),
		activityDebounceSec: requirePositiveInt(
			watchdog.activityDebounceSec,
			"settings.watchdog.activityDebounceSec",
		),
	};
	const storageSettings: StorageSettings = {
		localRoot: requireString(storage.localRoot, "settings.storage.localRoot"),
		persistentMount: requireString(
			storage.persistentMount,
			"settings.storage.persistentMount",
		),
		artifactsDir: requireString(storage.artifactsDir, "settings.storage.artifactsDir"),
		outputCopyTimeoutSec: requirePositiveInt(
			storage.outputCopyTimeoutSec,
			"settings.storage.outputCopyTimeoutSec",
		),
		syncTimeoutSec: requirePositiveInt(
			storage.syncTimeoutSec,
			"settings.storage.syncTimeoutSec",
		),
	};
	const queueSettings: QueueSettings = {
		concurrency,
		maxDepth: requirePositiveInt(queue.maxDepth, "settings.queue.maxDepth"),
		defaultTimeoutSec: requirePositiveInt(
			queue.defaultTimeoutSec,
			"settings.queue.defaultTimeoutSec",
		),
		maxAttempts:
			queue.maxAttempts === undefined
				? 5
				: requirePositiveInt(queue.maxAttempts, "settings.queue.maxAttempts"),
	};
	const securitySettings: SecuritySettings = {
		maxLoginAttempts: requirePositiveInt(
			security.maxLoginAttempts,
			"settings.security.maxLoginAttempts",
		),
		lockoutMinutes: requirePositiveInt(
			security.lockoutMinutes,
			"settings.security.lockoutMinutes",
		),
	};
	const sshSettings: SshRuntimeSettings = {
		user: requireString(ssh.user, "settings.ssh.user"),
		port: requirePort(ssh.port, "settings.ssh.port"),
		knownHostsPath: optionalString(ssh.knownHostsPath, "settings.ssh.knownHostsPath"),
		connectTimeoutSec: requirePositiveInt(
			ssh.connectTimeoutSec,
			"settings.ssh.connectTimeoutSec",
		),
		keepaliveSec: requirePositiveInt(ssh.keepaliveSec, "settings.ssh.keepaliveSec"),
		tunnels: {
			comfyui: requirePort(tunnels.comfyui, "settings.ssh.tunnels.comfyui"),
			h3: requirePort(tunnels.h3, "settings.ssh.tunnels.h3"),
			qwen: requirePort(tunnels.qwen, "settings.ssh.tunnels.qwen"),
		},
	};
	const hostSettings: HostSettings = {
		payloadDir: requireString(host.payloadDir, "settings.host.payloadDir"),
		bootstrapScript: requireString(host.bootstrapScript, "settings.host.bootstrapScript"),
		upScript: requireString(host.upScript, "settings.host.upScript"),
		teardownScript: requireString(host.teardownScript, "settings.host.teardownScript"),
		statusScript: requireString(host.statusScript, "settings.host.statusScript"),
	};

	return {
		web: webSettings,
		massed: massedSettings,
		provision: provisionSettings,
		watchdog: watchdogSettings,
		storage: storageSettings,
		artifacts: parseArtifacts(raw.artifacts),
		queue: queueSettings,
		security: securitySettings,
		ssh: sshSettings,
		host: hostSettings,
	};
}

export function runtimeFromSettings(settings: Settings): RuntimeSettings {
	return {
		web: {
			publicOrigin: settings.web.publicOrigin,
			sessionHours: settings.web.sessionHours,
		},
		massed: {
			baseUrl: settings.massed.baseUrl,
			regionName: settings.massed.regionName,
			productName: settings.massed.productName,
			imageId: settings.massed.imageId,
			imageName: settings.massed.imageName,
			volumeName: settings.massed.volumeName,
			instanceNamePrefix: settings.massed.instanceNamePrefix,
			sshKeyName: settings.massed.sshKeyName,
			inventoryPollSec: settings.massed.inventoryPollSec,
			launchTimeoutSec: settings.massed.launchTimeoutSec,
		},
		provision: settings.provision,
		watchdog: settings.watchdog,
		storage: settings.storage,
		artifacts: settings.artifacts,
		queue: settings.queue,
		security: settings.security,
		ssh: {
			user: settings.ssh.user,
			port: settings.ssh.port,
			knownHostsPath: settings.ssh.knownHostsPath,
			connectTimeoutSec: settings.ssh.connectTimeoutSec,
			keepaliveSec: settings.ssh.keepaliveSec,
			tunnels: settings.ssh.tunnels,
		},
		host: settings.host,
	};
}

export function mergeSettings(
	deployment: DeploymentSettings,
	runtime: RuntimeSettings,
	secrets: SecretsStore,
	secretsDir: string,
): Settings {
	return {
		web: {
			...runtime.web,
			host: deployment.host,
			port: deployment.port,
			trustProxy: deployment.trustProxy,
		},
		massed: { ...runtime.massed, token: secrets.read("massedToken") },
		provision: runtime.provision,
		watchdog: runtime.watchdog,
		storage: runtime.storage,
		artifacts: runtime.artifacts,
		queue: runtime.queue,
		security: runtime.security,
		ssh: {
			...runtime.ssh,
			privateKeyPath: secrets.has("sshPrivateKey")
				? secretPath(secretsDir, "sshPrivateKey")
				: null,
		},
		host: runtime.host,
	};
}

interface ParsedJsonText {
	kind: "parsed";
	value: unknown;
}

interface UnparsedJsonText {
	kind: "not-json";
	description: string;
}

// JSON.parse is the runtime's only JSON reader and reports malformed input only by throwing, so this single boundary translates that failure into a typed result; any other exception is a programming error and propagates.
function parseJsonText(text: string): ParsedJsonText | UnparsedJsonText {
	try {
		return { kind: "parsed", value: JSON.parse(text) };
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof RangeError) {
			return { kind: "not-json", description: error.message };
		}
		throw error;
	}
}

export class DbSettingsStore implements RuntimeSettingsStore {
	private cache: RuntimeSettings;

	constructor(
		private readonly store: Store,
		private readonly deployment: DeploymentSettings,
		private readonly secrets: SecretsStore,
		private readonly secretsDir: string,
		seed: RuntimeSettings,
	) {
		const existing = store.getKv(SETTINGS_KV_KEY);
		if (existing === null) {
			this.cache = validateRuntimeSettings(seed, seed);
			store.setKv(SETTINGS_KV_KEY, JSON.stringify(this.cache));
			return;
		}
		const parsed = parseJsonText(existing);
		if (parsed.kind === "not-json") {
			throw new Error(`stored runtime settings are not valid JSON: ${parsed.description}`);
		}
		this.cache = validateRuntimeSettings(parsed.value, seed);
	}

	runtime(): RuntimeSettings {
		return this.cache;
	}

	get(): Settings {
		return mergeSettings(this.deployment, this.cache, this.secrets, this.secretsDir);
	}

	update(patch: unknown): RuntimeSettings {
		const next = validateRuntimeSettings(patch, this.cache);
		this.cache = next;
		this.store.setKv(SETTINGS_KV_KEY, JSON.stringify(next));
		return next;
	}
}

export function staticSettingsStore(settings: Settings): RuntimeSettingsStore {
	return {
		get: () => settings,
		runtime: () => runtimeFromSettings(settings),
		update: () => {
			throw new Error("settings store is read-only");
		},
	};
}
