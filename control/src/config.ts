import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ArtifactConfig,
	ArtifactKind,
	ArtifactSourceName,
	ArtifactsSettings,
	Settings,
} from "./types.ts";

export interface Paths {
	root: string;
	control: string;
	config: string;
	data: string;
	logs: string;
	secrets: string;
	models: string;
	outputs: string;
	host: string;
	tools: string;
	dbPath: string;
	settingsPath: string;
	tlsCert: string;
	tlsKey: string;
}

const ARTIFACT_KINDS: readonly ArtifactKind[] = ["models", "image", "cases"];

const ARTIFACT_SOURCES: readonly ArtifactSourceName[] = [
	"massed-persistent",
	"control-server",
	"registry",
	"hf-download",
];

export function resolveRoot(): string {
	const fromEnv = process.env.CONTROL_ROOT;
	if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv.trim();
	return join(import.meta.dir, "..", "..");
}

export function hostScriptPath(payloadDir: string, script: string): string {
	if (script.startsWith("/")) return script;
	return join(payloadDir, script);
}

export function artifactsBaseUrl(publicOrigin: string): string {
	return `${publicOrigin.replace(/\/+$/, "")}/artifacts`;
}

export function resolvePaths(root: string): Paths {
	const control = join(root, "control");
	const data = join(control, "data");
	const secrets = process.env.CONTROL_SECRETS_DIR ?? join(control, "secrets");
	return {
		root,
		control,
		config: join(control, "config"),
		data,
		logs: join(control, "logs"),
		secrets,
		models: join(control, "models"),
		outputs: join(control, "outputs"),
		host: join(root, "host"),
		tools: join(root, "tools"),
		dbPath: process.env.CONTROL_DB_PATH ?? join(data, "control.sqlite"),
		settingsPath: process.env.CONTROL_CONFIG ?? join(control, "config", "settings.json"),
		tlsCert: process.env.CONTROL_TLS_CERT ?? join(secrets, "tls.crt"),
		tlsKey: process.env.CONTROL_TLS_KEY ?? join(secrets, "tls.key"),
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

function requireBoolean(value: unknown, where: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${where} must be a boolean`);
	return value;
}

function parseBooleanEnv(value: string, where: string): boolean {
	const normalized = value.trim().toLowerCase();
	if (normalized === "true" || normalized === "1") return true;
	if (normalized === "false" || normalized === "0") return false;
	throw new Error(`${where} must be a boolean`);
}

function requireEnum<T extends string>(
	value: unknown,
	allowed: readonly T[],
	where: string,
): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`${where} must be one of: ${allowed.join(", ")}`);
	}
	return value as T;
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

function stripJsonComments(text: string): string {
	let out = "";
	let inString = false;
	let inLine = false;
	let inBlock = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i] as string;
		const next = text[i + 1];
		if (inLine) {
			if (ch === "\n") {
				inLine = false;
				out += ch;
			}
			continue;
		}
		if (inBlock) {
			if (ch === "*" && next === "/") {
				inBlock = false;
				i += 1;
			}
			continue;
		}
		if (inString) {
			out += ch;
			if (ch === "\\") {
				const escaped = text[i + 1];
				if (escaped !== undefined) {
					out += escaped;
					i += 1;
				}
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			inLine = true;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlock = true;
			i += 1;
			continue;
		}
		out += ch;
	}
	return out;
}

function stripTrailingCommas(text: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i] as string;
		if (inString) {
			out += ch;
			if (ch === "\\") {
				const escaped = text[i + 1];
				if (escaped !== undefined) {
					out += escaped;
					i += 1;
				}
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === ",") {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j] as string)) j += 1;
			const next = text[j];
			if (next === "}" || next === "]") continue;
		}
		out += ch;
	}
	return out;
}

function readJsonc(path: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw new Error(`cannot read config file: ${path}`);
	}
	try {
		return JSON.parse(stripTrailingCommas(stripJsonComments(text))) as unknown;
	} catch (err) {
		throw new Error(
			`invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

function parseArtifacts(raw: unknown): ArtifactsSettings {
	const rec = requireRecord(raw, "settings.artifacts");
	const artifacts = {} as ArtifactsSettings;
	for (const kind of ARTIFACT_KINDS) {
		const entry = requireRecord(rec[kind], `settings.artifacts.${kind}`);
		const config: ArtifactConfig = {
			source: requireEnum(
				entry.source,
				ARTIFACT_SOURCES,
				`settings.artifacts.${kind}.source`,
			),
		};
		artifacts[kind] = config;
	}
	return artifacts;
}

function parseReminderMinutes(raw: unknown, idleMinutes: number): number[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error("settings.watchdog.reminderMinutes must be a non-empty array");
	}
	const reminders = raw.map((entry, index) =>
		requirePositiveInt(entry, `settings.watchdog.reminderMinutes[${index}]`),
	);
	for (let i = 0; i < reminders.length; i += 1) {
		const value = reminders[i] as number;
		if (value >= idleMinutes) {
			throw new Error(
				`settings.watchdog.reminderMinutes[${i}] must be less than settings.watchdog.idleMinutes`,
			);
		}
		if (i > 0 && value >= (reminders[i - 1] as number)) {
			throw new Error("settings.watchdog.reminderMinutes must be strictly descending");
		}
	}
	return reminders;
}

export function loadSettings(root: string): Settings {
	const paths = resolvePaths(root);
	const raw = requireRecord(readJsonc(paths.settingsPath), "settings.json");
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

	const apiBaseEnv = process.env.MASSED_API_BASE?.trim();
	const tokenEnv = process.env.MASSED_API_TOKEN;
	const sshKeyEnv = process.env.MASSED_SSH_KEY_FILE;
	const sshKeyNameEnv = process.env.MASSED_SSH_KEY_NAME?.trim();
	const knownHostsEnv = process.env.CONTROL_SSH_KNOWN_HOSTS?.trim();
	const trustProxyEnv = process.env.CONTROL_TRUST_PROXY;

	return {
		web: {
			host: requireString(web.host, "settings.web.host"),
			port: requirePort(web.port, "settings.web.port"),
			sessionHours: requirePositiveInt(web.sessionHours, "settings.web.sessionHours"),
			publicOrigin: requireString(web.publicOrigin, "settings.web.publicOrigin"),
			trustProxy:
				trustProxyEnv !== undefined && trustProxyEnv.trim().length > 0
					? parseBooleanEnv(trustProxyEnv, "CONTROL_TRUST_PROXY")
					: web.trustProxy === undefined
						? false
						: requireBoolean(web.trustProxy, "settings.web.trustProxy"),
			bootstrapInsecureTls:
				web.bootstrapInsecureTls === undefined
					? false
					: requireBoolean(web.bootstrapInsecureTls, "settings.web.bootstrapInsecureTls"),
		},
		massed: {
			baseUrl:
				apiBaseEnv !== undefined && apiBaseEnv.length > 0
					? apiBaseEnv
					: requireString(massed.baseUrl, "settings.massed.baseUrl"),
			token: tokenEnv !== undefined && tokenEnv.length > 0 ? tokenEnv : null,
			regionName: requireString(massed.regionName, "settings.massed.regionName"),
			productName: requireString(massed.productName, "settings.massed.productName"),
			imageId: optionalInt(massed.imageId, "settings.massed.imageId"),
			imageName: optionalString(massed.imageName, "settings.massed.imageName"),
			volumeName: requireString(massed.volumeName, "settings.massed.volumeName"),
			instanceNamePrefix: requireString(
				massed.instanceNamePrefix,
				"settings.massed.instanceNamePrefix",
			),
			sshKeyName:
				sshKeyNameEnv !== undefined && sshKeyNameEnv.length > 0
					? sshKeyNameEnv
					: optionalString(massed.sshKeyName, "settings.massed.sshKeyName"),
			inventoryPollSec: requirePositiveInt(
				massed.inventoryPollSec,
				"settings.massed.inventoryPollSec",
			),
			launchTimeoutSec: requirePositiveInt(
				massed.launchTimeoutSec,
				"settings.massed.launchTimeoutSec",
			),
		},
		provision: {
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
		},
		watchdog: {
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
		},
		storage: {
			localRoot: requireString(storage.localRoot, "settings.storage.localRoot"),
			persistentMount: requireString(
				storage.persistentMount,
				"settings.storage.persistentMount",
			),
			artifactsDir:
				storage.artifactsDir === undefined || storage.artifactsDir === null
					? join(root, "control", "artifacts")
					: requireString(storage.artifactsDir, "settings.storage.artifactsDir"),
			outputCopyTimeoutSec: requirePositiveInt(
				storage.outputCopyTimeoutSec,
				"settings.storage.outputCopyTimeoutSec",
			),
			syncTimeoutSec: requirePositiveInt(
				storage.syncTimeoutSec,
				"settings.storage.syncTimeoutSec",
			),
		},
		artifacts: parseArtifacts(raw.artifacts),
		queue: {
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
		},
		security: {
			maxLoginAttempts: requirePositiveInt(
				security.maxLoginAttempts,
				"settings.security.maxLoginAttempts",
			),
			lockoutMinutes: requirePositiveInt(
				security.lockoutMinutes,
				"settings.security.lockoutMinutes",
			),
		},
		ssh: {
			user: requireString(ssh.user, "settings.ssh.user"),
			port: requirePort(ssh.port, "settings.ssh.port"),
			privateKeyPath:
				sshKeyEnv !== undefined && sshKeyEnv.length > 0 ? sshKeyEnv : null,
			knownHostsPath:
				knownHostsEnv !== undefined && knownHostsEnv.length > 0 ? knownHostsEnv : null,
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
		},
		host: {
			payloadDir:
				host.payloadDir === undefined
					? "/opt/massed"
					: requireString(host.payloadDir, "settings.host.payloadDir"),
			bootstrapScript: requireString(host.bootstrapScript, "settings.host.bootstrapScript"),
			upScript: requireString(host.upScript, "settings.host.upScript"),
			teardownScript: requireString(host.teardownScript, "settings.host.teardownScript"),
			statusScript: requireString(host.statusScript, "settings.host.statusScript"),
		},
	};
}
