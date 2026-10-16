import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
	Activity,
	ActivityKind,
	ArtifactRecord,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobFilter,
	JobStatus,
	LoginAttempt,
	ModelId,
	NewJob,
	Output,
	OutputFilter,
	OutputState,
	Session,
	User,
	Volume,
	VolumeStatus,
} from "./types.ts";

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

interface Migration {
	version: number;
	sql: string;
}

const MIGRATIONS: readonly Migration[] = [
	{ version: 1, sql: MIGRATION_V1 },
	{ version: 2, sql: MIGRATION_V2 },
];

function migrate(db: Database): void {
	db.exec(
		"CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
	);
	const applied = new Set(
		(db.query("SELECT version FROM schema_migrations").all() as { version: number }[]).map(
			(row) => row.version,
		),
	);
	for (const migration of MIGRATIONS) {
		if (applied.has(migration.version)) continue;
		const tx = db.transaction(() => {
			db.exec(migration.sql);
			db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
				migration.version,
				nowIso(),
			);
		});
		tx();
	}
}

type BindValue = string | number | bigint | boolean | null | Uint8Array;

interface UserRow {
	id: number;
	username: string;
	password_hash: string;
	is_admin: number;
	disabled: number;
	must_change_password: number;
	created_at: string;
	updated_at: string;
}

interface SessionRow {
	token_hash: string;
	user_id: number;
	expires_at: string;
	created_at: string;
	last_seen_at: string;
}

interface AttemptRow {
	count: number;
	locked_until: string | null;
}

interface InstanceRow {
	uuid: string;
	name: string;
	product_name: string;
	region: string;
	image_id: number;
	ip: string | null;
	ssh_user: string | null;
	status: string;
	os_booted: number;
	active: number;
	degraded: number;
	price_cents_per_hour: number | null;
	volume_ids: string;
	launch_warning: string | null;
	launched_at: string | null;
	ready_at: string | null;
	idle_since: string | null;
	terminated_at: string | null;
	last_error: string | null;
	created_at: string;
	updated_at: string;
}

interface JobRow {
	id: string;
	owner_user_id: number;
	model: string;
	kind: string;
	status: string;
	position: number;
	params: string;
	remote_id: string | null;
	output_id: number | null;
	error: string | null;
	attempt: number;
	submitted_at: string;
	admitted_at: string | null;
	started_at: string | null;
	finished_at: string | null;
}

interface OutputRow {
	id: number;
	job_id: string | null;
	owner_user_id: number;
	model: string;
	filename: string;
	mime: string;
	size_bytes: number | null;
	state: string;
	local_path: string | null;
	persistent_path: string | null;
	created_at: string;
}

interface ActivityRow {
	id: number;
	user_id: number | null;
	kind: string;
	detail: string | null;
	ts: string;
}

interface VolumeRow {
	id: string;
	name: string;
	state: string;
	status_message: string | null;
	mount_path: string;
	instance_group: string | null;
	instance_group_name: string | null;
	can_manage: number;
	attached_to: string;
	hidden_attached_count: number;
	created_at: string;
	updated_at: string;
}

interface LastActivityRow {
	user_id: number;
	ts: string;
}

export interface NewUser {
	username: string;
	passwordHash: string;
	isAdmin?: boolean;
	mustChangePassword?: boolean;
}

export interface UserPatch {
	passwordHash?: string;
	isAdmin?: boolean;
	disabled?: boolean;
	mustChangePassword?: boolean;
}

export interface OutputInput {
	jobId: string | null;
	ownerUserId: number;
	model: ModelId;
	filename: string;
	mime: string;
	sizeBytes: number | null;
	state: OutputState;
	localPath: string | null;
	persistentPath: string | null;
	createdAt: string;
}

export type OutputPatch = Partial<Omit<Output, "id">>;

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeBase32(value: bigint, length: number): string {
	let out = "";
	let v = value;
	for (let i = 0; i < length; i += 1) {
		const index = Number(v & 31n);
		out = (ULID_ALPHABET[index] as string) + out;
		v >>= 5n;
	}
	return out;
}

