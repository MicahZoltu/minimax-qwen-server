import { Database, SQLiteError } from "bun:sqlite";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { accountsDocumentText, validateAccountsDocument, type AccountsDocument } from "./accounts.ts";
import { legacyStorePath } from "./config.ts";
import { ConfigurationError, syncDirectory, type ConfigFileAccess } from "./config-files.ts";
import {
	decodeInstanceRecordDocument,
	instanceRecordDocumentText,
	type InstanceRecordDocument,
} from "./instance-record.ts";
import { parseJsonText } from "./json.ts";
import { runtimeConfigDocumentText, validateRuntimeConfigDocument, type RuntimeConfigDocument } from "./settings.ts";
import { isEngineApiKey } from "./tela-api-key.ts";
import type { RuntimeSettings, User } from "./types.ts";

// One-time migration off the legacy SQLite store (REQUIREMENTS.md R17): on the first boot of a deployment whose volume still holds /data/control.sqlite and none of the migrated configuration files, it reads the legacy users, runtime settings, engine API key, SSH-key ownership claim, and ready instance record into the new configuration files, then deletes the legacy database with its -wal and -shm siblings.
// CHECK BEFORE DELETING: this module exists only for deployments upgrading from the legacy store. Once every deployment has migrated, delete this whole file and the call to migrateLegacyConfiguration in index.ts.

export interface LegacyStoreRows {
	users: unknown[];
	kv: unknown[];
	latestInstance: unknown | null;
}

export type ReadLegacyStore = (path: string) => LegacyStoreRows;

export type RemoveLegacyStore = (path: string) => void;

const LEGACY_SETTINGS_KEY = "runtime.settings";
const LEGACY_CONTROL_KEY_LINE_KEY = "control.ssh-key-public-line";
const LEGACY_SESSION_ID_KEY = "control.session-id";
const LEGACY_TELA_API_KEY_PREFIX = "control.tela-api-key.";

// bun:sqlite reports an unreadable file or a missing legacy table only by throwing a SQLiteError, so this single leaf translates that failure into a ConfigurationError naming the store; any other exception is a programming error and propagates.
export function createLegacyStoreReader(): ReadLegacyStore {
	return (path) => {
		let database: Database | null = null;
		try {
			database = new Database(path);
			database.exec("PRAGMA busy_timeout = 5000;");
			const users = database.query("SELECT * FROM users ORDER BY id").all();
			const kv = database.query("SELECT key, value FROM kv").all();
			const latestInstance = database
				.query("SELECT * FROM instances ORDER BY updated_at DESC, created_at DESC, uuid DESC LIMIT 1")
				.get();
			return { users, kv, latestInstance };
		} catch (error) {
			if (error instanceof SQLiteError) {
				throw new ConfigurationError(`the legacy SQLite store at ${path} could not be read: ${error.message}`);
			}
			throw error;
		} finally {
			if (database !== null) database.close();
		}
	};
}

// The legacy database's write-ahead log and shared-memory siblings are named after the database itself; the directory is flushed before and after the unlinks, so a power loss cannot make this deletion durable ahead of the new files written beside it — each of which was flushed with its own directory by the atomic writer that wrote it.
export function removeLegacyStore(path: string): void {
	const directory = dirname(path);
	syncDirectory(directory);
	rmSync(path, { force: true });
	rmSync(`${path}-wal`, { force: true });
	rmSync(`${path}-shm`, { force: true });
	syncDirectory(directory);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new ConfigurationError(`${where} must be an object`);
	return value;
}

function requireString(record: Record<string, unknown>, field: string, where: string): string {
	const value = record[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new ConfigurationError(`${where}.${field} must be a non-empty string`);
	}
	return value;
}

function requireText(record: Record<string, unknown>, field: string, where: string): string {
	const value = record[field];
	if (typeof value !== "string") throw new ConfigurationError(`${where}.${field} must be a string`);
	return value;
}

function requireNullableString(record: Record<string, unknown>, field: string, where: string): string | null {
	const value = record[field];
	if (value === null) return null;
	if (typeof value !== "string") throw new ConfigurationError(`${where}.${field} must be a string or null`);
	return value;
}

function requirePositiveInteger(record: Record<string, unknown>, field: string, where: string): number {
	const value = record[field];
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new ConfigurationError(`${where}.${field} must be a positive whole number`);
	}
	return value;
}

function requireNullableInteger(record: Record<string, unknown>, field: string, where: string): number | null {
	const value = record[field];
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new ConfigurationError(`${where}.${field} must be a whole number or null`);
	}
	return value;
}

function requireBooleanFlag(record: Record<string, unknown>, field: string, where: string): boolean {
	const value = record[field];
	if (value === 0) return false;
	if (value === 1) return true;
	throw new ConfigurationError(`${where}.${field} must be 0 or 1`);
}

function decodeKv(rows: unknown[]): Map<string, string> {
	const kv = new Map<string, string>();
	for (const [index, value] of rows.entries()) {
		const where = `legacy kv[${index}]`;
		const record = requireRecord(value, where);
		const key = requireString(record, "key", where);
		if (kv.has(key)) throw new ConfigurationError(`legacy kv repeats the key ${JSON.stringify(key)}`);
		kv.set(key, requireText(record, "value", where));
	}
	return kv;
}

