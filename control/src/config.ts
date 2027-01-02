import { join } from "node:path";
import { defaultRuntimeSettings } from "./settings.ts";
import type { RuntimeSettings } from "./types.ts";

export const LISTEN_HOST = "0.0.0.0";
export const LISTEN_PORT = 80;
export const TRUST_PROXY = true;

export interface Paths {
	root: string;
	control: string;
	data: string;
	secrets: string;
	inputs: string;
	outputs: string;
	host: string;
	dbPath: string;
	runtimeConfigPath: string;
	usersConfigPath: string;
	telaApiKeyPath: string;
	instancePath: string;
}

export interface LoadedConfig {
	paths: Paths;
	runtime: RuntimeSettings;
}

export function resolveRoot(): string {
	return join(import.meta.dir, "..", "..");
}

export function hostScriptPath(payloadDir: string, script: string): string {
	if (script.startsWith("/")) return script;
	return join(payloadDir, script);
}

function resolvePaths(root: string): Paths {
	const control = join(root, "control");
	const data = "/data";
	const secrets = "/secrets";
	return {
		root,
		control,
		data,
		secrets,
		inputs: join(data, "inputs"),
		outputs: join(data, "outputs"),
		host: join(root, "host"),
		dbPath: join(data, "control.sqlite"),
		runtimeConfigPath: join(data, "config", "runtime.json"),
		usersConfigPath: join(secrets, "users.json"),
		telaApiKeyPath: join(secrets, "tela_api_key"),
		instancePath: join(data, "instance.json"),
	};
}

export function loadConfig(root: string): LoadedConfig {
	return { paths: resolvePaths(root), runtime: defaultRuntimeSettings() };
}