const RANDOM_MAX = 1n << 80n;

let lastIdTime = 0;
let lastIdRand = 0n;

function randomIdBits(): bigint {
	const bytes = new Uint8Array(10);
	crypto.getRandomValues(bytes);
	let rand = 0n;
	for (const byte of bytes) rand = (rand << 8n) | BigInt(byte);
	return rand;
}

export function newId(): string {
	const now = Date.now();
	if (now > lastIdTime) {
		lastIdTime = now;
		lastIdRand = randomIdBits();
	} else {
		lastIdRand += 1n;
		if (lastIdRand >= RANDOM_MAX) {
			lastIdTime += 1;
			lastIdRand = randomIdBits();
		}
	}
	return encodeBase32(BigInt(lastIdTime), 10) + encodeBase32(lastIdRand, 16);
}

export function nowIso(): string {
	return new Date().toISOString();
}

function userFromRow(row: UserRow): User {
	return {
		id: row.id,
		username: row.username,
		passwordHash: row.password_hash,
		isAdmin: row.is_admin === 1,
		disabled: row.disabled === 1,
		mustChangePassword: row.must_change_password === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function sessionFromRow(row: SessionRow): Session {
	return {
		tokenHash: row.token_hash,
		userId: row.user_id,
		expiresAt: row.expires_at,
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
	};
}

function instanceFromRow(row: InstanceRow): InstanceRecord {
	return {
		uuid: row.uuid,
		name: row.name,
		productName: row.product_name,
		region: row.region,
		imageId: row.image_id,
		ip: row.ip,
		sshUser: row.ssh_user,
		status: row.status as InstanceStatus,
		osBooted: row.os_booted === 1,
		active: row.active === 1,
		degraded: row.degraded === 1,
		priceCentsPerHour: row.price_cents_per_hour,
		volumeIds: JSON.parse(row.volume_ids) as string[],
		launchWarning: row.launch_warning,
		launchedAt: row.launched_at,
		readyAt: row.ready_at,
		idleSince: row.idle_since,
		terminatedAt: row.terminated_at,
		lastError: row.last_error,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function jobFromRow(row: JobRow): Job {
	return {
		id: row.id,
		ownerUserId: row.owner_user_id,
		model: row.model as ModelId,
		kind: row.kind,
		status: row.status as JobStatus,
		position: row.position,
		params: JSON.parse(row.params) as Record<string, unknown>,
		remoteId: row.remote_id,
		outputId: row.output_id,
		error: row.error,
		attempt: row.attempt,
		submittedAt: row.submitted_at,
		admittedAt: row.admitted_at,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
	};
}

function outputFromRow(row: OutputRow): Output {
	return {
		id: row.id,
		jobId: row.job_id,
		ownerUserId: row.owner_user_id,
		model: row.model as ModelId,
		filename: row.filename,
		mime: row.mime,
		sizeBytes: row.size_bytes,
		state: row.state as OutputState,
		localPath: row.local_path,
		persistentPath: row.persistent_path,
		createdAt: row.created_at,
	};
}

function activityFromRow(row: ActivityRow): Activity {
	return {
		id: row.id,
		userId: row.user_id,
		kind: row.kind as ActivityKind,
		detail: row.detail,
		ts: row.ts,
	};
}

function volumeFromRow(row: VolumeRow): Volume {
	const volume: Volume = {
		id: row.id,
		name: row.name,
		status: row.state as VolumeStatus,
		createdAt: row.created_at,
		mountPath: row.mount_path,
		canManage: row.can_manage === 1,
		attachedTo: JSON.parse(row.attached_to) as string[],
		hiddenAttachedCount: row.hidden_attached_count,
	};
	if (row.status_message !== null) volume.statusMessage = row.status_message;
	if (row.instance_group !== null) volume.instanceGroup = row.instance_group;
	if (row.instance_group_name !== null) volume.instanceGroupName = row.instance_group_name;
	return volume;
}

export class Store {
	private readonly db: Database;

	private constructor(db: Database) {
		this.db = db;
	}

	static open(path: string): Store {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		const db = new Database(path);
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA foreign_keys = ON;");
		db.exec("PRAGMA busy_timeout = 5000;");
		migrate(db);
		return new Store(db);
	}

	close(): void {
		this.db.close();
	}

	createUser(input: NewUser): User {
		const now = nowIso();
		const result = this.db
			.query(
				"INSERT INTO users (username, password_hash, is_admin, disabled, must_change_password, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)",
			)
			.run(
				input.username,
				input.passwordHash,
				input.isAdmin === true ? 1 : 0,
				input.mustChangePassword === true ? 1 : 0,
				now,
				now,
			);
		const user = this.getUser(Number(result.lastInsertRowid));
		if (user === null) throw new Error("failed to read created user");
		return user;
	}

	getUser(id: number): User | null {
		const row = this.db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null;
		return row === null ? null : userFromRow(row);
	}

	getUserByUsername(username: string): User | null {
		const row = this.db
			.query("SELECT * FROM users WHERE username = ?")
			.get(username) as UserRow | null;
		return row === null ? null : userFromRow(row);
	}

	listUsers(): User[] {
		const rows = this.db
			.query("SELECT * FROM users ORDER BY username ASC")
			.all() as UserRow[];
		return rows.map(userFromRow);
	}

	updateUser(id: number, patch: UserPatch): User | null {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (patch.passwordHash !== undefined) {
			sets.push("password_hash = ?");
			values.push(patch.passwordHash);
		}
		if (patch.isAdmin !== undefined) {
			sets.push("is_admin = ?");
			values.push(patch.isAdmin ? 1 : 0);
		}
		if (patch.disabled !== undefined) {
			sets.push("disabled = ?");
			values.push(patch.disabled ? 1 : 0);
		}
		if (patch.mustChangePassword !== undefined) {
			sets.push("must_change_password = ?");
			values.push(patch.mustChangePassword ? 1 : 0);
		}
		if (sets.length === 0) return this.getUser(id);
		sets.push("updated_at = ?");
		values.push(nowIso());
		values.push(id);
		this.db.query(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...values);
		return this.getUser(id);
	}

	deleteUser(id: number): boolean {
		const tx = this.db.transaction((): boolean => {
			const result = this.db
				.query("UPDATE users SET disabled = 1, updated_at = ? WHERE id = ?")
				.run(nowIso(), id);
			if (Number(result.changes) === 0) return false;
			this.db.query("DELETE FROM sessions WHERE user_id = ?").run(id);
			return true;
		});
		return tx();
	}

	createSession(tokenHash: string, userId: number, expiresAt: string): Session {
		const now = nowIso();
		this.db
			.query(
				"INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(tokenHash, userId, expiresAt, now, now);
		const session = this.getSession(tokenHash);
		if (session === null) throw new Error("failed to read created session");
		return session;
	}

	getSession(tokenHash: string): Session | null {
		const row = this.db
			.query("SELECT * FROM sessions WHERE token_hash = ?")
			.get(tokenHash) as SessionRow | null;
		return row === null ? null : sessionFromRow(row);
	}

	deleteSession(tokenHash: string): void {
		this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
	}

	deleteExpiredSessions(now: string): number {
		const result = this.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
		return Number(result.changes);
	}

	getLoginAttempts(clientKey: string): LoginAttempt {
		const row = this.db
			.query("SELECT count, locked_until FROM login_attempts WHERE client_key = ?")
			.get(clientKey) as AttemptRow | null;
		return {
			clientKey,
			count: row === null ? 0 : row.count,
			lockedUntil: row === null ? null : row.locked_until,
		};
	}

	recordLoginFailure(clientKey: string, max: number, lockoutMinutes: number): void {
		const now = Date.now();
		const existing = this.getLoginAttempts(clientKey);
		if (existing.lockedUntil !== null && Date.parse(existing.lockedUntil) > now) return;
		let count = existing.count;
		if (existing.lockedUntil !== null) count = 0;
		count += 1;
		const lockedUntil =
			count >= max ? new Date(now + lockoutMinutes * 60_000).toISOString() : null;
		this.db
			.query(
				"INSERT INTO login_attempts (client_key, count, locked_until) VALUES (?, ?, ?) ON CONFLICT(client_key) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until",
			)
			.run(clientKey, count, lockedUntil);
	}

	clearLoginFailures(clientKey: string): void {
		this.db.query("DELETE FROM login_attempts WHERE client_key = ?").run(clientKey);
	}

	upsertInstance(record: InstanceRecord): void {
		this.db
			.query(
				`INSERT INTO instances (uuid, name, product_name, region, image_id, ip, ssh_user, status, os_booted, active, degraded, price_cents_per_hour, volume_ids, launch_warning, launched_at, ready_at, idle_since, terminated_at, last_error, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(uuid) DO UPDATE SET
				   name = excluded.name,
				   product_name = excluded.product_name,
				   region = excluded.region,
				   image_id = excluded.image_id,
				   ip = excluded.ip,
				   ssh_user = excluded.ssh_user,
				   status = excluded.status,
				   os_booted = excluded.os_booted,
				   active = excluded.active,
				   degraded = excluded.degraded,
				   price_cents_per_hour = excluded.price_cents_per_hour,
				   volume_ids = excluded.volume_ids,
				   launch_warning = excluded.launch_warning,
				   launched_at = excluded.launched_at,
				   ready_at = excluded.ready_at,
				   idle_since = excluded.idle_since,
				   terminated_at = excluded.terminated_at,
				   last_error = excluded.last_error,
				   updated_at = excluded.updated_at`,
			)
			.run(
				record.uuid,
				record.name,
				record.productName,
				record.region,
				record.imageId,
				record.ip,
				record.sshUser,
				record.status,
				record.osBooted ? 1 : 0,
				record.active ? 1 : 0,
				record.degraded ? 1 : 0,
				record.priceCentsPerHour,
				JSON.stringify(record.volumeIds),
				record.launchWarning,
				record.launchedAt,
				record.readyAt,
				record.idleSince,
				record.terminatedAt,
				record.lastError,
				record.createdAt,
				record.updatedAt,
			);
	}

	getInstance(uuid: string): InstanceRecord | null {
		const row = this.db
			.query("SELECT * FROM instances WHERE uuid = ?")
			.get(uuid) as InstanceRow | null;
		return row === null ? null : instanceFromRow(row);
	}

	listInstances(): InstanceRecord[] {
		const rows = this.db
			.query("SELECT * FROM instances ORDER BY created_at DESC, uuid ASC")
			.all() as InstanceRow[];
		return rows.map(instanceFromRow);
	}

	latestInstance(): InstanceRecord | null {
		const row = this.db
			.query(
				"SELECT * FROM instances ORDER BY updated_at DESC, created_at DESC, uuid DESC LIMIT 1",
			)
			.get() as InstanceRow | null;
		return row === null ? null : instanceFromRow(row);
	}

	enqueue(input: NewJob): Job {
		const id = newId();
		const params: Record<string, unknown> = {
			...input.params,
			priority: input.priority ?? 0,
		};
		if (input.tag !== undefined && input.tag !== null) params.tag = input.tag;
		const tx = this.db.transaction((): Job => {
			const position = this.nextPosition();
			this.db
				.query(
					`INSERT INTO jobs (id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at)
					 VALUES (?, ?, ?, ?, 'queued', ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, NULL)`,
				)
				.run(
					id,
					input.ownerUserId,
					input.model,
					input.kind,
					position,
					JSON.stringify(params),
					nowIso(),
				);
			const job = this.getJob(id);
			if (job === null) throw new Error("failed to read enqueued job");
			return job;
		});
		return tx();
	}

	private nextPosition(): number {
		const row = this.db
			.query("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM jobs")
			.get() as { position: number };
		return row.position;
	}

	private listQueuedOrdered(): Job[] {
		const rows = this.db
			.query(
				"SELECT * FROM jobs WHERE status = 'queued' ORDER BY position ASC, id ASC",
			)
			.all() as JobRow[];
		return rows.map(jobFromRow);
	}

	listJobs(filter: JobFilter = {}): Job[] {
		const clauses: string[] = [];
		const values: BindValue[] = [];
		if (filter.status !== undefined) {
			clauses.push("status = ?");
			values.push(filter.status);
		}
		if (filter.model !== undefined) {
			clauses.push("model = ?");
			values.push(filter.model);
		}
		if (filter.ownerUserId !== undefined) {
			clauses.push("owner_user_id = ?");
			values.push(filter.ownerUserId);
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.query(`SELECT * FROM jobs${where} ORDER BY position ASC, id ASC`)
			.all(...values) as JobRow[];
		return rows.map(jobFromRow);
	}

	getJob(id: string): Job | null {
		const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | null;
		return row === null ? null : jobFromRow(row);
	}

	updateJob(id: string, patch: Partial<Job>): void {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (patch.ownerUserId !== undefined) {
			sets.push("owner_user_id = ?");
			values.push(patch.ownerUserId);
		}
		if (patch.model !== undefined) {
			sets.push("model = ?");
			values.push(patch.model);
		}
		if (patch.kind !== undefined) {
			sets.push("kind = ?");
			values.push(patch.kind);
		}
		if (patch.status !== undefined) {
			sets.push("status = ?");
			values.push(patch.status);
		}
		if (patch.position !== undefined) {
			sets.push("position = ?");
			values.push(patch.position);
		}
		if (patch.params !== undefined) {
			sets.push("params = ?");
			values.push(JSON.stringify(patch.params));
		}
		if (patch.remoteId !== undefined) {
			sets.push("remote_id = ?");
			values.push(patch.remoteId);
		}
		if (patch.outputId !== undefined) {
			sets.push("output_id = ?");
			values.push(patch.outputId);
		}
		if (patch.error !== undefined) {
			sets.push("error = ?");
			values.push(patch.error);
		}
		if (patch.attempt !== undefined) {
			sets.push("attempt = ?");
			values.push(patch.attempt);
		}
		if (patch.admittedAt !== undefined) {
			sets.push("admitted_at = ?");
			values.push(patch.admittedAt);
		}
		if (patch.startedAt !== undefined) {
			sets.push("started_at = ?");
			values.push(patch.startedAt);
		}
		if (patch.finishedAt !== undefined) {
			sets.push("finished_at = ?");
			values.push(patch.finishedAt);
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	reorder(id: string, position: number): void {
		if (!Number.isInteger(position) || position < 0) {
			throw new Error("position must be a non-negative integer");
		}
		const tx = this.db.transaction(() => {
			const job = this.getJob(id);
			if (job === null) throw new Error(`job not found: ${id}`);
			if (job.status !== "queued") {
				throw new Error(`only queued jobs can be reordered: ${id}`);
			}
			const queued = this.listQueuedOrdered();
			const rest = queued.filter((entry) => entry.id !== id);
			const target = Math.min(position, rest.length);
			rest.splice(target, 0, job);
			const base = queued[0]?.position ?? 0;
			const update = this.db.query("UPDATE jobs SET position = ? WHERE id = ?");
			rest.forEach((entry, index) => {
				update.run(base + index, entry.id);
			});
		});
		tx();
	}

	claimNext(): Job | null {
		const tx = this.db.transaction((): string | null => {
			const row = this.db
				.query(
					"SELECT id FROM jobs WHERE status = 'queued' ORDER BY position ASC, id ASC LIMIT 1",
				)
				.get() as { id: string } | null;
			if (row === null) return null;
			const now = nowIso();
			const result = this.db
				.query(
					"UPDATE jobs SET status = 'running', admitted_at = COALESCE(admitted_at, ?), started_at = ? WHERE id = ? AND status = 'queued'",
				)
				.run(now, now, row.id);
			if (Number(result.changes) === 0) return null;
			return row.id;
		});
		const id = tx();
		return id === null ? null : this.getJob(id);
	}

	cancel(id: string): boolean {
		const result = this.db
			.query(
				"UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'",
			)
			.run(nowIso(), id);
		return Number(result.changes) > 0;
	}

	depth(): number {
		const row = this.db
			.query("SELECT COUNT(*) AS count FROM jobs WHERE status = 'queued'")
			.get() as { count: number };
		return row.count;
	}

	markRunningJobsInterrupted(): number {
		const result = this.db
			.query(
				"UPDATE jobs SET status = 'interrupted', finished_at = ? WHERE status = 'running'",
			)
			.run(nowIso());
		return Number(result.changes);
	}

	createOutput(input: OutputInput): Output {
		const result = this.db
			.query(
				`INSERT INTO outputs (job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, persistent_path, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.jobId,
				input.ownerUserId,
				input.model,
				input.filename,
				input.mime,
				input.sizeBytes,
				input.state,
				input.localPath,
				input.persistentPath,
				input.createdAt,
			);
		const output = this.getOutput(Number(result.lastInsertRowid));
		if (output === null) throw new Error("failed to read created output");
		return output;
	}

	getOutput(id: number): Output | null {
		const row = this.db.query("SELECT * FROM outputs WHERE id = ?").get(id) as OutputRow | null;
		return row === null ? null : outputFromRow(row);
	}

	deleteOutput(id: number): boolean {
		const result = this.db.query("DELETE FROM outputs WHERE id = ?").run(id);
		return Number(result.changes) > 0;
	}

	listOutputs(filter: OutputFilter = {}): Output[] {
		const clauses: string[] = [];
		const values: BindValue[] = [];
		if (filter.ownerUserId !== undefined) {
			clauses.push("owner_user_id = ?");
			values.push(filter.ownerUserId);
		}
		if (filter.model !== undefined) {
			clauses.push("model = ?");
			values.push(filter.model);
		}
		if (filter.jobId !== undefined) {
			clauses.push("job_id = ?");
			values.push(filter.jobId);
		}
		if (filter.state !== undefined) {
			clauses.push("state = ?");
			values.push(filter.state);
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.query(`SELECT * FROM outputs${where} ORDER BY created_at DESC, id DESC`)
			.all(...values) as OutputRow[];
		return rows.map(outputFromRow);
	}

	updateOutput(id: number, patch: OutputPatch): Output | null {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (patch.jobId !== undefined) {
			sets.push("job_id = ?");
			values.push(patch.jobId);
		}
		if (patch.ownerUserId !== undefined) {
			sets.push("owner_user_id = ?");
			values.push(patch.ownerUserId);
		}
		if (patch.model !== undefined) {
			sets.push("model = ?");
			values.push(patch.model);
		}
		if (patch.filename !== undefined) {
			sets.push("filename = ?");
			values.push(patch.filename);
		}
		if (patch.mime !== undefined) {
			sets.push("mime = ?");
			values.push(patch.mime);
		}
		if (patch.sizeBytes !== undefined) {
			sets.push("size_bytes = ?");
			values.push(patch.sizeBytes);
		}
		if (patch.state !== undefined) {
			sets.push("state = ?");
			values.push(patch.state);
		}
		if (patch.localPath !== undefined) {
			sets.push("local_path = ?");
			values.push(patch.localPath);
		}
		if (patch.persistentPath !== undefined) {
			sets.push("persistent_path = ?");
			values.push(patch.persistentPath);
		}
		if (patch.createdAt !== undefined) {
			sets.push("created_at = ?");
			values.push(patch.createdAt);
		}
		if (sets.length === 0) return this.getOutput(id);
		values.push(id);
		this.db.query(`UPDATE outputs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
		return this.getOutput(id);
	}

	appendActivity(userId: number | null, kind: ActivityKind, detail: string | null = null): Activity {
		const ts = nowIso();
		const result = this.db
			.query("INSERT INTO activity (user_id, kind, detail, ts) VALUES (?, ?, ?, ?)")
			.run(userId, kind, detail, ts);
		const row = this.db
			.query("SELECT * FROM activity WHERE id = ?")
			.get(Number(result.lastInsertRowid)) as ActivityRow | null;
		if (row === null) throw new Error("failed to read created activity");
		return activityFromRow(row);
	}

	recentActivity(limit = 100): Activity[] {
		const rows = this.db
			.query("SELECT * FROM activity ORDER BY ts DESC, id DESC LIMIT ?")
			.all(limit) as ActivityRow[];
		return rows.map(activityFromRow);
	}

	lastActivityPerUser(): Map<number, string> {
		const rows = this.db
			.query(
				"SELECT user_id, MAX(ts) AS ts FROM activity WHERE user_id IS NOT NULL GROUP BY user_id",
			)
			.all() as LastActivityRow[];
		const result = new Map<number, string>();
		for (const row of rows) result.set(row.user_id, row.ts);
		return result;
	}

	upsertVolume(volume: Volume): void {
		this.db
			.query(
				`INSERT INTO volumes (id, name, state, status_message, mount_path, instance_group, instance_group_name, can_manage, attached_to, hidden_attached_count, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   name = excluded.name,
				   state = excluded.state,
				   status_message = excluded.status_message,
				   mount_path = excluded.mount_path,
				   instance_group = excluded.instance_group,
				   instance_group_name = excluded.instance_group_name,
				   can_manage = excluded.can_manage,
				   attached_to = excluded.attached_to,
				   hidden_attached_count = excluded.hidden_attached_count,
				   updated_at = excluded.updated_at`,
			)
			.run(
				volume.id,
				volume.name,
				volume.status,
				volume.statusMessage ?? null,
				volume.mountPath,
				volume.instanceGroup ?? null,
				volume.instanceGroupName ?? null,
				volume.canManage ? 1 : 0,
				JSON.stringify(volume.attachedTo),
				volume.hiddenAttachedCount,
				volume.createdAt,
				nowIso(),
			);
	}

	getVolume(id: string): Volume | null {
		const row = this.db.query("SELECT * FROM volumes WHERE id = ?").get(id) as VolumeRow | null;
		return row === null ? null : volumeFromRow(row);
	}

	getVolumeByName(name: string): Volume | null {
		const row = this.db
			.query("SELECT * FROM volumes WHERE name = ?")
			.get(name) as VolumeRow | null;
		return row === null ? null : volumeFromRow(row);
	}

	listVolumes(): Volume[] {
		const rows = this.db
			.query("SELECT * FROM volumes ORDER BY name ASC")
			.all() as VolumeRow[];
		return rows.map(volumeFromRow);
	}

	deleteVolume(id: string): boolean {
		const result = this.db.query("DELETE FROM volumes WHERE id = ?").run(id);
		return Number(result.changes) > 0;
	}

	upsertArtifact(record: ArtifactRecord): void {
		this.db
			.query(
				`INSERT INTO artifacts (id, kind, strategy, location, size_bytes, checksum, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   kind = excluded.kind,
				   strategy = excluded.strategy,
				   location = excluded.location,
				   size_bytes = excluded.size_bytes,
				   checksum = excluded.checksum,
				   updated_at = excluded.updated_at`,
			)
			.run(
				record.id,
				record.kind,
				record.strategy,
				record.location,
				record.sizeBytes,
				record.checksum,
				record.updatedAt,
			);
	}

	getKv(key: string): string | null {
		const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as {
			value: string;
		} | null;
		return row === null ? null : row.value;
	}

	setKv(key: string, value: string): void {
		this.db
			.query(
				"INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}
}
