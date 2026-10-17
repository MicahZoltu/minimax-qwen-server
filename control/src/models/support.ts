import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelId, OutputRef, OutputState } from "../types.ts";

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

export async function writeOutput(
	dir: string,
	filename: string,
	bytes: Uint8Array,
): Promise<string> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, sanitizeFilename(filename));
	await writeFile(path, bytes);
	return path;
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

export function combineSignals(signals: AbortSignal[]): AbortSignal {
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
