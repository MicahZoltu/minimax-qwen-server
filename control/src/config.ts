import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseJsonText } from "./json.ts";
import {
	normalizeRuntimeSettingsDocument,
	reportRuntimeSettingsNormalization,
	type RuntimeSettingsNormalizationWarn,
} from "./runtime-normalization.ts";
import { defaultRuntimeSettings, validateRuntimeSettings } from "./settings.ts";
import type { DeploymentSettings, RuntimeSettings } from "./types.ts";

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
}

export interface LoadedConfig {
	paths: Paths;
	deployment: DeploymentSettings;
	runtime: RuntimeSettings;
}

export interface LoadConfigDependencies {
	warn: RuntimeSettingsNormalizationWarn;
}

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
		logs: process.env.CONTROL_LOGS_DIR ?? join(control, "logs"),
		secrets,
		models: join(control, "models"),
		outputs: process.env.CONTROL_OUTPUTS_DIR ?? join(control, "outputs"),
		host: join(root, "host"),
		tools: join(root, "tools"),
		dbPath: process.env.CONTROL_DB_PATH ?? join(data, "control.sqlite"),
		settingsPath: process.env.CONTROL_CONFIG ?? join(control, "config", "settings.json"),
	};
}

function stripJsonComments(text: string): string {
	let out = "";
	let inString = false;
	let inLine = false;
	let inBlock = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text.charAt(i);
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
		const ch = text.charAt(i);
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
			while (j < text.length && /\s/.test(text.charAt(j))) j += 1;
			const next = text[j];
			if (next === "}" || next === "]") continue;
		}
		out += ch;
	}
	return out;
}

function readJsonc(path: string): unknown {
	const text = readFileSync(path, "utf8");
	const parsed = parseJsonText(stripTrailingCommas(stripJsonComments(text)));
	if (parsed.kind === "not-json") {
		throw new Error(`invalid JSON in ${path}: ${parsed.description}`);
	}
	return parsed.value;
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

function parseBooleanEnv(value: string, where: string): boolean {
	const normalized = value.trim().toLowerCase();
	if (normalized === "true" || normalized === "1") return true;
	if (normalized === "false" || normalized === "0") return false;
	throw new Error(`${where} must be a boolean`);
}

function parsePortEnv(value: string, where: string): number {
	const port = Number(value.trim());
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`${where} must be an integer between 1 and 65535`);
	}
	return port;
}

function parseDeployment(raw: unknown): DeploymentSettings {
	const source = isRecord(raw) ? raw : {};
	const hostEnv = process.env.CONTROL_HOST?.trim();
	const portEnv = process.env.CONTROL_PORT?.trim();
	const trustProxyEnv = process.env.CONTROL_TRUST_PROXY;
	const host =
		hostEnv !== undefined && hostEnv.length > 0
			? hostEnv
			: source.host === undefined
				? "127.0.0.1"
				: requireString(source.host, "settings.deployment.host");
	const port =
		portEnv !== undefined && portEnv.length > 0
			? parsePortEnv(portEnv, "CONTROL_PORT")
			: source.port === undefined
				? 8080
				: parsePortEnv(String(source.port), "settings.deployment.port");
	const trustProxy =
		trustProxyEnv !== undefined && trustProxyEnv.trim().length > 0
			? parseBooleanEnv(trustProxyEnv, "CONTROL_TRUST_PROXY")
			: source.trustProxy === undefined
				? false
				: requireBoolean(source.trustProxy, "settings.deployment.trustProxy");
	return { host, port, trustProxy };
}

function requireBoolean(value: unknown, where: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${where} must be a boolean`);
	return value;
}

export function loadConfig(root: string, dependencies: LoadConfigDependencies): LoadedConfig {
	const paths = resolvePaths(root);
	const defaults = defaultRuntimeSettings(join(dirname(paths.dbPath), "artifacts"));
	let raw: Record<string, unknown> = {};
	if (existsSync(paths.settingsPath)) {
		raw = requireRecord(readJsonc(paths.settingsPath), "settings.json");
	}
	const deployment = parseDeployment(raw.deployment);
	const normalizedSeed = normalizeRuntimeSettingsDocument(raw.runtime ?? {});
	const runtime = validateRuntimeSettings(normalizedSeed.value, defaults);
	reportRuntimeSettingsNormalization("seed", normalizedSeed.changes, dependencies.warn);
	return { paths, deployment, runtime };
}
