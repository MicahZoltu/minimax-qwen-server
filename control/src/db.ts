import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createIdGenerator, randomIdBits, type IdGenerator } from "./ids.ts";
import { parseJsonText } from "./json.ts";
import { MODEL_IDS } from "./model-identity.ts";
import { migrate } from "./migrations.ts";
import { isTerminalJobStatus } from "./types.ts";
import type {
	Activity,
	ActivityKind,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobFilter,
	JobPatch,
	JobStatus,
	LoginAttempt,
	ModelId,
	NewJob,
	Output,
	OutputFilter,
	OutputState,
	Session,
	User,
} from "./types.ts";

type BindValue = string | number | bigint | boolean | null | Uint8Array;

type Row = Record<string, unknown>;

const JOB_STATUSES: readonly JobStatus[] = [
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
];
const INSTANCE_STATUSES: readonly InstanceStatus[] = [
	"launching",
	"booting",
	"ready",
	"tearing-down",
	"terminated",
	"error",
];
const OUTPUT_STATES: readonly OutputState[] = ["copying", "available", "lost"];
const ACTIVITY_KINDS: readonly ActivityKind[] = [
	"login",
	"ui",
	"submit",
	"job-start",
	"job-end",
	"output-view",
	"queue-reorder",
	"instance-op",
];

function isRow(value: unknown): value is Row {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRow(value: unknown, table: string): Row {
	if (!isRow(value)) {
		throw new Error(`expected a row object from table "${table}", got ${describeValue(value)}`);
	}
	return value;
}

function describeValue(value: unknown): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
		return String(value);
	}
	return typeof value;
}

function columnError(table: string, column: string, expected: string, value: unknown): Error {
	return new Error(
		`invalid value for column "${column}" in table "${table}": expected ${expected}, got ${describeValue(value)}`,
	);
}

function requireString(row: Row, table: string, column: string): string {
	const value = row[column];
	if (typeof value !== "string") throw columnError(table, column, "a string", value);
	return value;
}

function requireNullableString(row: Row, table: string, column: string): string | null {
	const value = row[column];
	if (value === null) return null;
	if (typeof value !== "string") throw columnError(table, column, "a string or null", value);
	return value;
}

function requireInteger(row: Row, table: string, column: string): number {
	const value = row[column];
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw columnError(table, column, "an integer", value);
	}
	return value;
}

function requireNullableInteger(row: Row, table: string, column: string): number | null {
	const value = row[column];
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw columnError(table, column, "an integer or null", value);
	}
	return value;
}

function requireBooleanFlag(row: Row, table: string, column: string): boolean {
	const value = row[column];
	if (value === 1) return true;
	if (value === 0) return false;
	throw columnError(table, column, "0 or 1", value);
}

function isOneOf<const Values extends readonly string[]>(
	value: unknown,
	allowed: Values,
): value is Values[number] {
	if (typeof value !== "string") return false;
	for (const candidate of allowed) {
		if (candidate === value) return true;
	}
	return false;
}

function requireEnum<const Values extends readonly string[]>(
	row: Row,
	table: string,
	column: string,
	allowed: Values,
): Values[number] {
	const value = row[column];
	if (!isOneOf(value, allowed)) {
		throw columnError(table, column, `one of ${allowed.join(", ")}`, value);
	}
	return value;
}

function isStringKeyedRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireJsonObject(row: Row, table: string, column: string): Record<string, unknown> {
	const text = requireString(row, table, column);
	const parsed = parseJsonText(text);
	if (parsed.kind !== "parsed" || !isStringKeyedRecord(parsed.value)) {
		throw columnError(table, column, "a JSON object", text);
	}
	return parsed.value;
}

function decodeUser(value: unknown): User {
	const row = requireRow(value, "users");
	return {
		id: requireInteger(row, "users", "id"),
		username: requireString(row, "users", "username"),
		passwordHash: requireString(row, "users", "password_hash"),
		telaSecretHash: requireNullableString(row, "users", "tela_secret_hash"),
		telaSecretCreatedAt: requireNullableString(row, "users", "tela_secret_created_at"),
		isAdmin: requireBooleanFlag(row, "users", "is_admin"),
		disabled: requireBooleanFlag(row, "users", "disabled"),
		mustChangePassword: requireBooleanFlag(row, "users", "must_change_password"),
		createdAt: requireString(row, "users", "created_at"),
		updatedAt: requireString(row, "users", "updated_at"),
	};
}

