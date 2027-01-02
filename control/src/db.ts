import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { MODEL_IDS, type ModelId } from "./model-identity.ts";
import { migrate } from "./migrations.ts";
import type { Output, OutputFilter, OutputState } from "./types.ts";

type BindValue = string | number | bigint | boolean | null | Uint8Array;

type Row = Record<string, unknown>;

const OUTPUT_STATES: readonly OutputState[] = ["copying", "available", "lost"];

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

function decodeOutputId(value: unknown): number {
	const row = requireRow(value, "outputs");
	return requireInteger(row, "outputs", "id");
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
}
