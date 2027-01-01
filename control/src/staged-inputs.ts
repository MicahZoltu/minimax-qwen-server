import { join, relative, resolve, sep } from "node:path";
import { MAX_STAGED_INPUT_BYTES, MAX_TELA_MEDIA_TYPE_CHARS } from "./constants.ts";
import { newId } from "./ids.ts";
import { describeFileSystemError, isFileSystemError, isRecord } from "./models/support.ts";
import { confinePath } from "./path-guard.ts";
import {
	STAGED_INPUT_TARGETS,
	hasControlCharacters,
	targetTakesList,
	type StagedInputDraft,
	type StagedInputTarget,
} from "./tela-request.ts";
import { isTerminalJobStatus, type Job } from "./types.ts";

// A staged input is an opaque reference the control plane issues; `ref` names one file directly under the inputs root and no caller ever chooses it.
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

// A staging failure answers the caller with a fixed `description` and keeps the reason staging failed in `detail`, which only the log line that reports the failure reads: the filesystem's own error, which names where the control plane keeps its media, this module's refusal of a reference it will not write, or the rollback's own failure to remove something this request may have left under the inputs root.
export type StagingResult =
	| { kind: "staged"; inputs: StagedInputRecord[] }
	| { kind: "over-cap"; description: string }
	| { kind: "failed"; description: string; detail: string };

export type StagedInputDiscard = { kind: "discarded" } | { kind: "failed"; description: string };

export type StagedInputFileResult = { kind: "ok" } | { kind: "failed"; description: string };

// The staged-input lifecycle performs only these file operations, so the module states the port it needs instead of borrowing the web layer's file access.
export interface StagedInputFiles {
	writeFile(path: string, bytes: Uint8Array): Promise<StagedInputFileResult>;
	removeTree(path: string): Promise<StagedInputFileResult>;
	// The leaf throws the platform's errno when the root is absent or cannot be listed, never answering an empty listing, so a caller that tolerates an absent root branches on that errno from the listing itself.
	listFiles(root: string): string[];
	fileSize(path: string): number | null;
}

// The job row is the only record of which staged files a job references, so releasing the files also clears those references through this port.
export type StagedInputParamsWriter = (jobId: string, params: Record<string, unknown>) => void;

export interface StagedInputJobStore {
	updateJob(id: string, patch: { params: Record<string, unknown> }): void;
}

// The one place a job's released references are persisted, so a change to how params reaches the store reaches every caller.
export function stagedInputParamsWriter(store: StagedInputJobStore): StagedInputParamsWriter {
	return (jobId, params) => store.updateJob(jobId, { params });
}

function isStagedInputTarget(value: unknown): value is StagedInputTarget {
	return typeof value === "string" && STAGED_INPUT_TARGETS.some((target) => target === value);
}

const STAGED_REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isStagedRef(ref: string): boolean {
	return STAGED_REF_NAME.test(ref);
}

// The inputs root layout is private to this module: a reference resolves to one file directly under the root, so a nested or absolute reference is refused rather than resolved.
function stagedInputPath(inputsRoot: string, ref: string): string | null {
	if (!isStagedRef(ref)) return null;
	return confinePath(inputsRoot, join(inputsRoot, ref));
}

