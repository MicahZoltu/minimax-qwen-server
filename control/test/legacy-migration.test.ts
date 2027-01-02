import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAccountsStore } from "../src/accounts.ts";
import type { ConfigFileAccess } from "../src/config-files.ts";
import { createInstanceRecordStore } from "../src/instance-record.ts";
import {
	migrateLegacyConfiguration,
	type LegacyMigrationDeps,
	type LegacyMigrationOutcome,
	type LegacyStoreRows,
} from "../src/legacy-migration.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { createRuntimeSettingsStore, defaultRuntimeSettings } from "../src/settings.ts";
import { makeConfigFiles, makePaths, requireRecord, type MemoryConfigFiles } from "./fakes.ts";

const PATHS = makePaths("/control-test");
const LEGACY_STORE_PATH = join(PATHS.data, "control.sqlite");
const ENGINE_KEY = "a".repeat(64);
const OTHER_ENGINE_KEY = "b".repeat(64);
const CONTROL_KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIcontrolPlaneLegacyKey tela control";

interface Harness {
	files: MemoryConfigFiles;
	present: Set<string>;
	removed: string[];
	readerCalls: number;
	deps(rows: LegacyStoreRows, overrides?: Partial<LegacyMigrationDeps>): LegacyMigrationDeps;
}

function makeHarness(options: { present?: string[]; files?: MemoryConfigFiles } = {}): Harness {
	const files = options.files ?? makeConfigFiles();
	const present = new Set(options.present ?? [LEGACY_STORE_PATH]);
	const harness: Harness = {
		files,
		present,
		removed: [],
		readerCalls: 0,
		deps(rows, overrides = {}) {
			return {
				dataDirectory: PATHS.data,
				runtimeConfigPath: PATHS.runtimeConfigPath,
				usersConfigPath: PATHS.usersConfigPath,
				telaApiKeyPath: PATHS.telaApiKeyPath,
				instancePath: PATHS.instancePath,
				defaults: defaultRuntimeSettings(),
				files,
				exists: (path) => present.has(path) || files.files.has(path),
				readLegacyStore: () => {
					harness.readerCalls += 1;
					return rows;
				},
				removeLegacyStore: (path) => {
					harness.removed.push(path);
				},
				...overrides,
			};
		},
	};
	return harness;
}

function legacyRows(overrides: Partial<LegacyStoreRows> = {}): LegacyStoreRows {
	return { users: [], kv: [], latestInstance: null, ...overrides };
}

function kvRows(entries: Record<string, string>): Array<{ key: string; value: string }> {
	return Object.entries(entries).map(([key, value]) => ({ key, value }));
}

function legacyUserRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 1,
		username: "admin",
		password_hash: "$scrypt$legacy-password-hash",
		is_admin: 1,
		disabled: 0,
		must_change_password: 1,
		tela_secret_hash: "tela-hash-admin",
		tela_secret_created_at: "2026-01-01T00:00:00.000Z",
		created_at: "2025-12-01T00:00:00.000Z",
		updated_at: "2025-12-02T00:00:00.000Z",
		...overrides,
	};
}

function legacyInstanceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		uuid: "uuid-legacy",
		name: "tela-control-legacy",
		product_name: "gpu_1x_pro_6000_blackwell",
		region: "any",
		image_id: 184,
		ip: "203.0.113.10",
		ssh_user: "Ubuntu",
		status: "ready",
		os_booted: 1,
		active: 1,
		degraded: 0,
		price_cents_per_hour: 362,
		launch_warning: null,
		launched_at: "2026-01-01T00:00:00.000Z",
		ready_at: "2026-01-01T00:05:00.000Z",
		idle_since: null,
		terminated_at: null,
		last_error: null,
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:05:00.000Z",
		...overrides,
	};
}

function parseWritten(files: MemoryConfigFiles, path: string): Record<string, unknown> {
	const text = files.files.get(path);
	if (text === undefined) throw new Error(`expected a file at ${path}`);
	return requireRecord(JSON.parse(text), path);
}

