import { MAX_STAGED_INPUT_BYTES, MAX_TELA_MEDIA_TYPE_CHARS } from "./constants.ts";
import { newId } from "./ids.ts";
import { isRecord } from "./models/support.ts";
import {
	STAGED_INPUT_TARGETS,
	hasControlCharacters,
	targetTakesList,
	type StagedInputDraft,
	type StagedInputTarget,
} from "./tela-request.ts";
import { isTerminalJobStatus, type Job } from "./types.ts";

// A staged input is an opaque reference the control plane issues; `ref` keys this process's staged bytes and no caller ever chooses it.
export interface StagedInputRecord {
	index: number;
	// Null marks a value the client sent as a bare string, which restores the target's own string value.
	position: number | null;
	ref: string;
	mime: string;
	target: StagedInputTarget;
	ownerUserId: number;
}

export class StagedInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = new.target.name;
	}
}

// The staged media bytes live in this process's memory only, keyed by the reference that names them, so nothing a client uploads reaches the control plane's disk and a restart clears them with the jobs that referenced them.
export interface StagedInputBytes {
	store(ref: string, bytes: Uint8Array): void;
	// Null answers for a reference this process holds no bytes for, which is what a job whose media was already released reads.
	read(ref: string): Uint8Array | null;
	// The size the byte budget counts, so accounting for a user's held media reads no bytes it does not serve.
	sizeOf(ref: string): number | null;
	release(ref: string): void;
}

export function createStagedInputBytes(): StagedInputBytes {
	const held = new Map<string, Uint8Array>();
	return {
		store(ref, bytes) {
			held.set(ref, bytes);
		},
		read(ref) {
			return held.get(ref) ?? null;
		},
		sizeOf(ref) {
			return held.get(ref)?.byteLength ?? null;
		},
		release(ref) {
			held.delete(ref);
		},
	};
}

// Staging holds every draft under its own reference or refuses the whole submission on the byte cap, which is the only way holding bytes in memory can fail.
export type StagingResult =
	| { kind: "staged"; inputs: StagedInputRecord[] }
	| { kind: "over-cap"; description: string };

// The job store is the only record of which staged bytes a job references, so releasing the bytes also clears those references through this port.
export type StagedInputParamsWriter = (jobId: string, params: Record<string, unknown>) => void;

export interface StagedInputJobStore {
	updateJob(id: string, patch: { params: Record<string, unknown> }): void;
}

// The one place a job's released references are written, so a change to how params reaches the store reaches every caller.
export function stagedInputParamsWriter(store: StagedInputJobStore): StagedInputParamsWriter {
	return (jobId, params) => store.updateJob(jobId, { params });
}

function isStagedInputTarget(value: unknown): value is StagedInputTarget {
	return typeof value === "string" && STAGED_INPUT_TARGETS.some((target) => target === value);
}

// A job stored before positions were recorded omits the field; normalization below gives it its rank within the target group ordered by index, and null for a single-value target, which carries no position.
interface StagedInputRow {
	index: number;
	position: number | null | undefined;
	ref: string;
	mime: string;
	target: StagedInputTarget;
}

export function parseStagedInputs(value: unknown, ownerUserId: number): StagedInputRecord[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new StagedInputError("tela params.inputs is not an array");
	const rows: StagedInputRow[] = [];
	const seenIndexes = new Set<number>();
	const seenRefs = new Set<string>();
	const seenSingles = new Set<StagedInputTarget>();
	for (const [entryIndex, entry] of value.entries()) {
		if (!isRecord(entry)) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}] is not an object`);
		}
		const index = entry.index;
		const ref = entry.ref;
		const mime = entry.mime;
		const target = entry.target;
		const recordOwner = entry.ownerUserId;
		const rawPosition = entry.position;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].index is invalid`);
		}
		if (seenIndexes.has(index)) {
			throw new StagedInputError(`tela params.inputs has duplicate index ${index}`);
		}
		let inputPosition: number | null | undefined;
		if (rawPosition === undefined) {
			inputPosition = undefined;
		} else if (rawPosition === null) {
			inputPosition = null;
		} else if (typeof rawPosition === "number" && Number.isInteger(rawPosition) && rawPosition >= 0) {
			inputPosition = rawPosition;
		} else {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].position is invalid`);
		}
		if (typeof ref !== "string" || ref.length === 0) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].ref is invalid`);
		}
		if (seenRefs.has(ref)) {
			throw new StagedInputError(`tela params.inputs has duplicate ref ${ref}`);
		}
		if (typeof mime !== "string" || mime.length === 0) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].mime is invalid`);
		}
		// The staged mime becomes the data: prefix replayed to the engine and rides in every job view, so the reader establishes the bounds the writer applies to it instead of trusting the stored row.
		if (mime.length > MAX_TELA_MEDIA_TYPE_CHARS) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].mime is too long`);
		}
		if (hasControlCharacters(mime)) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].mime carries a control character`);
		}
		if (!isStagedInputTarget(target)) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].target is invalid`);
		}
		if (typeof recordOwner !== "number" || !Number.isInteger(recordOwner)) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].ownerUserId is invalid`);
		}
		if (recordOwner !== ownerUserId) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}] is staged for another owner`);
		}
		if (!targetTakesList(target)) {
			if (typeof inputPosition === "number") {
				throw new StagedInputError(`tela params.inputs has a position on single-value target ${target}`);
			}
			if (seenSingles.has(target)) {
				throw new StagedInputError(`tela params.inputs has duplicate target ${target}`);
			}
			seenSingles.add(target);
		}
		seenIndexes.add(index);
		seenRefs.add(ref);
		rows.push({ index, position: inputPosition, ref, mime, target });
	}
	const groups = new Map<StagedInputTarget, StagedInputRow[]>();
	for (const row of rows) {
		const group = groups.get(row.target) ?? [];
		group.push(row);
		groups.set(row.target, group);
	}
	const inputsByRow = new Map<StagedInputRow, StagedInputRecord>();
	for (const [target, group] of groups) {
		const ordered = [...group].sort((left, right) => left.index - right.index);
		const normalized = ordered.map((row, rank) => ({
			row,
			position: row.position === undefined ? (targetTakesList(target) ? rank : null) : row.position,
		}));
		const hasNull = normalized.some((entry) => entry.position === null);
		const hasNumberedPosition = normalized.some((entry) => entry.position !== null);
		if (hasNull && hasNumberedPosition) {
			throw new StagedInputError(`tela params.inputs mixes a null position with a numbered one for ${target}`);
		}
		const seenPositions = new Set<number | null>();
		for (const { row, position } of normalized) {
			if (seenPositions.has(position)) {
				throw new StagedInputError(`tela params.inputs has duplicate position ${String(position)} for ${target}`);
			}
			seenPositions.add(position);
			inputsByRow.set(row, {
				index: row.index,
				position,
				ref: row.ref,
				mime: row.mime,
				target,
				ownerUserId,
			});
		}
	}
	return rows.map((row) => {
		const record = inputsByRow.get(row);
		if (record === undefined) throw new StagedInputError("tela params.inputs row was not normalized");
		return record;
	});
}

