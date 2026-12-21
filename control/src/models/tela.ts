import { readFile } from "node:fs/promises";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	EngineHealth,
	Job,
	JobStatus,
	ModelAdapter,
	OutputRef,
} from "../types.ts";
import {
	AdapterError,
	adapterError,
	collectOutput,
	isRecord,
	linkAbort,
	readAdapterJson,
	request,
	requireOkResponse,
	type OutputRecorder,
} from "./support.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const CONTENT_RETRY_ATTEMPTS = 3;
const CONTENT_RETRY_DELAY_MS = 1_500;
const HEALTH_TIMEOUT_MS = 2_000;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

interface StagedInput {
	index: number;
	path: string;
	mime: string;
}

interface TelaSession {
	job: Job;
	ctx: AdapterContext;
	videoId: string | null;
	controller: AbortController;
}

type FileReadResult =
	| { kind: "read"; bytes: Uint8Array }
	| { kind: "failed"; description: string };

async function readStagedFile(path: string): Promise<FileReadResult> {
	try {
		return { kind: "read", bytes: new Uint8Array(await readFile(path)) };
	} catch (error) {
		const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		return { kind: "failed", description: detail };
	}
}

function parseStagedInputs(value: unknown): StagedInput[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new AdapterError("tela params.inputs is not an array");
	const inputs: StagedInput[] = [];
	const seen = new Set<number>();
	for (const [position, entry] of value.entries()) {
		if (!isRecord(entry)) {
			throw new AdapterError(`tela params.inputs[${position}] is not an object`);
		}
		const index = entry.index;
		const path = entry.path;
		const mime = entry.mime;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
			throw new AdapterError(`tela params.inputs[${position}].index is invalid`);
		}
		if (seen.has(index)) {
			throw new AdapterError(`tela params.inputs has duplicate index ${index}`);
		}
		if (typeof path !== "string" || path.length === 0) {
			throw new AdapterError(`tela params.inputs[${position}].path is invalid`);
		}
		if (typeof mime !== "string" || mime.length === 0) {
			throw new AdapterError(`tela params.inputs[${position}].mime is invalid`);
		}
		seen.add(index);
		inputs.push({ index, path, mime });
	}
	return inputs;
}

function substituteStaged(value: unknown, dataUris: Map<number, string>): unknown {
	if (typeof value === "string") {
		const match = /^tela-staged:(\d+)$/.exec(value);
		if (match === null) return value;
		const raw = match[1];
		if (raw === undefined) return value;
		const uri = dataUris.get(Number(raw));
		if (uri === undefined) {
			throw new AdapterError(`tela request references unknown staged input ${raw}`);
		}
		return uri;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => substituteStaged(entry, dataUris));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			out[key] = substituteStaged(entry, dataUris);
		}
		return out;
	}
	return value;
}

async function buildRequestBody(
	telaRequest: Record<string, unknown>,
	staged: unknown,
): Promise<Record<string, unknown>> {
	const inputs = parseStagedInputs(staged);
	if (inputs.length === 0) return telaRequest;
	const dataUris = new Map<number, string>();
	for (const input of inputs) {
		const result = await readStagedFile(input.path);
		if (result.kind === "failed") {
			throw new AdapterError(`failed to read staged input ${input.index}: ${result.description}`);
		}
		dataUris.set(
			input.index,
			`data:${input.mime};base64,${Buffer.from(result.bytes).toString("base64")}`,
		);
	}
	const substituted = substituteStaged(telaRequest, dataUris);
	if (!isRecord(substituted)) throw new AdapterError("tela request must be an object");
	return substituted;
}

function mapStatus(status: unknown): JobStatus {
	switch (status) {
		case "queued":
			return "queued";
		case "in_progress":
			return "running";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		default:
			throw new AdapterError(`tela returned unknown status ${String(status)}`);
	}
}

function clampProgress(progress: unknown): number {
	if (typeof progress !== "number" || !Number.isFinite(progress)) {
		throw new AdapterError(`tela returned invalid progress ${String(progress)}`);
	}
	return Math.min(100, Math.max(0, Math.trunc(progress)));
}

