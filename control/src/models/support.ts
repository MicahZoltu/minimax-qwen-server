import { readBoundedBody, type BoundedRead, type ReadDeadline } from "../bounded-body.ts";
import type { LogFields } from "../logger.ts";
import { redactText, scrubEngineApiKey } from "../redaction.ts";

interface FetchRequest {
	fetch: typeof fetch;
	signal: AbortSignal;
	timeoutMs: number;
}

interface AdapterErrorOptions {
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

function isRetryableStatus(status: number): boolean {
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

export function isFileSystemError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error)) return false;
	if (!("code" in error)) return false;
	return typeof error.code === "string";
}

export function describeFileSystemError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export interface AdapterLogger {
	warn(message: string, fields?: LogFields): void;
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