// The bytes one user already holds: staging is the only thing that holds staged bytes, so the references its live jobs still name are the whole of that user's staged footprint.
function stagedInputTotalBytes(
	bytes: StagedInputBytes,
	jobs: readonly Job[],
	ownerUserId: number,
): number {
	let total = 0;
	for (const job of jobs) {
		if (job.ownerUserId !== ownerUserId) continue;
		if (!retainsStagedInputs(job)) continue;
		for (const record of stagedRecordsOf(job)) total += bytes.sizeOf(record.ref) ?? 0;
	}
	return total;
}

export function stageInputs(
	bytes: StagedInputBytes,
	ownerUserId: number,
	drafts: readonly StagedInputDraft[],
	jobs: readonly Job[],
): StagingResult {
	const incomingBytes = drafts.reduce((total, draft) => total + draft.bytes.length, 0);
	if (incomingBytes > 0) {
		const heldBytes = stagedInputTotalBytes(bytes, jobs, ownerUserId);
		if (heldBytes + incomingBytes > MAX_STAGED_INPUT_BYTES) {
			return {
				kind: "over-cap",
				description: `staged inputs would exceed the ${MAX_STAGED_INPUT_BYTES / (1024 * 1024)} MiB one user may hold`,
			};
		}
	}
	const staged: StagedInputRecord[] = [];
	for (const draft of drafts) {
		const ref = newId();
		bytes.store(ref, draft.bytes);
		staged.push({
			index: draft.index,
			position: draft.position,
			ref,
			mime: draft.mime,
			target: draft.target,
			ownerUserId,
		});
	}
	return { kind: "staged", inputs: staged };
}

// The one staged-input lifecycle rule: a job keeps its staged inputs until it is permanently finished or the client deleted it.
function retainsStagedInputs(job: Job): boolean {
	if (job.deletedAt !== null) return false;
	return !isTerminalJobStatus(job.status);
}

function stagedRecordsOf(job: Job): StagedInputRecord[] {
	try {
		return parseStagedInputs(job.params.inputs, job.ownerUserId);
	} catch (error) {
		if (!(error instanceof StagedInputError)) throw error;
		return [];
	}
}

function paramsWithoutInputs(params: Record<string, unknown>): Record<string, unknown> {
	const rest: Record<string, unknown> = { ...params };
	delete rest.inputs;
	return rest;
}

// Releasing the bytes and clearing the references that named them is one operation: a job left naming a released reference would later read bytes the cleanup step itself dropped.
function discardStagedInputs(bytes: StagedInputBytes, job: Job, saveParams: StagedInputParamsWriter): void {
	if (retainsStagedInputs(job)) return;
	for (const record of stagedRecordsOf(job)) bytes.release(record.ref);
	if (job.params.inputs !== undefined) saveParams(job.id, paramsWithoutInputs(job.params));
}

// Both the routes and the dispatcher release a settled job's staged inputs through this closure, so the store wiring lives here once.
export function createStagedInputDiscarder(
	bytes: StagedInputBytes,
	store: StagedInputJobStore,
): (job: Job) => void {
	return (job) => discardStagedInputs(bytes, job, stagedInputParamsWriter(store));
}