function decodeLegacyUser(value: unknown, index: number): User {
	const where = `legacy users[${index}]`;
	const record = requireRecord(value, where);
	return {
		id: requirePositiveInteger(record, "id", where),
		username: requireString(record, "username", where),
		passwordHash: requireString(record, "password_hash", where),
		telaSecretHash: requireNullableString(record, "tela_secret_hash", where),
		telaSecretCreatedAt: requireNullableString(record, "tela_secret_created_at", where),
		isAdmin: requireBooleanFlag(record, "is_admin", where),
		disabled: requireBooleanFlag(record, "disabled", where),
		mustChangePassword: requireBooleanFlag(record, "must_change_password", where),
		createdAt: requireString(record, "created_at", where),
		updatedAt: requireString(record, "updated_at", where),
	};
}

// The accounts validator rejects a repeated id or username and a next id that would hand one out twice before anything is written.
function decodeLegacyAccounts(rows: unknown[]): AccountsDocument {
	const users = rows.map((row, index) => decodeLegacyUser(row, index));
	let highestId = 0;
	for (const user of users) highestId = Math.max(highestId, user.id);
	return validateAccountsDocument({ nextId: highestId + 1, users });
}

function decodeLegacyRuntimeDocument(
	settingsText: string | null,
	controlKeyPublicLine: string | null,
	defaults: RuntimeSettings,
): RuntimeConfigDocument {
	if (settingsText === null) {
		return validateRuntimeConfigDocument({ controlKeyPublicLine }, defaults);
	}
	const parsed = parseJsonText(settingsText);
	if (parsed.kind === "not-json") {
		// The parser's own message quotes the text it failed on, and the legacy settings row is configuration, so the fault is named without echoing it.
		throw new ConfigurationError("the legacy runtime settings are not valid JSON");
	}
	const record = requireRecord(parsed.value, "legacy runtime settings");
	return validateRuntimeConfigDocument({ ...record, controlKeyPublicLine }, defaults);
}

// The engine API key the deployment runs on is the row for the session id the legacy store holds: a row under another session id is a leftover of an earlier session, never the key a live instance was started with.
// A stored value the new build's reader would refuse is not written through: the migration fails with the reason and leaves the legacy store intact for the operator.
function decodeLegacyEngineApiKey(kv: Map<string, string>): string | null {
	const sessionId = kv.get(LEGACY_SESSION_ID_KEY);
	if (sessionId === undefined || sessionId.trim().length === 0) return null;
	const stored = kv.get(`${LEGACY_TELA_API_KEY_PREFIX}${sessionId}`);
	if (stored === undefined) return null;
	const key = stored.trim();
	if (key.length === 0) return null;
	if (!isEngineApiKey(key)) {
		throw new ConfigurationError("the engine API key in the legacy store is not 64 hexadecimal characters");
	}
	return key;
}

// The instance record the legacy store carries is the instance record file's own shape, decoded by that file's own validator, so a migration cannot write a record the next boot refuses; only a ready instance is carried across, because every other legacy status is not an adoption candidate.
function decodeLegacyInstance(value: unknown): InstanceRecordDocument | null {
	if (value === null) return null;
	const where = "legacy instances row";
	const record = requireRecord(value, where);
	const status = requireString(record, "status", where);
	if (status !== "ready") return null;
	return decodeInstanceRecordDocument({
		uuid: record.uuid,
		name: record.name,
		productName: record.product_name,
		status: "ready",
		launchedAt: requireNullableString(record, "launched_at", where),
		priceCentsPerHour: requireNullableInteger(record, "price_cents_per_hour", where),
	});
}

export type LegacyMigrationOutcome = "absent" | "already-migrated" | "migrated";

export interface LegacyMigrationDeps {
	dataDirectory: string;
	runtimeConfigPath: string;
	usersConfigPath: string;
	telaApiKeyPath: string;
	instancePath: string;
	defaults: RuntimeSettings;
	files: ConfigFileAccess;
	exists: (path: string) => boolean;
	readLegacyStore: ReadLegacyStore;
	removeLegacyStore: RemoveLegacyStore;
}

// A deployment that already holds the runtime settings and accounts documents is left alone, so a leftover legacy file is never re-run over newer configuration; every new file is written before the legacy store is removed, so a migration that fails part-way leaves the legacy database for the next boot.
export function migrateLegacyConfiguration(deps: LegacyMigrationDeps): LegacyMigrationOutcome {
	const legacyStoreFile = legacyStorePath(deps.dataDirectory);
	if (!deps.exists(legacyStoreFile)) return "absent";
	if (deps.exists(deps.runtimeConfigPath) && deps.exists(deps.usersConfigPath)) return "already-migrated";
	const rows = deps.readLegacyStore(legacyStoreFile);
	const kv = decodeKv(rows.kv);
	const accounts = decodeLegacyAccounts(rows.users);
	const runtime = decodeLegacyRuntimeDocument(
		kv.get(LEGACY_SETTINGS_KEY) ?? null,
		kv.get(LEGACY_CONTROL_KEY_LINE_KEY) ?? null,
		deps.defaults,
	);
	const engineApiKey = decodeLegacyEngineApiKey(kv);
	const instance = decodeLegacyInstance(rows.latestInstance);
	if (instance !== null) deps.files.writeTextAtomic(deps.instancePath, instanceRecordDocumentText(instance));
	if (engineApiKey !== null) deps.files.writeTextAtomic(deps.telaApiKeyPath, `${engineApiKey}\n`);
	deps.files.writeTextAtomic(deps.usersConfigPath, accountsDocumentText(accounts));
	deps.files.writeTextAtomic(deps.runtimeConfigPath, runtimeConfigDocumentText(runtime));
	deps.removeLegacyStore(legacyStoreFile);
	return "migrated";
}