function decodeSession(value: unknown): Session {
	const row = requireRow(value, "sessions");
	return {
		tokenHash: requireString(row, "sessions", "token_hash"),
		userId: requireInteger(row, "sessions", "user_id"),
		expiresAt: requireString(row, "sessions", "expires_at"),
		createdAt: requireString(row, "sessions", "created_at"),
		lastSeenAt: requireString(row, "sessions", "last_seen_at"),
	};
}

function decodeLoginAttempt(value: unknown): { count: number; lockedUntil: string | null } {
	const row = requireRow(value, "login_attempts");
	return {
		count: requireInteger(row, "login_attempts", "count"),
		lockedUntil: requireNullableString(row, "login_attempts", "locked_until"),
	};
}

function decodeInstance(value: unknown): InstanceRecord {
	const row = requireRow(value, "instances");
	return {
		uuid: requireString(row, "instances", "uuid"),
		name: requireString(row, "instances", "name"),
		productName: requireString(row, "instances", "product_name"),
		region: requireString(row, "instances", "region"),
		imageId: requireInteger(row, "instances", "image_id"),
		ip: requireNullableString(row, "instances", "ip"),
		sshUser: requireNullableString(row, "instances", "ssh_user"),
		status: requireEnum(row, "instances", "status", INSTANCE_STATUSES),
		osBooted: requireBooleanFlag(row, "instances", "os_booted"),
		active: requireBooleanFlag(row, "instances", "active"),
		degraded: requireBooleanFlag(row, "instances", "degraded"),
		priceCentsPerHour: requireNullableInteger(row, "instances", "price_cents_per_hour"),
		launchWarning: requireNullableString(row, "instances", "launch_warning"),
		launchedAt: requireNullableString(row, "instances", "launched_at"),
		readyAt: requireNullableString(row, "instances", "ready_at"),
		idleSince: requireNullableString(row, "instances", "idle_since"),
		terminatedAt: requireNullableString(row, "instances", "terminated_at"),
		lastError: requireNullableString(row, "instances", "last_error"),
		createdAt: requireString(row, "instances", "created_at"),
		updatedAt: requireString(row, "instances", "updated_at"),
	};
}

function decodeJob(value: unknown): Job {
	const row = requireRow(value, "jobs");
	return {
		id: requireString(row, "jobs", "id"),
		ownerUserId: requireInteger(row, "jobs", "owner_user_id"),
		model: requireEnum(row, "jobs", "model", MODEL_IDS),
		kind: requireString(row, "jobs", "kind"),
		status: requireEnum(row, "jobs", "status", JOB_STATUSES),
		position: requireInteger(row, "jobs", "position"),
		params: requireJsonObject(row, "jobs", "params"),
		remoteId: requireNullableString(row, "jobs", "remote_id"),
		outputId: requireNullableInteger(row, "jobs", "output_id"),
		error: requireNullableString(row, "jobs", "error"),
		attempt: requireInteger(row, "jobs", "attempt"),
		submittedAt: requireString(row, "jobs", "submitted_at"),
		admittedAt: requireNullableString(row, "jobs", "admitted_at"),
		startedAt: requireNullableString(row, "jobs", "started_at"),
		finishedAt: requireNullableString(row, "jobs", "finished_at"),
		deletedAt: requireNullableString(row, "jobs", "deleted_at"),
	};
}

function decodeOutput(value: unknown): Output {
	const row = requireRow(value, "outputs");
	return {
		id: requireInteger(row, "outputs", "id"),
		jobId: requireNullableString(row, "outputs", "job_id"),
		ownerUserId: requireInteger(row, "outputs", "owner_user_id"),
		model: requireEnum(row, "outputs", "model", MODEL_IDS),
		filename: requireString(row, "outputs", "filename"),
		mime: requireString(row, "outputs", "mime"),
		sizeBytes: requireNullableInteger(row, "outputs", "size_bytes"),
		state: requireEnum(row, "outputs", "state", OUTPUT_STATES),
		localPath: requireNullableString(row, "outputs", "local_path"),
		createdAt: requireString(row, "outputs", "created_at"),
	};
}

