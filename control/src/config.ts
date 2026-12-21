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
	artifacts: string;
	secrets: string;
	inputs: string;
	outputs: string;
	host: string;
	dbPath: string;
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

export function artifactsBaseUrl(publicOrigin: string): string {
	return `${publicOrigin.replace(/\/+$/, "")}/artifacts`;
}

export function resolvePaths(root: string): Paths {
	const control = join(root, "control");
	const data = "/data";
	return {
		root,
		control,
		data,
		artifacts: join(data, "artifacts"),
		secrets: "/secrets",
		inputs: join(data, "inputs"),
		outputs: join(data, "outputs"),
		host: join(root, "host"),
		dbPath: join(data, "control.sqlite"),
	};
}

export function loadConfig(root: string): LoadedConfig {
	return { paths: resolvePaths(root), runtime: defaultRuntimeSettings() };
}
