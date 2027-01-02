import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { readBoundedBody, type BoundedRead, type ReadDeadline } from "../bounded-body.ts";
import type { LogFields } from "../logger.ts";
import { redactText, scrubEngineApiKey } from "../redaction.ts";
import type { AdapterContext, Job, ModelId, OutputRef, OutputState } from "../types.ts";

export interface OutputRecordInput {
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

export interface OutputRecorder {
	record(input: OutputRecordInput): OutputRef;
}

export interface FetchRequest {
	fetch: typeof fetch;
	signal: AbortSignal;
	timeoutMs: number;
}

export interface AdapterErrorOptions {
	status?: number | null;
	retryable?: boolean;
	cause?: unknown;
}

export class AdapterError extends Error {
	readonly status: number | null;
	readonly retryable: boolean;

	constructor(message: string, options: AdapterErrorOptions = {}) {
		super(message, { cause: options.cause });
		this.name = new.target.name;
		this.status = options.status ?? null;
		this.retryable = options.retryable ?? false;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

export function adapterError(message: string, status: number): AdapterError {
	return new AdapterError(message, { status, retryable: isRetryableStatus(status) });
}

export const MAX_ENGINE_RESPONSE_EXCERPT_CHARS = 300;

// The refusal body is read to this bound and dropped above it, so a large engine error page cannot be buffered whole.
const MAX_ENGINE_RESPONSE_BODY_BYTES = 4096;

// A refusal is classified from its status alone and its excerpt is best-effort, so an engine that stalls mid-body gives up its excerpt instead of holding the request and its dispatcher slot until the fetch timeout.
const MAX_ENGINE_RESPONSE_EXCERPT_READ_MS = 2_000;

// The excerpt bound is a duration on the caller's clock rather than on a clock of this module's own, so the read is measured on the same time as the rest of the app and a test can supply a deadline that is already due instead of waiting out the bound.
export function engineExcerptDeadline(now: () => number): ReadDeadline {
	return { at: now() + MAX_ENGINE_RESPONSE_EXCERPT_READ_MS, now };
}

export function requireOkResponse(res: Response, operation: string): void {
	if (!res.ok) throw adapterError(`${operation} failed: ${res.status}`, res.status);
}

// The engine's error shape is not a contract the control plane owns, so the refusal excerpt is the flat response body; redaction runs before the cap because a secret-shaped value ending at the cap boundary would otherwise be cut and escape the scrubber, and the deployment's own engine API key is scrubbed by value because the engine can echo it with no key naming it a secret.
function engineResponseExcerpt(raw: string, engineApiKey: string | null): string {
	const excerpt = scrubEngineApiKey(redactText(raw), engineApiKey).replace(/\s+/g, " ").trim();
	if (excerpt.length <= MAX_ENGINE_RESPONSE_EXCERPT_CHARS) return excerpt;
	return `${excerpt.slice(0, MAX_ENGINE_RESPONSE_EXCERPT_CHARS)}...`;
}

// The body stream reports its own failure only by rejecting the read, so this guard names the ones a network read produces: an abort or timeout of the fetch, and the reset connection Bun reports as an Error carrying its own code.
// Anything else is a programming error and propagates.
function isBodyReadFailure(error: unknown): boolean {
	if (error instanceof DOMException) return error.name === "AbortError" || error.name === "TimeoutError";
	return error instanceof Error && "code" in error && typeof error.code === "string";
}

// Response.json reports a malformed body only by rejecting, so this single boundary translates that failure into the adapter's typed error; an error response is classified from its status alone, so an unreadable, oversized, or stalled error body only costs the refusal its excerpt, read under the deadline the caller supplies.
export async function readAdapterJson(
	res: Response,
	operation: string,
	excerptDeadline: () => ReadDeadline,
	engineApiKey: string | null,
): Promise<unknown> {
	if (!res.ok) {
		let read: BoundedRead | null = null;
		try {
			read = await readBoundedBody(res, {
				limitBytes: MAX_ENGINE_RESPONSE_BODY_BYTES,
				// The deadline is stamped as the body read starts, so the excerpt's budget does not shrink by whatever the response took to arrive.
				deadline: excerptDeadline(),
			});
		} catch (error) {
			if (!isBodyReadFailure(error)) throw error;
		}
		const raw = read !== null && read.kind === "bytes" ? new TextDecoder().decode(read.bytes) : "";
		const excerpt = engineResponseExcerpt(raw, engineApiKey);
		if (excerpt.length === 0) throw adapterError(`${operation} failed: ${res.status}`, res.status);
		throw adapterError(`${operation} failed: ${res.status}: ${excerpt}`, res.status);
	}
	try {
		return await res.json();
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new AdapterError(`${operation} returned malformed JSON`, { cause: error });
		}
		const detail = error instanceof Error ? error.message : String(error);
		throw new AdapterError(`${operation} response read failed: ${detail}`, {
			retryable: true,
			cause: error,
		});
	}
}

export function isRetryableError(err: unknown): boolean {
	if (err instanceof AdapterError) return err.retryable;
	return true;
}

// The one filename sanitizer for a stored output and for the download header that names it: an engine-supplied name keeps only characters that cannot leave the outputs directory or end the header value.
export function sanitizeFilename(name: string): string {
	const base = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
	return base.length > 0 ? base : "output";
}

export type OutputWriteResult =
	| { kind: "written"; path: string }
	| { kind: "failed"; description: string };

// Collecting an output writes one file and records the row for it; the writer is a leaf over the filesystem, so the composition root supplies the durable atomic write and tests supply a fake.
export type OutputWriter = (
	dir: string,
	filename: string,
	bytes: Uint8Array,
) => Promise<OutputWriteResult>;

let temporaryFileSequence = 0;

export function isFileSystemError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error)) return false;
	if (!("code" in error)) return false;
	return typeof error.code === "string";
}

