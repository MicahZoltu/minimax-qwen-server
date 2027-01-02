import { Database } from "bun:sqlite";

function nowIso(): string {
	return new Date().toISOString();
}

function decodeMigrationVersion(value: unknown): number {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("expected a row object from table \"schema_migrations\"");
	}
	if (!("version" in value) || typeof value.version !== "number" || !Number.isInteger(value.version)) {
		throw new Error("invalid value for column \"version\" in table \"schema_migrations\"");
	}
	return value.version;
}

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  client_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  locked_until TEXT
);

CREATE TABLE IF NOT EXISTS instances (
  uuid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  product_name TEXT NOT NULL,
  region TEXT NOT NULL,
  image_id INTEGER NOT NULL,
  ip TEXT,
  ssh_user TEXT,
  status TEXT NOT NULL,
  os_booted INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  degraded INTEGER NOT NULL DEFAULT 0,
  price_cents_per_hour INTEGER,
  volume_ids TEXT NOT NULL DEFAULT '[]',
  launch_warning TEXT,
  launched_at TEXT,
  ready_at TEXT,
  idle_since TEXT,
  terminated_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

CREATE TABLE IF NOT EXISTS outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL,
  local_path TEXT,
  persistent_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL,
  detail TEXT,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity (ts);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  strategy TEXT NOT NULL,
  location TEXT NOT NULL,
  size_bytes INTEGER,
  checksum TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS volumes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  status_message TEXT,
  mount_path TEXT NOT NULL,
  instance_group TEXT,
  instance_group_name TEXT,
  can_manage INTEGER NOT NULL DEFAULT 0,
  attached_to TEXT NOT NULL DEFAULT '[]',
  hidden_attached_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const MIGRATION_V2 = `
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
`;

const MIGRATION_V3 = `
CREATE TABLE instances_new (
  uuid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  product_name TEXT NOT NULL,
  region TEXT NOT NULL,
  image_id INTEGER NOT NULL,
  ip TEXT,
  ssh_user TEXT,
  status TEXT NOT NULL CHECK (status IN ('launching', 'booting', 'ready', 'tearing-down', 'terminated', 'error')),
  os_booted INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  degraded INTEGER NOT NULL DEFAULT 0,
  price_cents_per_hour INTEGER,
  volume_ids TEXT NOT NULL DEFAULT '[]',
  launch_warning TEXT,
  launched_at TEXT,
  ready_at TEXT,
  idle_since TEXT,
  terminated_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO instances_new SELECT * FROM instances;
DROP TABLE instances;
ALTER TABLE instances_new RENAME TO instances;

CREATE TABLE jobs_new (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('h3', 'qwen', 'comfy')),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT
);
INSERT INTO jobs_new SELECT * FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

CREATE TABLE outputs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('h3', 'qwen', 'comfy')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  persistent_path TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO outputs_new SELECT * FROM outputs;
DROP TABLE outputs;
ALTER TABLE outputs_new RENAME TO outputs;
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);

CREATE TABLE activity_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('login', 'ui', 'submit', 'job-start', 'job-end', 'output-view', 'queue-reorder', 'instance-op')),
  detail TEXT,
  ts TEXT NOT NULL
);
INSERT INTO activity_new SELECT * FROM activity;
DROP TABLE activity;
ALTER TABLE activity_new RENAME TO activity;
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity (ts);

CREATE TABLE artifacts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('models', 'image', 'cases')),
  strategy TEXT NOT NULL CHECK (strategy IN ('massed-persistent', 'control-server', 'registry', 'hf-download')),
  location TEXT NOT NULL,
  size_bytes INTEGER,
  checksum TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO artifacts_new SELECT * FROM artifacts;
DROP TABLE artifacts;
ALTER TABLE artifacts_new RENAME TO artifacts;

CREATE TABLE volumes_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('creating', 'active', 'deleting', 'error')),
  status_message TEXT,
  mount_path TEXT NOT NULL,
  instance_group TEXT,
  instance_group_name TEXT,
  can_manage INTEGER NOT NULL DEFAULT 0,
  attached_to TEXT NOT NULL DEFAULT '[]',
  hidden_attached_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO volumes_new SELECT * FROM volumes;
DROP TABLE volumes;
ALTER TABLE volumes_new RENAME TO volumes;
`;

// Migration 4 narrows the live artifacts table to the supported kinds and parks the retired cases rows in artifacts_legacy, which migration 9 drops.
const MIGRATION_V4 = `
CREATE TABLE IF NOT EXISTS artifacts_legacy (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  strategy TEXT NOT NULL,
  location TEXT NOT NULL,
  size_bytes INTEGER,
  checksum TEXT,
  updated_at TEXT NOT NULL
);
INSERT OR REPLACE INTO artifacts_legacy (id, kind, strategy, location, size_bytes, checksum, updated_at)
  SELECT id, kind, strategy, location, size_bytes, checksum, updated_at
  FROM artifacts WHERE kind NOT IN ('models', 'image');
CREATE TABLE artifacts_v4 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('models', 'image')),
  strategy TEXT NOT NULL CHECK (strategy IN ('massed-persistent', 'control-server', 'registry', 'hf-download')),
  location TEXT NOT NULL,
  size_bytes INTEGER,
  checksum TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO artifacts_v4 SELECT * FROM artifacts WHERE kind IN ('models', 'image');
DROP TABLE artifacts;
ALTER TABLE artifacts_v4 RENAME TO artifacts;
`;

// The old recorder always inserted, so a legacy database can hold several rows for one (job_id, filename) pair. The unique index cannot be created without resolving them, so older duplicates are detached from the job rather than deleted: every row and its path stay visible, and the newest row remains the job's output. A job that pointed at a detached duplicate is first repointed to the retained newest row (or cleared when none remains attached) so jobs.output_id never dangles.
const MIGRATION_V5 = `
UPDATE outputs
SET job_id = NULL
WHERE job_id IS NOT NULL
  AND id NOT IN (
    SELECT MAX(id) FROM outputs WHERE job_id IS NOT NULL GROUP BY job_id, filename
  );
UPDATE jobs
SET output_id = (
  SELECT MAX(o.id)
  FROM outputs o
  WHERE o.job_id = jobs.id
    AND o.filename = (SELECT d.filename FROM outputs d WHERE d.id = jobs.output_id)
)
WHERE output_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM outputs o WHERE o.id = jobs.output_id AND o.job_id = jobs.id
  );
UPDATE jobs
SET output_id = NULL
WHERE output_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM outputs o WHERE o.id = jobs.output_id AND o.job_id = jobs.id
  );
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;
`;

// Narrowing the model CHECK in place would leave an already-migrated database with unreachable legacy rows, so this migration maps every model value to "comfy" and preserves the original in legacy_model before rebuilding both tables; the column is historical metadata, not a job model.
const MIGRATION_V6 = `
ALTER TABLE jobs ADD COLUMN legacy_model TEXT;
UPDATE jobs SET legacy_model = model WHERE model <> 'comfy';
UPDATE jobs SET model = 'comfy' WHERE model <> 'comfy';

CREATE TABLE jobs_v6 (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('comfy')),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  legacy_model TEXT
);
INSERT INTO jobs_v6 (id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, legacy_model)
  SELECT id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, legacy_model FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_v6 RENAME TO jobs;
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

ALTER TABLE outputs ADD COLUMN legacy_model TEXT;
UPDATE outputs SET legacy_model = model WHERE model <> 'comfy';
UPDATE outputs SET model = 'comfy' WHERE model <> 'comfy';

CREATE TABLE outputs_v6 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('comfy')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  persistent_path TEXT,
  created_at TEXT NOT NULL,
  legacy_model TEXT
);
INSERT INTO outputs_v6 (id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, persistent_path, created_at, legacy_model)
  SELECT id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, persistent_path, created_at, legacy_model FROM outputs;
DROP TABLE outputs;
ALTER TABLE outputs_v6 RENAME TO outputs;
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;
`;

const MIGRATION_V7 = `
CREATE TABLE jobs_v7 (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('tela')),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  legacy_model TEXT
);
INSERT INTO jobs_v7 (id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, legacy_model)
  SELECT id, owner_user_id, 'tela', kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, COALESCE(legacy_model, model) FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_v7 RENAME TO jobs;
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

CREATE TABLE outputs_v7 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('tela')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  created_at TEXT NOT NULL,
  legacy_model TEXT
);
INSERT INTO outputs_v7 (id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at, legacy_model)
  SELECT id, job_id, owner_user_id, 'tela', filename, mime, size_bytes, state, local_path, created_at, COALESCE(legacy_model, model) FROM outputs;
DROP TABLE outputs;
ALTER TABLE outputs_v7 RENAME TO outputs;
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;
`;

const MIGRATION_V8 = `
ALTER TABLE users ADD COLUMN tela_secret_hash TEXT;
ALTER TABLE users ADD COLUMN tela_secret_created_at TEXT;
CREATE INDEX IF NOT EXISTS idx_users_tela_secret_hash ON users (tela_secret_hash);
`;

const MIGRATION_V9 = `
DROP TABLE IF EXISTS artifacts;
DROP TABLE IF EXISTS artifacts_legacy;
DROP TABLE IF EXISTS volumes;
ALTER TABLE instances DROP COLUMN volume_ids;
`;

// A video deleted from the façade is gone for the client that deleted it, so the deletion is recorded on the job row while the job keeps the outcome it already reached.
const MIGRATION_V10 = `
ALTER TABLE jobs ADD COLUMN deleted_at TEXT;
`;

// Accounts left the SQLite store, so the legacy tables carry their owner ids as plain values: a job, output, or activity row keeps the id of the account that owns it without the account having to exist in this database.
const MIGRATION_V11 = `
CREATE TABLE jobs_v11 (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL,
  model TEXT NOT NULL CHECK (model IN ('tela')),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  legacy_model TEXT,
  deleted_at TEXT
);
INSERT INTO jobs_v11 (id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, legacy_model, deleted_at)
  SELECT id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at, legacy_model, deleted_at FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_v11 RENAME TO jobs;
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

CREATE TABLE outputs_v11 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL,
  model TEXT NOT NULL CHECK (model IN ('tela')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  created_at TEXT NOT NULL,
  legacy_model TEXT
);
INSERT INTO outputs_v11 (id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at, legacy_model)
  SELECT id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at, legacy_model FROM outputs;
DROP TABLE outputs;
ALTER TABLE outputs_v11 RENAME TO outputs;
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;

CREATE TABLE activity_v11 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('login', 'ui', 'submit', 'job-start', 'job-end', 'output-view', 'queue-reorder', 'instance-op')),
  detail TEXT,
  ts TEXT NOT NULL
);
INSERT INTO activity_v11 (id, user_id, kind, detail, ts)
  SELECT id, user_id, kind, detail, ts FROM activity;
DROP TABLE activity;
ALTER TABLE activity_v11 RENAME TO activity;
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity (ts);
`;

// Jobs live in the control plane's memory now, so an output's job id names a job this database no longer holds: the column keeps the id and loses the reference to the jobs table, so recording an output cannot fail as a dangling reference.
const MIGRATION_V12 = `
CREATE TABLE outputs_v12 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT,
  owner_user_id INTEGER NOT NULL,
  model TEXT NOT NULL CHECK (model IN ('tela')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  created_at TEXT NOT NULL,
  legacy_model TEXT
);
INSERT INTO outputs_v12 (id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at, legacy_model)
  SELECT id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at, legacy_model FROM outputs;
DROP TABLE outputs;
ALTER TABLE outputs_v12 RENAME TO outputs;
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;
`;

interface Migration {
	version: number;
	sql: string;
}

const MIGRATIONS: readonly Migration[] = [
	{ version: 1, sql: MIGRATION_V1 },
	{ version: 2, sql: MIGRATION_V2 },
	{ version: 3, sql: MIGRATION_V3 },
	{ version: 4, sql: MIGRATION_V4 },
	{ version: 5, sql: MIGRATION_V5 },
	{ version: 6, sql: MIGRATION_V6 },
	{ version: 7, sql: MIGRATION_V7 },
	{ version: 8, sql: MIGRATION_V8 },
	{ version: 9, sql: MIGRATION_V9 },
	{ version: 10, sql: MIGRATION_V10 },
	{ version: 11, sql: MIGRATION_V11 },
	{ version: 12, sql: MIGRATION_V12 },
];

export function migrate(db: Database): void {
	db.exec(
		"CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
	);
	const applied = new Set(
		db.query("SELECT version FROM schema_migrations").all().map(decodeMigrationVersion),
	);
	const pending = MIGRATIONS.filter((migration) => !applied.has(migration.version));
	if (pending.length === 0) return;
	// Table rebuilds must run with foreign keys disabled, which SQLite only honours outside a transaction; a final check rolls the whole batch back if a rebuild ever leaves a dangling reference.
	db.exec("PRAGMA foreign_keys = OFF;");
	try {
		const tx = db.transaction(() => {
			for (const migration of pending) {
				db.exec(migration.sql);
				db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
					migration.version,
					nowIso(),
				);
			}
			const violations = db.query("PRAGMA foreign_key_check").all();
			if (violations.length > 0) {
				throw new Error(`migrations left ${violations.length} foreign key violation(s)`);
			}
		});
		tx();
	} finally {
		db.exec("PRAGMA foreign_keys = ON;");
	}
}
