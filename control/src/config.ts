import { join } from "node:path";
import { defaultRuntimeSettings } from "./settings.ts";
import type { RuntimeSettings } from "./types.ts";

export const LISTEN_HOST = "0.0.0.0";
export const LISTEN_PORT = 80;
export const TRUST_PROXY = true;

// The SQLite database an earlier build kept its configuration in, under the data volume: the boot guard that refuses to start on one that was never migrated lives here rather than beside the migration, because the guard outlives the migration's deletion.
export const LEGACY_STORE_FILE_NAME = "control.sqlite";

export interface Paths {
	root: string;
	control: string;
	data: string;
	secrets: string;
	host: string;
	runtimeConfigPath: string;
	usersConfigPath: string;
	telaApiKeyPath: string;
	instancePath: string;
}

export interface ResolvedConfig {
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
		host: join(root, "host"),
		runtimeConfigPath: join(data, "config", "runtime.json"),
		usersConfigPath: join(secrets, "users.json"),
		telaApiKeyPath: join(secrets, "tela_api_key"),
		instancePath: join(data, "instance.json"),
	};
}

// The deployment's fixed paths and the runtime settings defaults a migration falls back on: nothing is read from disk, so a file that cannot be read stops the boot where it is opened rather than here.
export function resolveConfig(root: string): ResolvedConfig {
	return { paths: resolvePaths(root), runtime: defaultRuntimeSettings() };
}

export interface LegacyStoreBootState {
	legacyStorePresent: boolean;
	runtimeConfigPresent: boolean;
	usersConfigPresent: boolean;
}

export function legacyStorePath(dataDirectory: string): string {
	return join(dataDirectory, LEGACY_STORE_FILE_NAME);
}

// A deployment that still holds the legacy SQLite store and none of the migrated configuration files must not start on freshly seeded defaults, because its accounts and settings would silently be left behind; the refusal names what was found and what the operator can do about it.
export function legacyStoreBootRefusal(state: LegacyStoreBootState): string | null {
	if (!state.legacyStorePresent) return null;
	if (state.runtimeConfigPresent || state.usersConfigPresent) return null;
	return "found the legacy SQLite store at /data/control.sqlite and no migrated configuration at /data/config/runtime.json or /secrets/users.json; refusing to start rather than becoming a fresh install with none of the legacy accounts and settings. Start the build that migrates the legacy store, or delete /data/control.sqlite to start a fresh deployment.";
}
