import type { Logger } from "../logger.ts";
import {
	type JsonDecoder,
	type MassedApiError,
	type MassedHttpConfig,
	MassedDecodeError,
	MassedTimeoutError,
	MassedTransportError,
	createMassedApiError,
	isRecord,
} from "./types.ts";

export interface MassedHttpDeps {
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	logger?: Logger;
	timeoutMs?: number;
	maxAttempts?: number;
}

export interface MassedRequestOptions {
	retry?: boolean;
	retryTimeout?: boolean;
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 4;
const MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 300_000;

const SECRET_KEY = /token|password|secret|authorization|api[_-]?key|private[_-]?key/i;

const identityDecoder: JsonDecoder<unknown> = (value) => value;

export class MassedHttp {
	private readonly baseUrl: string;
	private readonly token: string | null;
	private readonly baseUrlProvider: (() => string) | null;
	private readonly tokenProvider: (() => string | null) | null;
	private readonly timeoutMs: number;
	private readonly maxAttempts: number;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly random: () => number;
	private readonly logger: Logger | undefined;

	constructor(config: MassedHttpConfig, deps: MassedHttpDeps = {}) {
		this.baseUrl = config.baseUrl.replace(/\/+$/, "");
		this.token = config.token;
		this.baseUrlProvider = config.baseUrlProvider ?? null;
		this.tokenProvider = config.tokenProvider ?? null;
		this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
		this.fetchImpl = deps.fetch ?? fetch;
		this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.random = deps.random ?? Math.random;
		this.logger = deps.logger;
	}

	private currentBaseUrl(): string {
		const value = this.baseUrlProvider !== null ? this.baseUrlProvider() : this.baseUrl;
		return value.replace(/\/+$/, "");
	}

	private currentToken(): string | null {
		return this.tokenProvider !== null ? this.tokenProvider() : this.token;
	}

	// The type parameter is retained only so existing callers that pass one explicitly still compile; the result is deliberately untyped and callers must decode it.
	async request<T = void>(
		method: string,
		path: string,
		body?: unknown,
		options: MassedRequestOptions = {},
	): Promise<unknown> {
		return this.execute(method, path, body, options, identityDecoder);
	}

	async requestDecoded<T>(
		method: string,
		path: string,
		decode: JsonDecoder<T>,
		body?: unknown,
		options: MassedRequestOptions = {},
	): Promise<T> {
		return this.execute(method, path, body, options, decode);
	}

	private async execute<T>(
		method: string,
		path: string,
		body: unknown,
		options: MassedRequestOptions,
		decode: JsonDecoder<T>,
	): Promise<T> {
		const url = `${this.currentBaseUrl()}${path}`;
		const token = this.currentToken();
		const headers: Record<string, string> = { accept: "application/json" };
		if (token !== null && token.length > 0) {
			headers.authorization = `Bearer ${token}`;
		}
		const payload = body === undefined ? undefined : JSON.stringify(body);
		if (payload !== undefined) headers["content-type"] = "application/json";
		const retry = options.retry !== false;
		const timeoutMs = options.timeoutMs ?? this.timeoutMs;

		for (let attempt = 0; ; attempt += 1) {
			let response: Response;
			try {
				response = await this.fetchOnce(method, url, headers, payload, timeoutMs);
			} catch (error) {
				if (!(error instanceof MassedTransportError)) throw error;
				const timeoutBlocked = error instanceof MassedTimeoutError && options.retryTimeout === false;
				if (!retry || timeoutBlocked || attempt + 1 >= this.maxAttempts) throw error;
				const delay = this.backoffDelay(attempt);
				this.logRetry(method, path, null, attempt, delay);
				await this.sleep(delay);
				continue;
			}

			if (response.ok) return await parseBody(response, decode);

			const textResult = await readResponseText(response);
			const raw = textResult.kind === "text" ? textResult.value : "";
			const apiError = toApiError(response, raw);
			if (!retry || !apiError.retryable || attempt + 1 >= this.maxAttempts) throw apiError;

			const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
			const delay = retryAfter ?? this.backoffDelay(attempt);
			this.logRetry(method, path, response.status, attempt, delay);
			await this.sleep(delay);
		}
	}