export interface TelaHealthOptions {
	fetch: typeof fetch;
	baseUrl: string;
	apiKey: string | null;
	timeoutMs?: number;
}

export async function probeTelaHealth(options: TelaHealthOptions): Promise<EngineHealth | null> {
	const apiKey = options.apiKey;
	if (apiKey === null || apiKey.length === 0) return null;
	const base = options.baseUrl.replace(/\/+$/, "");
	// The probe reports an unreachable engine as an absent reading rather than a failure, so a typed adapter error from the request or the body read becomes null here.
	try {
		const res = await request(
			`${base}/health`,
			{ method: "GET", headers: { authorization: `Bearer ${apiKey}` } },
			{
				fetch: options.fetch,
				signal: new AbortController().signal,
				timeoutMs: options.timeoutMs ?? HEALTH_TIMEOUT_MS,
			},
		);
		const parsed = await readAdapterJson(res, "tela health");
		if (!isRecord(parsed)) return null;
		const abiVersion =
			typeof parsed.abi_version === "number" && Number.isInteger(parsed.abi_version)
				? parsed.abi_version
				: null;
		return {
			ok: parsed.status === "ok",
			abiVersion,
			residency: isRecord(parsed.residency) ? parsed.residency : {},
		};
	} catch (error) {
		if (!(error instanceof AdapterError)) throw error;
		return null;
	}
}

export interface TelaAdapterOptions {
	recorder: OutputRecorder;
	baseUrl: string | (() => string);
	apiKey: () => string | null;
	fetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	requestTimeoutMs?: number;
}

export class TelaAdapter implements ModelAdapter {
	readonly model: "tela" = "tela";
	private readonly recorder: OutputRecorder;
	private readonly baseUrl: string | (() => string);
	private readonly apiKey: () => string | null;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly requestTimeoutMs: number;
	private readonly sessions = new Map<string, TelaSession>();

