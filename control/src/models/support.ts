import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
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
	persistentPath: string | null;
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

export function requireOkResponse(res: Response, operation: string): void {
	if (!res.ok) throw adapterError(`${operation} failed: ${res.status}`, res.status);
}

// Response.json reports a malformed body only by rejecting, so this single boundary translates that failure into the adapter's typed error; responses with an error status are classified from the status before the body is read.
export async function readAdapterJson(res: Response, operation: string): Promise<unknown> {
	requireOkResponse(res, operation);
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

const MIME_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"application/json": "json",
	"text/plain": "txt",
};

export function extensionForMime(mime: string): string {
	const normalized = (mime.split(";")[0] ?? "").trim().toLowerCase();
	return MIME_EXTENSIONS[normalized] ?? "bin";
}

export function sanitizeFilename(name: string): string {
	const base = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
	return base.length > 0 ? base : "output";
}

type OutputWriteResult =
	| { kind: "written"; path: string }
	| { kind: "failed"; description: string };

let temporaryFileSequence = 0;

function isFileSystemError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error)) return false;
	if (!("code" in error)) return false;
	return typeof error.code === "string";
}

function describeFileSystemError(error: Error): string {
	return `${error.name}: ${error.message}`;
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
	if (syncFailure !== null) return `file fsync failed: ${syncFailure}`;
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
async function writeOutputAtomically(
	dir: string,
	filename: string,
	bytes: Uint8Array,
): Promise<OutputWriteResult> {
	const safeFilename = sanitizeFilename(filename);
	const targetPath = join(dir, safeFilename);
	temporaryFileSequence += 1;
	const temporaryPath = join(dir, `.${safeFilename}.${process.pid}.${temporaryFileSequence}.tmp`);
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

// The row is created in "copying" before the bytes are written and only becomes "available" after the atomic write returns, so a completed job always has a complete control-plane file; a write failure marks that row "lost" before the adapter reports the failure.
export async function collectOutput(
	dependencies: { recorder: OutputRecorder },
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
		persistentPath: null,
		createdAt,
	};
	dependencies.recorder.record(pendingInput);
	const written = await writeOutputAtomically(ctx.outputsDir, filename, output.bytes);
	if (written.kind === "failed") {
		dependencies.recorder.record({ ...pendingInput, state: "lost" });
		throw new AdapterError(`failed to write output ${filename}: ${written.description}`);
	}
	return dependencies.recorder.record({
		...pendingInput,
		sizeBytes: output.bytes.byteLength,
		state: "available",
		localPath: written.path,
	});
}

export function stripQueueParams(params: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key === "priority" || key === "tag") continue;
		out[key] = value;
	}
	return out;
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

export function decodeBase64(input: string): Uint8Array {
	const cleaned = input.includes(",") && input.trimStart().startsWith("data:")
		? input.slice(input.indexOf(",") + 1)
		: input;
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export function jsonRequest(body: unknown): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}