	private async fetchOnce(
		method: string,
		url: string,
		headers: Record<string, string>,
		payload: string | undefined,
		timeoutMs: number,
	): Promise<Response> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await this.fetchImpl(url, {
				method,
				headers,
				body: payload,
				signal: controller.signal,
			});
		} catch (error) {
			if (controller.signal.aborted) {
				throw new MassedTimeoutError(`${method} ${url} timed out after ${timeoutMs}ms`);
			}
			throw toTransportError(error);
		} finally {
			clearTimeout(timer);
		}
	}

	private backoffDelay(attempt: number): number {
		const ceiling = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
		return Math.floor(this.random() * ceiling);
	}

	private logRetry(
		method: string,
		path: string,
		status: number | null,
		attempt: number,
		delayMs: number,
	): void {
		this.logger?.warn("massed request retry", {
			method,
			path,
			status,
			attempt: attempt + 1,
			delayMs,
		});
	}
}

type JsonTextParseResult =
	| { readonly kind: "parsed"; readonly value: unknown }
	| { readonly kind: "not-json"; readonly description: string };

function parseJsonText(text: string): JsonTextParseResult {
	try {
		return { kind: "parsed", value: JSON.parse(text) };
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof RangeError) {
			return { kind: "not-json", description: error.message };
		}
		throw error;
	}
}

type ResponseTextResult =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "unreadable"; readonly description: string };

async function readResponseText(response: Response): Promise<ResponseTextResult> {
	try {
		return { kind: "text", value: await response.text() };
	} catch (error) {
		return { kind: "unreadable", description: describeError(error) };
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function parseBody<T>(response: Response, decode: JsonDecoder<T>): Promise<T> {
	if (response.status === 204) return decodeAtStatus(decode, undefined, response.status);
	const textResult = await readResponseText(response);
	if (textResult.kind === "unreadable") {
		throw new MassedTransportError(
			`could not read the ${response.status} response body: ${textResult.description}`,
		);
	}
	const text = textResult.value;
	if (text.length === 0) {
		throw createMassedApiError(
			response.status,
			"invalid_response",
			`${response.status} response carried an empty body`,
		);
	}
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") {
		throw createMassedApiError(
			response.status,
			"invalid_response",
			`${response.status} response was not valid JSON`,
			text.slice(0, 2000),
		);
	}
	return decodeAtStatus(decode, parsed.value, response.status);
}

function decodeAtStatus<T>(decode: JsonDecoder<T>, value: unknown, status: number): T {
	try {
		return decode(value);
	} catch (error) {
		if (error instanceof MassedDecodeError) {
			throw createMassedApiError(status, "invalid_response", error.message);
		}
		throw error;
	}
}

function toTransportError(error: unknown): MassedTransportError {
	if (error instanceof MassedTransportError) return error;
	return new MassedTransportError(describeError(error), { cause: error });
}

function toApiError(response: Response, raw: string): MassedApiError {
	const parsed = parseJsonObject(raw);
	const code = typeof parsed?.code === "string" ? parsed.code : null;
	const message = pickMessage(parsed) ?? `${response.status} ${response.statusText}`.trim();
	return createMassedApiError(response.status, code, message, redactBody(raw));
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	if (raw.length === 0) return null;
	const parsed = parseJsonText(raw);
	if (parsed.kind === "not-json") return null;
	return isRecord(parsed.value) ? parsed.value : null;
}

function pickMessage(parsed: Record<string, unknown> | null): string | null {
	if (parsed === null) return null;
	for (const key of ["message", "error", "detail"]) {
		const value = parsed[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return null;
}

function redactBody(raw: string): string {
	const parsed = parseJsonObject(raw);
	if (parsed === null) return raw.slice(0, 2000);
	return JSON.stringify(redactValue(parsed, 0));
}

function redactValue(value: unknown, depth: number): unknown {
	if (depth > 6) return "[deep]";
	if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = SECRET_KEY.test(key) ? "[redacted]" : redactValue(entry, depth + 1);
	}
	return out;
}

function parseRetryAfter(value: string | null): number | null {
	if (value === null) return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(Math.floor(seconds * 1000), MAX_RETRY_AFTER_MS);
	}
	const date = Date.parse(trimmed);
	if (Number.isNaN(date)) return null;
	return Math.max(0, Math.min(date - Date.now(), MAX_RETRY_AFTER_MS));
}