describe("legacy store migration", () => {
	test("carries accounts, settings, claim, engine key and a ready instance across, and the written files load through the stores", () => {
		const harness = makeHarness();
		const rows = legacyRows({
			users: [
				legacyUserRow(),
				legacyUserRow({
					id: 4,
					username: "member",
					password_hash: "$scrypt$member-hash",
					is_admin: 0,
					must_change_password: 0,
					tela_secret_hash: null,
					tela_secret_created_at: null,
				}),
			],
			kv: [
				...kvRows({
					"runtime.settings": JSON.stringify({
						web: { publicOrigin: "https://control.example" },
						massed: { extraSshKeyName: "ops key", sshKeyName: "dropped" },
						tela: { loraStrength: 0.8, steps: 25, sigmaKnots: null },
					}),
					"control.ssh-key-public-line": CONTROL_KEY_LINE,
					"control.session-id": "session-current",
					"control.tela-api-key.session-current": ENGINE_KEY,
					"control.tela-api-key.session-stale": OTHER_ENGINE_KEY,
				}),
			],
			latestInstance: legacyInstanceRow(),
		});

		const outcome: LegacyMigrationOutcome = migrateLegacyConfiguration(harness.deps(rows));

		expect(outcome).toBe("migrated");
		expect(harness.removed).toEqual([LEGACY_STORE_PATH]);
		expect(parseWritten(harness.files, PATHS.usersConfigPath)).toEqual({
			nextId: 5,
			users: [
				{
					id: 1,
					username: "admin",
					passwordHash: "$scrypt$legacy-password-hash",
					telaSecretHash: "tela-hash-admin",
					telaSecretCreatedAt: "2026-01-01T00:00:00.000Z",
					isAdmin: true,
					disabled: false,
					mustChangePassword: true,
					createdAt: "2025-12-01T00:00:00.000Z",
					updatedAt: "2025-12-02T00:00:00.000Z",
				},
				{
					id: 4,
					username: "member",
					passwordHash: "$scrypt$member-hash",
					telaSecretHash: null,
					telaSecretCreatedAt: null,
					isAdmin: false,
					disabled: false,
					mustChangePassword: false,
					createdAt: "2025-12-01T00:00:00.000Z",
					updatedAt: "2025-12-02T00:00:00.000Z",
				},
			],
		});
		expect(parseWritten(harness.files, PATHS.runtimeConfigPath)).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "ops key" },
			tela: {
				loraUrl: null,
				loraStrength: 0.8,
				sampler: "lcm",
				sigmaKnots: null,
				steps: 25,
				shift: null,
				cfg: null,
			},
			controlKeyPublicLine: CONTROL_KEY_LINE,
		});
		expect(harness.files.files.get(PATHS.telaApiKeyPath)).toBe(`${ENGINE_KEY}\n`);
		expect(parseWritten(harness.files, PATHS.instancePath)).toEqual({
			uuid: "uuid-legacy",
			name: "tela-control-legacy",
			productName: "gpu_1x_pro_6000_blackwell",
			status: "ready",
			launchedAt: "2026-01-01T00:00:00.000Z",
			priceCentsPerHour: 362,
		});

		const accounts = createAccountsStore({ path: PATHS.usersConfigPath, files: harness.files, now: () => 0 });
		expect(accounts.getUser(1)?.passwordHash).toBe("$scrypt$legacy-password-hash");
		expect(accounts.findUserByTelaSecretHash("tela-hash-admin")?.username).toBe("admin");
		const settings = createRuntimeSettingsStore({
			path: PATHS.runtimeConfigPath,
			files: harness.files,
			secrets: new MemorySecretsStore(),
			secretsDir: PATHS.secrets,
			defaults: defaultRuntimeSettings(),
		});
		expect(settings.runtime().web.publicOrigin).toBe("https://control.example");
		expect(settings.controlKeyPublicLine()).toBe(CONTROL_KEY_LINE);
		const record = createInstanceRecordStore({ path: PATHS.instancePath, files: harness.files, now: () => 0 });
		expect(record.current()?.uuid).toBe("uuid-legacy");
		expect(record.current()?.status).toBe("ready");
		expect(record.current()?.priceCentsPerHour).toBe(362);
	});

	test("writes the defaults when the legacy store holds no settings row and carries no instance or key", () => {
		const harness = makeHarness();

		const outcome = migrateLegacyConfiguration(harness.deps(legacyRows()));

		expect(outcome).toBe("migrated");
		expect(parseWritten(harness.files, PATHS.usersConfigPath)).toEqual({ nextId: 1, users: [] });
		expect(parseWritten(harness.files, PATHS.runtimeConfigPath)).toEqual({
			...defaultRuntimeSettings(),
			controlKeyPublicLine: null,
		});
		expect(harness.files.files.has(PATHS.telaApiKeyPath)).toBe(false);
		expect(harness.files.files.has(PATHS.instancePath)).toBe(false);
	});

	test("treats the legacy store's cleared ownership marker as no claim", () => {
		const harness = makeHarness();
		const rows = legacyRows({ kv: kvRows({ "control.ssh-key-public-line": "" }) });

		migrateLegacyConfiguration(harness.deps(rows));

		expect(parseWritten(harness.files, PATHS.runtimeConfigPath).controlKeyPublicLine).toBeNull();
	});

	test("carries only a ready legacy instance, never one already terminated or booting", () => {
		for (const status of ["terminated", "booting", "error", "tearing-down"]) {
			const harness = makeHarness();
			const rows = legacyRows({ latestInstance: legacyInstanceRow({ status }) });

			const outcome = migrateLegacyConfiguration(harness.deps(rows));

			expect(outcome).toBe("migrated");
			expect(harness.files.files.has(PATHS.instancePath)).toBe(false);
		}
	});

	test("carries the engine key held for the legacy store's stored session and ignores another session's key", () => {
		const harness = makeHarness();
		const rows = legacyRows({
			kv: kvRows({
				"control.session-id": "session-current",
				"control.tela-api-key.session-stale": OTHER_ENGINE_KEY,
			}),
		});

		migrateLegacyConfiguration(harness.deps(rows));

		expect(harness.files.files.has(PATHS.telaApiKeyPath)).toBe(false);
	});

	// Writing an unusable key would leave the next boot refusing the engine key file, so the migration stops with the reason and keeps the legacy store and every new file as they were.
	test("refuses a legacy engine API key that is not 64 hexadecimal characters, writing nothing and removing nothing", () => {
		const harness = makeHarness();
		const rows = legacyRows({
			kv: kvRows({
				"control.session-id": "session-current",
				"control.tela-api-key.session-current": "not-a-valid-key",
			}),
		});

		expect(() => migrateLegacyConfiguration(harness.deps(rows))).toThrow(/64 hexadecimal characters/);
		expect(harness.files.writes).toBe(0);
		expect(harness.removed).toEqual([]);
	});

	test("stops on malformed legacy settings without writing any file", () => {
		const harness = makeHarness();
		const rows = legacyRows({ kv: kvRows({ "runtime.settings": "{not json" }) });

		expect(() => migrateLegacyConfiguration(harness.deps(rows))).toThrow(/legacy runtime settings/);
		expect(harness.files.writes).toBe(0);
		expect(harness.removed).toEqual([]);
	});

	// The migrated record is the instance record file's own document, so a legacy uuid the next boot would refuse stops the migration with that reason instead of writing a file nothing can load.
	test("refuses a legacy instance whose uuid no host-key pin could name", () => {
		const harness = makeHarness();
		const rows = legacyRows({ latestInstance: legacyInstanceRow({ uuid: "uuid legacy" }) });

		expect(() => migrateLegacyConfiguration(harness.deps(rows))).toThrow(/instance record\.uuid/);
		expect(harness.files.files.has(PATHS.instancePath)).toBe(false);
		expect(harness.removed).toEqual([]);
	});

	test("does nothing for a deployment with no legacy store or one that already holds the migrated configuration", () => {
		const fresh = makeHarness({ present: [] });
		expect(migrateLegacyConfiguration(fresh.deps(legacyRows()))).toBe("absent");
		expect(fresh.readerCalls).toBe(0);
		expect(fresh.files.writes).toBe(0);
		expect(fresh.removed).toEqual([]);

		const migrated = makeHarness({
			present: [LEGACY_STORE_PATH, PATHS.runtimeConfigPath, PATHS.usersConfigPath],
		});
		expect(migrateLegacyConfiguration(migrated.deps(legacyRows()))).toBe("already-migrated");
		expect(migrated.readerCalls).toBe(0);
		expect(migrated.files.writes).toBe(0);
		expect(migrated.removed).toEqual([]);
	});

	test("leaves the legacy store in place when a write fails part-way, and the next boot retries from it", () => {
		const files = makeConfigFiles();
		const harness = makeHarness({ files });
		const rows = legacyRows({
			users: [legacyUserRow()],
			kv: kvRows({
				"control.session-id": "session-current",
				"control.tela-api-key.session-current": ENGINE_KEY,
			}),
			latestInstance: legacyInstanceRow(),
		});
		const failingWrite: ConfigFileAccess["writeTextAtomic"] = (path, contents) => {
			if (path === PATHS.usersConfigPath) throw new Error("disk full");
			files.writeTextAtomic(path, contents);
		};

		expect(() => migrateLegacyConfiguration(harness.deps(rows, { files: { ...files, writeTextAtomic: failingWrite } }))).toThrow(
			/disk full/,
		);
		expect(harness.removed).toEqual([]);
		expect(files.files.has(PATHS.runtimeConfigPath)).toBe(false);

		const outcome = migrateLegacyConfiguration(harness.deps(rows));

		expect(outcome).toBe("migrated");
		expect(harness.removed).toEqual([LEGACY_STORE_PATH]);
		expect(parseWritten(files, PATHS.usersConfigPath)).toEqual({
			nextId: 2,
			users: [
				{
					id: 1,
					username: "admin",
					passwordHash: "$scrypt$legacy-password-hash",
					telaSecretHash: "tela-hash-admin",
					telaSecretCreatedAt: "2026-01-01T00:00:00.000Z",
					isAdmin: true,
					disabled: false,
					mustChangePassword: true,
					createdAt: "2025-12-01T00:00:00.000Z",
					updatedAt: "2025-12-02T00:00:00.000Z",
				},
			],
		});
		expect(files.files.has(PATHS.runtimeConfigPath)).toBe(true);
	});
});