export function describeFileSystemError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function openHandle(
	path: string,
	flags: "r" | "w",
): Promise<{ kind: "opened"; handle: FileHandle } | { kind: "failed"; description: string }> {
	try {
		return { kind: "opened", handle: await open(path, flags) };
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return { kind: "failed", description: describeFileSystemError(error) };
	}
}

async function writeFileHandle(handle: FileHandle, bytes: Uint8Array): Promise<string | null> {
	try {
		await handle.writeFile(bytes);
		return null;
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return describeFileSystemError(error);
	}
}

async function syncFileHandle(handle: FileHandle): Promise<string | null> {
	try {
		await handle.sync();
		return null;
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return describeFileSystemError(error);
	}
}

async function closeFileHandle(handle: FileHandle): Promise<string | null> {
	try {
		await handle.close();
		return null;
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return describeFileSystemError(error);
	}
}

async function writeTemporaryFile(path: string, bytes: Uint8Array): Promise<string | null> {
	const opened = await openHandle(path, "w");
	if (opened.kind === "failed") return opened.description;
	const writeFailure = await writeFileHandle(opened.handle, bytes);
	const syncFailure = writeFailure === null ? await syncFileHandle(opened.handle) : null;
	const closeFailure = await closeFileHandle(opened.handle);
	if (writeFailure !== null) return `file write failed: ${writeFailure}`;
	if (syncFailure !== null) return `file sync failed: ${syncFailure}`;
	if (closeFailure !== null) return `file close failed: ${closeFailure}`;
	return null;
}

async function renameIntoPlace(temporaryPath: string, targetPath: string): Promise<string | null> {
	try {
		await rename(temporaryPath, targetPath);
		return null;
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return describeFileSystemError(error);
	}
}

async function discardTemporaryFile(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
	}
}

