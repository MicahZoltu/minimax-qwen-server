import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Job, Partition, Run, RunStatus } from "./types.ts";

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  arm_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  partition TEXT NOT NULL,
  run_index INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  vram_peak_mb INTEGER,
  load_ms INTEGER,
  output_path TEXT,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(arm_id, case_id, run_index)
);
CREATE TABLE IF NOT EXISTS job_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  stream TEXT NOT NULL,
  line TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
  client_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  locked_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_logs_job_id ON job_logs (job_id, id);
CREATE INDEX IF NOT EXISTS idx_runs_lookup ON runs (arm_id, case_id, run_index);
`;

export interface JobLogLine {
	stream: string;
	line: string;
	ts: string;
}

interface JobRow {
	id: string;
	kind: string;
	status: string;
	params: string;
	error: string | null;
	started_at: string | null;
	finished_at: string | null;
	created_at: string;
}

interface RunRow {
	id: number;
	arm_id: string;
	case_id: string;
	partition: string;
	run_index: number;
	seed: number;
	status: string;
	duration_ms: number | null;
	vram_peak_mb: number | null;
	load_ms: number | null;
	output_path: string | null;
	error: string | null;
	started_at: string | null;
	finished_at: string | null;
}

interface LogRow {
	id: number;
	stream: string;
	line: string;
	ts: string;
}

interface LogRowAll extends LogRow {
	job_id: string;
}

export interface JobLogLineAll extends JobLogLine {
	jobId: string;
}

interface SessionRow {
	expires_at: string;
}

interface AttemptRow {
	count: number;
	locked_until: string | null;
}

type BindValue = string | number | bigint | boolean | null | Uint8Array;

export function nowIso(): string {
	return new Date().toISOString();
}

function jobFromRow(row: JobRow): Job {
	return {
		id: row.id,
		kind: row.kind as Job["kind"],
		status: row.status as Job["status"],
		params: JSON.parse(row.params) as Record<string, unknown>,
		error: row.error,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		createdAt: row.created_at,
	};
}

function runFromRow(row: RunRow): Run {
	return {
		id: row.id,
		armId: row.arm_id,
		caseId: row.case_id,
		partition: row.partition as Partition,
		runIndex: row.run_index,
		seed: row.seed,
		status: row.status as RunStatus,
		durationMs: row.duration_ms,
		vramPeakMb: row.vram_peak_mb,
		loadMs: row.load_ms,
		outputPath: row.output_path,
		error: row.error,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
	};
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
		db.exec(MIGRATIONS);
		return new Store(db);
	}

	close(): void {
		this.db.close();
	}

	createJob(job: Job): void {
		this.db
			.query("INSERT INTO jobs (id, kind, status, params, error, started_at, finished_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
			.run(job.id, job.kind, job.status, JSON.stringify(job.params), job.error, job.startedAt, job.finishedAt, job.createdAt);
	}

	updateJob(id: string, patch: Partial<Job>): void {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (patch.kind !== undefined) {
			sets.push("kind = ?");
			values.push(patch.kind);
		}
		if (patch.status !== undefined) {
			sets.push("status = ?");
			values.push(patch.status);
		}
		if (patch.params !== undefined) {
			sets.push("params = ?");
			values.push(JSON.stringify(patch.params));
		}
		if (patch.error !== undefined) {
			sets.push("error = ?");
			values.push(patch.error);
		}
		if (patch.startedAt !== undefined) {
			sets.push("started_at = ?");
			values.push(patch.startedAt);
		}
		if (patch.finishedAt !== undefined) {
			sets.push("finished_at = ?");
			values.push(patch.finishedAt);
		}
		if (patch.createdAt !== undefined) {
			sets.push("created_at = ?");
			values.push(patch.createdAt);
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	getJob(id: string): Job | null {
		const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | null;
		return row === null ? null : jobFromRow(row);
	}

	listJobs(limit = 100): Job[] {
		const rows = this.db.query("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit) as JobRow[];
		return rows.map(jobFromRow);
	}

	markRunningInterrupted(): number {
		const result = this.db
			.query("UPDATE jobs SET status = 'interrupted', finished_at = ? WHERE status IN ('running', 'queued')")
			.run(nowIso());
		return Number(result.changes);
	}

	appendJobLog(jobId: string, stream: string, line: string): void {
		this.db.query("INSERT INTO job_logs (job_id, ts, stream, line) VALUES (?, ?, ?, ?)").run(jobId, nowIso(), stream, line);
	}

	getJobLogs(jobId: string, offset: number, limit = 500): { lines: JobLogLine[]; nextOffset: number } {
		const rows = this.db
			.query("SELECT id, stream, line, ts FROM job_logs WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT ?")
			.all(jobId, offset, limit) as LogRow[];
		const lines = rows.map((row) => ({ stream: row.stream, line: row.line, ts: row.ts }));
		const last = rows.at(-1);
		return { lines, nextOffset: last === undefined ? offset : last.id };
	}

	getJobLogsAll(offset: number, limit = 500): { lines: JobLogLineAll[]; nextOffset: number } {
		const rows = this.db
			.query("SELECT id, job_id, stream, line, ts FROM job_logs WHERE id > ? ORDER BY id ASC LIMIT ?")
			.all(offset, limit) as LogRowAll[];
		const lines = rows.map((row) => ({ jobId: row.job_id, stream: row.stream, line: row.line, ts: row.ts }));
		const last = rows.at(-1);
		return { lines, nextOffset: last === undefined ? offset : last.id };
	}

	createRun(run: Omit<Run, "id">): number {
		const result = this.db
			.query(
				`INSERT INTO runs (arm_id, case_id, partition, run_index, seed, status, duration_ms, vram_peak_mb, load_ms, output_path, error, started_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.armId,
				run.caseId,
				run.partition,
				run.runIndex,
				run.seed,
				run.status,
				run.durationMs,
				run.vramPeakMb,
				run.loadMs,
				run.outputPath,
				run.error,
				run.startedAt,
				run.finishedAt,
			);
		return Number(result.lastInsertRowid);
	}

	updateRun(id: number, patch: Partial<Run>): void {
		const sets: string[] = [];
		const values: BindValue[] = [];
		if (patch.armId !== undefined) {
			sets.push("arm_id = ?");
			values.push(patch.armId);
		}
		if (patch.caseId !== undefined) {
			sets.push("case_id = ?");
			values.push(patch.caseId);
		}
		if (patch.partition !== undefined) {
			sets.push("partition = ?");
			values.push(patch.partition);
		}
		if (patch.runIndex !== undefined) {
			sets.push("run_index = ?");
			values.push(patch.runIndex);
		}
		if (patch.seed !== undefined) {
			sets.push("seed = ?");
			values.push(patch.seed);
		}
		if (patch.status !== undefined) {
			sets.push("status = ?");
			values.push(patch.status);
		}
		if (patch.durationMs !== undefined) {
			sets.push("duration_ms = ?");
			values.push(patch.durationMs);
		}
		if (patch.vramPeakMb !== undefined) {
			sets.push("vram_peak_mb = ?");
			values.push(patch.vramPeakMb);
		}
		if (patch.loadMs !== undefined) {
			sets.push("load_ms = ?");
			values.push(patch.loadMs);
		}
		if (patch.outputPath !== undefined) {
			sets.push("output_path = ?");
			values.push(patch.outputPath);
		}
		if (patch.error !== undefined) {
			sets.push("error = ?");
			values.push(patch.error);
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
		this.db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	getRun(id: number): Run | null {
		const row = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
		return row === null ? null : runFromRow(row);
	}

	listRuns(filter: { armId?: string; caseId?: string; partition?: string }): Run[] {
		const clauses: string[] = [];
		const values: BindValue[] = [];
		if (filter.armId !== undefined) {
			clauses.push("arm_id = ?");
			values.push(filter.armId);
		}
		if (filter.caseId !== undefined) {
			clauses.push("case_id = ?");
			values.push(filter.caseId);
		}
		if (filter.partition !== undefined) {
			clauses.push("partition = ?");
			values.push(filter.partition);
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db.query(`SELECT * FROM runs${where} ORDER BY id ASC`).all(...values) as RunRow[];
		return rows.map(runFromRow);
	}

	findRun(armId: string, caseId: string, runIndex: number): Run | null {
		const row = this.db
			.query("SELECT * FROM runs WHERE arm_id = ? AND case_id = ? AND run_index = ?")
			.get(armId, caseId, runIndex) as RunRow | null;
		return row === null ? null : runFromRow(row);
	}

	markRunningRunsInterrupted(): number {
		const result = this.db
			.query("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status IN ('running', 'queued')")
			.run(nowIso());
		return Number(result.changes);
	}

	getKv(key: string): string | null {
		const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
		return row === null ? null : row.value;
	}

	setKv(key: string, value: string): void {
		this.db
			.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	createSession(tokenHash: string, expiresAt: string): void {
		this.db
			.query("INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)")
			.run(tokenHash, expiresAt, nowIso());
	}

	getSession(tokenHash: string): { expiresAt: string } | null {
		const row = this.db.query("SELECT expires_at FROM sessions WHERE token_hash = ?").get(tokenHash) as SessionRow | null;
		return row === null ? null : { expiresAt: row.expires_at };
	}

	deleteSession(tokenHash: string): void {
		this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
	}

	deleteExpiredSessions(now: string): void {
		this.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
	}

	getLoginAttempts(clientKey: string): { count: number; lockedUntil: string | null } {
		const row = this.db
			.query("SELECT count, locked_until FROM login_attempts WHERE client_key = ?")
			.get(clientKey) as AttemptRow | null;
		return { count: row === null ? 0 : row.count, lockedUntil: row === null ? null : row.locked_until };
	}

	recordLoginFailure(clientKey: string, max: number, lockoutMinutes: number): void {
		const now = Date.now();
		const existing = this.getLoginAttempts(clientKey);
		let count = existing.count;
		if (existing.lockedUntil !== null && Date.parse(existing.lockedUntil) <= now) count = 0;
		count += 1;
		const lockedUntil = count >= max ? new Date(now + lockoutMinutes * 60_000).toISOString() : null;
		this.db
			.query(
				"INSERT INTO login_attempts (client_key, count, locked_until) VALUES (?, ?, ?) ON CONFLICT(client_key) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until",
			)
			.run(clientKey, count, lockedUntil);
	}

	clearLoginFailures(clientKey: string): void {
		this.db.query("DELETE FROM login_attempts WHERE client_key = ?").run(clientKey);
	}
}