function decodeActivity(value: unknown): Activity {
	const row = requireRow(value, "activity");
	return {
		id: requireInteger(row, "activity", "id"),
		userId: requireNullableInteger(row, "activity", "user_id"),
		kind: requireEnum(row, "activity", "kind", ACTIVITY_KINDS),
		detail: requireNullableString(row, "activity", "detail"),
		ts: requireString(row, "activity", "ts"),
	};
}

function decodeJobPosition(value: unknown): number {
	const row = requireRow(value, "jobs");
	return requireInteger(row, "jobs", "position");
}

function decodeJobId(value: unknown): string {
	const row = requireRow(value, "jobs");
	return requireString(row, "jobs", "id");
}

function decodeOutputId(value: unknown): number {
	const row = requireRow(value, "outputs");
	return requireInteger(row, "outputs", "id");
}

function decodeJobCount(value: unknown): number {
	const row = requireRow(value, "jobs");
	return requireInteger(row, "jobs", "count");
}

function decodeLastActivity(value: unknown): { userId: number; ts: string } {
	const row = requireRow(value, "activity");
	return {
		userId: requireInteger(row, "activity", "user_id"),
		ts: requireString(row, "activity", "ts"),
	};
}

function decodeKvValue(value: unknown): string {
	const row = requireRow(value, "kv");
	return requireString(row, "kv", "value");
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
	createdAt: string;
}

export type OutputPatch = Partial<Omit<Output, "id">>;

export function nowIso(): string {
	return new Date().toISOString();
}

export class Store {
	private readonly db: Database;
	private readonly idGenerator: IdGenerator;

	private constructor(db: Database, idGenerator: IdGenerator) {
		this.db = db;
		this.idGenerator = idGenerator;
	}

	static open(path: string): Store {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		const db = new Database(path);
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA foreign_keys = ON;");
		db.exec("PRAGMA busy_timeout = 5000;");
		migrate(db);
		const idGenerator = createIdGenerator({ now: () => Date.now(), randomBits: randomIdBits });
		return new Store(db, idGenerator);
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
		const row = this.db.query("SELECT * FROM users WHERE id = ?").get(id);
		return row === null ? null : decodeUser(row);
	}

	username(id: number): string {
		return this.getUser(id)?.username ?? `user-${id}`;
	}

	getUserByUsername(username: string): User | null {
		const row = this.db.query("SELECT * FROM users WHERE username = ?").get(username);
		return row === null ? null : decodeUser(row);
	}