// The file is written and explicitly fsynced under a temporary name, then renamed into place, and the directory is fsynced after the rename, so a completed collect survives a crash with both the bytes and the directory entry durable. A file or directory fsync failure, including an unsupported platform, is reported as a write failure rather than silently claiming durability.
export async function writeOutputAtomically(
	dir: string,
	filename: string,
	bytes: Uint8Array,
): Promise<OutputWriteResult> {
	const safeName = sanitizeFilename(filename);
	const targetPath = join(dir, safeName);
	temporaryFileSequence += 1;
	const temporaryPath = join(dir, `.${safeName}.${process.pid}.${temporaryFileSequence}.tmp`);
	try {
		await mkdir(dir, { recursive: true });
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return { kind: "failed", description: describeFileSystemError(error) };
	}
	const writeFailure = await writeTemporaryFile(temporaryPath, bytes);
	if (writeFailure !== null) {
		await discardTemporaryFile(temporaryPath);
		return { kind: "failed", description: writeFailure };
	}
	const renameFailure = await renameIntoPlace(temporaryPath, targetPath);
	if (renameFailure !== null) {
		await discardTemporaryFile(temporaryPath);
		return { kind: "failed", description: renameFailure };
	}
	const directory = await openHandle(dir, "r");
	if (directory.kind === "failed") {
		return { kind: "failed", description: `directory fsync failed: ${directory.description}` };
	}
	const syncFailure = await syncFileHandle(directory.handle);
	const closeFailure = await closeFileHandle(directory.handle);
	if (syncFailure !== null) {
		return { kind: "failed", description: `directory fsync failed: ${syncFailure}` };
	}
	if (closeFailure !== null) {
		return { kind: "failed", description: `directory fsync close failed: ${closeFailure}` };
	}
	return { kind: "written", path: targetPath };
}

interface CollectedOutputInput {
	filename: string;
	mime: string;
	bytes: Uint8Array;
}

export interface AdapterLogger {
	warn(message: string, fields?: LogFields): void;
}

// The row is created in "copying" before the bytes are written and only becomes "available" after the atomic write returns, so a completed job always has a complete control-plane file; a write failure marks that row "lost" before the adapter reports the failure.
export async function collectOutput(
	dependencies: { recorder: OutputRecorder; writeOutput: OutputWriter; logger: AdapterLogger },
	ctx: AdapterContext,
	job: Job,
	output: CollectedOutputInput,
): Promise<OutputRef> {
	const filename = sanitizeFilename(output.filename);
	const localPath = join(ctx.outputsDir, filename);
	const createdAt = ctx.now();
	const pendingInput: OutputRecordInput = {
		jobId: job.id,
		ownerUserId: job.ownerUserId,
		model: job.model,
		filename,
		mime: output.mime,
		sizeBytes: null,
		state: "copying",
		localPath,
		createdAt,
	};
	dependencies.recorder.record(pendingInput);
	const written = await dependencies.writeOutput(ctx.outputsDir, filename, output.bytes);
	// The adapter's filesystem failures name control-plane paths, so the detail goes to the log and never into a job's error text, which the external client reads.
	if (written.kind === "failed") {
		dependencies.logger.warn("output write failed", {
			jobId: job.id,
			filename,
			error: written.description,
		});
		dependencies.recorder.record({ ...pendingInput, state: "lost" });
		throw new AdapterError(`failed to write output ${filename}`);
	}
	return dependencies.recorder.record({
		...pendingInput,
		sizeBytes: output.bytes.byteLength,
		state: "available",
		localPath: written.path,
	});
}

export function linkAbort(parent: AbortSignal, child: AbortController): void {
	if (parent.aborted) {
		child.abort(parent.reason);
		return;
	}
	parent.addEventListener("abort", () => child.abort(parent.reason), { once: true });
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
	const controller = new AbortController();
	for (const signal of signals) {
		if (signal.aborted) {
			controller.abort(signal.reason);
			break;
		}
		signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	}
	return controller.signal;
}

export async function request(
	url: string,
	init: RequestInit,
	opts: FetchRequest,
): Promise<Response> {
	const signal = combineSignals([opts.signal, AbortSignal.timeout(opts.timeoutMs)]);
	try {
		return await opts.fetch(url, { ...init, signal });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new AdapterError(`request failed: ${detail}`, { retryable: true, cause: error });
	}
}