	constructor(options: TelaAdapterOptions) {
		this.recorder = options.recorder;
		this.baseUrl = options.baseUrl;
		this.apiKey = options.apiKey;
		this.fetchImpl = options.fetch;
		this.sleep = options.sleep;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	private baseUrlValue(): string {
		const value = typeof this.baseUrl === "function" ? this.baseUrl() : this.baseUrl;
		return value.replace(/\/+$/, "");
	}

	private authHeaders(): Record<string, string> {
		const key = this.apiKey();
		if (key === null || key.length === 0) {
			throw new AdapterError("tela api key is not available");
		}
		return { authorization: `Bearer ${key}` };
	}

	private require(jobId: string): TelaSession {
		const session = this.sessions.get(jobId);
		if (session === undefined) throw new Error(`unknown tela session: ${jobId}`);
		return session;
	}

	private videoIdFor(session: TelaSession, handle: AdapterHandle): string {
		const videoId = handle.remoteId ?? session.videoId;
		if (videoId === null) throw new AdapterError(`tela session ${handle.jobId} has no video id`);
		return videoId;
	}

	async preflight(): Promise<void> {
		const res = await request(
			`${this.baseUrlValue()}/health`,
			{ method: "GET" },
			{
				fetch: this.fetchImpl,
				signal: AbortSignal.timeout(this.requestTimeoutMs),
				timeoutMs: this.requestTimeoutMs,
			},
		);
		const parsed = await readAdapterJson(res, "tela health check");
		if (!isRecord(parsed) || parsed.status !== "ok") {
			const status = isRecord(parsed) ? String(parsed.status) : "unknown";
			throw new AdapterError(`tela health status is ${status}`, { retryable: true });
		}
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const telaRequest = job.params.request;
		if (!isRecord(telaRequest)) throw new AdapterError("tela params missing request");
		const body = await buildRequestBody(telaRequest, job.params.inputs);
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		const session: TelaSession = { job, ctx, videoId: null, controller };
		this.sessions.set(job.id, session);
		const base = this.baseUrlValue();
		const res = await request(
			`${base}/v1/videos`,
			{
				method: "POST",
				headers: { ...this.authHeaders(), "content-type": "application/json" },
				body: JSON.stringify(body),
			},
			{ fetch: ctx.fetch, signal: controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		const parsed = await readAdapterJson(res, "tela submit");
		const id = isRecord(parsed) ? parsed.id : undefined;
		if (typeof id !== "string" || !VIDEO_ID_PATTERN.test(id)) {
			throw new AdapterError("tela submit response missing a valid video id");
		}
		session.videoId = id;
		return { jobId: job.id, model: "tela", remoteId: id };
	}

	resume(job: Job, ctx: AdapterContext): AdapterHandle | null {
		if (job.remoteId === null || !VIDEO_ID_PATTERN.test(job.remoteId)) return null;
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		this.sessions.set(job.id, { job, ctx, videoId: job.remoteId, controller });
		return { jobId: job.id, model: "tela", remoteId: job.remoteId };
	}

	async poll(handle: AdapterHandle): Promise<AdapterProgress> {
		const session = this.require(handle.jobId);
		const videoId = this.videoIdFor(session, handle);
		const base = this.baseUrlValue();
		const res = await request(
			`${base}/v1/videos/${encodeURIComponent(videoId)}`,
			{ method: "GET", headers: this.authHeaders() },
			{
				fetch: session.ctx.fetch,
				signal: session.controller.signal,
				timeoutMs: this.requestTimeoutMs,
			},
		);
		const parsed = await readAdapterJson(res, "tela poll");
		if (!isRecord(parsed)) throw new AdapterError("tela poll response is not an object");
		const status = mapStatus(parsed.status);
		const progress = clampProgress(parsed.progress);
		return { status, current: progress, total: 100, step: status };
	}

	async collect(handle: AdapterHandle): Promise<OutputRef[]> {
		const session = this.require(handle.jobId);
		const videoId = this.videoIdFor(session, handle);
		const base = this.baseUrlValue();
		for (let attempt = 0; ; attempt += 1) {
			const res = await request(
				`${base}/v1/videos/${encodeURIComponent(videoId)}/content`,
				{ method: "GET", headers: this.authHeaders() },
				{
					fetch: session.ctx.fetch,
					signal: session.controller.signal,
					timeoutMs: this.requestTimeoutMs,
				},
			);
			if (res.status === 409) {
				if (attempt >= CONTENT_RETRY_ATTEMPTS) throw adapterError("tela content failed: 409", 409);
				await this.sleep(CONTENT_RETRY_DELAY_MS);
				continue;
			}
			requireOkResponse(res, "tela content");
			const mimeHeader = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
			const mime = mimeHeader.length > 0 ? mimeHeader : "video/mp4";
			const bytes = new Uint8Array(await res.arrayBuffer());
			const output = await collectOutput(
				{ recorder: this.recorder },
				session.ctx,
				session.job,
				{ filename: `${session.job.id}.mp4`, mime, bytes },
			);
			this.sessions.delete(session.job.id);
			return [output];
		}
	}

	async cancel(handle: AdapterHandle): Promise<void> {
		const session = this.sessions.get(handle.jobId);
		if (session === undefined) return;
		session.controller.abort();
		const videoId = handle.remoteId ?? session.videoId;
		if (videoId !== null) {
			const base = this.baseUrlValue();
			try {
				const res = await request(
					`${base}/v1/videos/${encodeURIComponent(videoId)}`,
					{ method: "DELETE", headers: this.authHeaders() },
					{
						fetch: session.ctx.fetch,
						signal: AbortSignal.timeout(this.requestTimeoutMs),
						timeoutMs: this.requestTimeoutMs,
					},
				);
				if (!res.ok && res.status !== 409) {
					throw adapterError(`tela cancel failed: ${res.status}`, res.status);
				}
			} catch (error) {
				if (!(error instanceof AdapterError)) throw error;
			}
		}
		this.sessions.delete(handle.jobId);
	}

	release(handle: AdapterHandle): void {
		this.sessions.delete(handle.jobId);
	}
}