	listUsers(): User[] {
		const rows = this.db.query("SELECT * FROM users ORDER BY username ASC").all();
		return rows.map(decodeUser);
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
			// A disabled user keeps no Tela secret, so a later re-enable cannot restore a link the disable revoked.
			if (patch.disabled) sets.push("tela_secret_hash = NULL", "tela_secret_created_at = NULL");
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
				.query("UPDATE users SET disabled = 1, tela_secret_hash = NULL, tela_secret_created_at = NULL, updated_at = ? WHERE id = ?")
				.run(nowIso(), id);
			if (Number(result.changes) === 0) return false;
			this.db.query("DELETE FROM sessions WHERE user_id = ?").run(id);
			return true;
		});
		return tx();
	}

	setTelaSecret(userId: number, secretHash: string): User | null {
		const now = nowIso();
		const result = this.db
			.query(
				"UPDATE users SET tela_secret_hash = ?, tela_secret_created_at = ?, updated_at = ? WHERE id = ? AND disabled = 0",
			)
			.run(secretHash, now, now, userId);
		if (Number(result.changes) === 0) return null;
		return this.getUser(userId);
	}

	clearTelaSecret(userId: number): boolean {
		const result = this.db
			.query(
				"UPDATE users SET tela_secret_hash = NULL, tela_secret_created_at = NULL, updated_at = ? WHERE id = ?",
			)
			.run(nowIso(), userId);
		return Number(result.changes) > 0;
	}

	findUserByTelaSecretHash(secretHash: string): User | null {
		const row = this.db
			.query("SELECT * FROM users WHERE tela_secret_hash = ? AND disabled = 0")
			.get(secretHash);
		return row === null ? null : decodeUser(row);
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
			.get(tokenHash);
		return row === null ? null : decodeSession(row);
	}

	deleteSession(tokenHash: string): void {
		this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
	}

	// A password written over an account's old one ends every session that old password opened, so a stolen session does not outlive the reset meant to evict it.
	deleteUserSessions(userId: number): void {
		this.db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
	}

	deleteExpiredSessions(now: string): number {
		const result = this.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
		return Number(result.changes);
	}

	getLoginAttempts(clientKey: string): LoginAttempt {
		const row = this.db
			.query("SELECT count, locked_until FROM login_attempts WHERE client_key = ?")
			.get(clientKey);
		if (row === null) return { clientKey, count: 0, lockedUntil: null };
		const attempt = decodeLoginAttempt(row);
		return { clientKey, count: attempt.count, lockedUntil: attempt.lockedUntil };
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
				`INSERT INTO instances (uuid, name, product_name, region, image_id, ip, ssh_user, status, os_booted, active, degraded, price_cents_per_hour, launch_warning, launched_at, ready_at, idle_since, terminated_at, last_error, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
		const row = this.db.query("SELECT * FROM instances WHERE uuid = ?").get(uuid);
		return row === null ? null : decodeInstance(row);
	}

	listInstances(): InstanceRecord[] {
		const rows = this.db
			.query("SELECT * FROM instances ORDER BY created_at DESC, uuid ASC")
			.all();
		return rows.map(decodeInstance);
	}

	latestInstance(): InstanceRecord | null {
		const row = this.db
			.query(
				"SELECT * FROM instances ORDER BY updated_at DESC, created_at DESC, uuid DESC LIMIT 1",
			)
			.get();
		return row === null ? null : decodeInstance(row);
	}

	enqueue(input: NewJob): Job {
		const id = this.idGenerator.next();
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
			.get();
		return decodeJobPosition(row);
	}

	private listQueuedOrdered(): Job[] {
		const rows = this.db
			.query(
				"SELECT * FROM jobs WHERE status = 'queued' ORDER BY position ASC, id ASC",
			)
			.all();
		return rows.map(decodeJob);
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
			.all(...values);
		return rows.map(decodeJob);
	}

	getJob(id: string): Job | null {
		const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id);
		return row === null ? null : decodeJob(row);
	}

	private writeJob(id: string, patch: JobPatch, status: JobStatus | null): void {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (status !== null) {
			sets.push("status = ?");
			values.push(status);
		}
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
		if (patch.deletedAt !== undefined) {
			sets.push("deleted_at = ?");
			values.push(patch.deletedAt);
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	updateJob(id: string, patch: JobPatch): void {
		this.writeJob(id, patch, null);
	}

	// The guarded writer of a job's status: a job that reached a terminal status never leaves it, so a late collect, cancel, or retry cannot resurrect it. The store is synchronous, so the read and the write cannot interleave. The other status writers are claimNext, which states its own precondition in its WHERE clause, and markJobDeleted, which reclaims a job that can still run and leaves a terminal row's status alone.
	moveJob(id: string, status: JobStatus, patch: JobPatch = {}): boolean {
		const job = this.getJob(id);
		if (job === null || isTerminalJobStatus(job.status)) return false;
		this.writeJob(id, patch, status);
		return true;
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

	// Claiming the next job cannot be a moveJob call: it also requires the row to be queued and not deleted, and it folds the admission timestamps into the same statement, so this raw transition repeats the guard in its WHERE clause.
	claimNext(): Job | null {
		const tx = this.db.transaction((): string | null => {
			const row = this.db
				.query(
					"SELECT id FROM jobs WHERE status = 'queued' AND deleted_at IS NULL ORDER BY position ASC, id ASC LIMIT 1",
				)
				.get();
			if (row === null) return null;
			const id = decodeJobId(row);
			const now = nowIso();
			const result = this.db
				.query(
					"UPDATE jobs SET status = 'running', admitted_at = COALESCE(admitted_at, ?), started_at = ? WHERE id = ? AND status = 'queued' AND deleted_at IS NULL",
				)
				.run(now, now, id);
			if (Number(result.changes) === 0) return null;
			return id;
		});
		const id = tx();
		return id === null ? null : this.getJob(id);
	}

	// A queued or interrupted job is cancelled outright; a running job is cancelled by the dispatcher, which owns its in-flight work and settles it once the adapter stops.
	cancel(id: string): boolean {
		const job = this.getJob(id);
		if (job === null || job.status === "running") return false;
		return this.moveJob(id, "cancelled", { finishedAt: nowIso() });
	}

	depth(): number {
		const row = this.db
			.query("SELECT COUNT(*) AS count FROM jobs WHERE status = 'queued'")
			.get();
		return decodeJobCount(row);
	}

	// Every row the previous process left running is interrupted at boot through the guarded writer, so a row that reached a terminal status in between keeps its outcome.
	markRunningJobsInterrupted(): number {
		const tx = this.db.transaction((): number => {
			const now = nowIso();
			let changed = 0;
			for (const job of this.listJobs({ status: "running" })) {
				if (this.moveJob(job.id, "interrupted", { finishedAt: now })) changed += 1;
			}
			return changed;
		});
		return tx();
	}

	// Deletion is a job-lifecycle rule, so the marker, the reclaim of a job that can still run, and the drop of the request it carried land in one write: no crash can leave a queued, running, or interrupted job that the dispatcher would still run, and a deleted job retains neither its prompt nor its staged-input references.
	markJobDeleted(id: string): Job | null {
		const tx = this.db.transaction((): Job | null => {
			const job = this.getJob(id);
			if (job === null) return null;
			const now = nowIso();
			const reclaim = !isTerminalJobStatus(job.status);
			this.writeJob(
				id,
				{
					deletedAt: job.deletedAt ?? now,
					params: {},
					outputId: null,
					remoteId: null,
					...(reclaim ? { error: null, finishedAt: now } : {}),
				},
				reclaim ? "cancelled" : null,
			);
			return this.getJob(id);
		});
		return tx();
	}

	upsertOutput(input: OutputInput): Output {
		const tx = this.db.transaction((): Output => {
			if (input.jobId !== null) {
				const existing = this.db
					.query(
						"SELECT id FROM outputs WHERE job_id = ? AND filename = ? ORDER BY id DESC LIMIT 1",
					)
					.get(input.jobId, input.filename);
				if (existing !== null) {
					const id = decodeOutputId(existing);
					this.db
						.query(
							`UPDATE outputs
							 SET owner_user_id = ?, model = ?, mime = ?, size_bytes = ?, state = ?, local_path = ?
							 WHERE id = ?`,
						)
						.run(
							input.ownerUserId,
							input.model,
							input.mime,
							input.sizeBytes,
							input.state,
							input.localPath,
							id,
						);
					const output = this.getOutput(id);
					if (output === null) throw new Error("failed to read updated output");
					return output;
				}
			}
			const result = this.db
				.query(
					`INSERT INTO outputs (job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
					input.createdAt,
				);
			const output = this.getOutput(Number(result.lastInsertRowid));
			if (output === null) throw new Error("failed to read created output");
			return output;
		});
		return tx();
	}

	markOutputAvailable(id: number): Output | null {
		const result = this.db
			.query("UPDATE outputs SET state = 'available' WHERE id = ?")
			.run(id);
		if (Number(result.changes) === 0) return null;
		return this.getOutput(id);
	}

	// The loss is a fact about the stored file, not about the render: the job keeps the outcome it reached, so a video whose bytes disappeared cannot reopen as an interrupted job and be rendered again.
	markOutputLost(id: number): Output | null {
		const result = this.db.query("UPDATE outputs SET state = 'lost' WHERE id = ?").run(id);
		if (Number(result.changes) === 0) return null;
		return this.getOutput(id);
	}

	getOutput(id: number): Output | null {
		const row = this.db.query("SELECT * FROM outputs WHERE id = ?").get(id);
		return row === null ? null : decodeOutput(row);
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
			.all(...values);
		return rows.map(decodeOutput);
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
			.get(Number(result.lastInsertRowid));
		if (row === null) throw new Error("failed to read created activity");
		return decodeActivity(row);
	}

	recentActivity(limit = 100): Activity[] {
		const rows = this.db
			.query("SELECT * FROM activity ORDER BY ts DESC, id DESC LIMIT ?")
			.all(limit);
		return rows.map(decodeActivity);
	}

	lastActivityPerUser(): Map<number, string> {
		const rows = this.db
			.query(
				"SELECT user_id, MAX(ts) AS ts FROM activity WHERE user_id IS NOT NULL GROUP BY user_id",
			)
			.all();
		const result = new Map<number, string>();
		for (const row of rows) {
			const entry = decodeLastActivity(row);
			result.set(entry.userId, entry.ts);
		}
		return result;
	}

	getKv(key: string): string | null {
		const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key);
		return row === null ? null : decodeKvValue(row);
	}

	setKv(key: string, value: string): void {
		this.db
			.query(
				"INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}
}