// A row stored before positions were recorded omits the field; normalization below gives it its rank within the target group ordered by index, and null for a single-value target, which carries no position.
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
		if (!isStagedRef(ref)) {
			throw new StagedInputError(`tela params.inputs[${entryIndex}].ref is not a single file name`);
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

export function resolveStagedInputPath(inputsRoot: string, record: StagedInputRecord): string | null {
	return stagedInputPath(inputsRoot, record.ref);
}

// The bytes one user already holds: staging is the only thing that writes to the inputs directory, so the files its live jobs still reference are the whole of that user's staged footprint.
function stagedInputTotalBytes(
	files: StagedInputFiles,
	inputsRoot: string,
	jobs: readonly Job[],
	ownerUserId: number,
): number {
	let total = 0;
	for (const job of jobs) {
		if (job.ownerUserId !== ownerUserId) continue;
		if (!retainsStagedInputs(job)) continue;
		for (const record of stagedRecordsOf(job)) {
			const path = stagedInputPath(inputsRoot, record.ref);
			if (path === null) continue;
			total += files.fileSize(path) ?? 0;
		}
	}
	return total;
}

// The routes compose these descriptions after their own prefix, so each names only what the refusal leaves behind, and a submission carrying several inputs reads no differently from one carrying a single input.
const STAGING_FAILED = "nothing was stored";
// A rollback that failed leaves it unsettled whether anything this request wrote is still under the inputs root, so the caller is not told nothing was stored.
const STAGING_CLEANUP_FAILED = "something this request may have left under the inputs root could not be removed";

export async function stageInputs(
	files: StagedInputFiles,
	inputsRoot: string,
	ownerUserId: number,
	drafts: readonly StagedInputDraft[],
	jobs: readonly Job[],
): Promise<StagingResult> {
	const incomingBytes = drafts.reduce((total, draft) => total + draft.bytes.length, 0);
	if (incomingBytes > 0) {
		const heldBytes = stagedInputTotalBytes(files, inputsRoot, jobs, ownerUserId);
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
		const path = stagedInputPath(inputsRoot, ref);
		if (path === null) {
			const discard = await removeStagedFiles(files, inputsRoot, staged);
			return stagingFailure("staged input reference is outside the inputs directory", discard);
		}
		const record: StagedInputRecord = {
			index: draft.index,
			position: draft.position,
			ref,
			mime: draft.mime,
			target: draft.target,
			ownerUserId,
		};
		const written = await files.writeFile(path, draft.bytes);
		if (written.kind === "failed") {
			// The leaf opens the file before the bytes go down, so a failed write can leave a partial file under the inputs root that only the rollback removes.
			const discard = await removeStagedFiles(files, inputsRoot, [...staged, record]);
			return stagingFailure(written.description, discard);
		}
		staged.push(record);
	}
	return { kind: "staged", inputs: staged };
}

async function removeStagedFiles(
	files: StagedInputFiles,
	inputsRoot: string,
	records: readonly StagedInputRecord[],
): Promise<StagedInputDiscard> {
	for (const record of records) {
		const path = stagedInputPath(inputsRoot, record.ref);
		if (path === null) continue;
		const removed = await files.removeTree(path);
		if (removed.kind === "failed") return { kind: "failed", description: removed.description };
	}
	return { kind: "discarded" };
}

// The rollback's own outcome belongs to the failure, so a file the rollback could not remove reaches the log line beside the reason staging failed instead of being discarded.
function stagingFailure(detail: string, discard: StagedInputDiscard): Extract<StagingResult, { kind: "failed" }> {
	if (discard.kind === "discarded") return { kind: "failed", description: STAGING_FAILED, detail };
	return {
		kind: "failed",
		description: STAGING_CLEANUP_FAILED,
		detail: `${detail}; removing the staged files failed: ${discard.description}`,
	};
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

// Removing the files and clearing the references that named them is one operation: a job left naming a released reference would later read a file the cleanup step itself deleted.
async function discardStagedInputs(
	files: StagedInputFiles,
	inputsRoot: string,
	job: Job,
	saveParams: StagedInputParamsWriter,
): Promise<StagedInputDiscard> {
	if (retainsStagedInputs(job)) return { kind: "discarded" };
	const records = stagedRecordsOf(job);
	const result = await removeStagedFiles(files, inputsRoot, records);
	if (job.params.inputs !== undefined) saveParams(job.id, paramsWithoutInputs(job.params));
	return result;
}

// Both the routes and the dispatcher release a settled job's staged inputs through this closure, so the store wiring lives here once.
export function createStagedInputDiscarder(
	files: StagedInputFiles,
	inputsRoot: string,
	store: StagedInputJobStore,
): (job: Job) => Promise<StagedInputDiscard> {
	return (job) => discardStagedInputs(files, inputsRoot, job, stagedInputParamsWriter(store));
}

export async function pruneUnreferencedStagedInputs(
	files: StagedInputFiles,
	inputsRoot: string,
	jobs: readonly Job[],
	saveParams: StagedInputParamsWriter,
): Promise<StagedInputDiscard> {
	const root = resolve(inputsRoot);
	const keep = new Set<string>();
	for (const job of jobs) {
		if (!retainsStagedInputs(job)) continue;
		for (const record of stagedRecordsOf(job)) {
			const path = stagedInputPath(inputsRoot, record.ref);
			if (path !== null) keep.add(path);
		}
	}
	// A deployment that has staged nothing has no inputs directory yet, which the listing reports as an absent root rather than as an empty directory; any other errno is a root this process may not list, and the prune reports that as a failure instead of ending the boot that called it.
	let listing: string[] = [];
	let listingFailure: string | null = null;
	try {
		listing = files.listFiles(inputsRoot);
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		if (error.code !== "ENOENT") listingFailure = `the staged inputs directory ${inputsRoot} could not be listed: ${describeFileSystemError(error)}`;
	}
	const candidates = new Set<string>();
	for (const file of listing) {
		const rel = relative(root, resolve(file));
		// Only the files the inputs root holds directly are staged inputs; a nested entry is not something this module ever wrote and is left alone.
		if (rel.length === 0 || rel.startsWith("..") || rel.includes(sep)) continue;
		const path = stagedInputPath(inputsRoot, rel);
		if (path !== null) candidates.add(path);
	}
	let result: StagedInputDiscard = { kind: "discarded" };
	if (listingFailure !== null) result = { kind: "failed", description: listingFailure };
	for (const candidate of candidates) {
		if (keep.has(candidate)) continue;
		const removed = await files.removeTree(candidate);
		if (removed.kind === "failed") {
			result = { kind: "failed", description: removed.description };
			break;
		}
	}
	// The pruned files belonged to released jobs, so the references that named them are cleared in the same pass.
	for (const job of jobs) {
		if (retainsStagedInputs(job) || job.params.inputs === undefined) continue;
		saveParams(job.id, paramsWithoutInputs(job.params));
	}
	return result;
}
