import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	Job,
	ModelAdapter,
	OutputRef,
} from "../types.ts";
import {
	AdapterError,
	collectOutput,
	extensionForMime,
	isRecord,
	jsonRequest,
	linkAbort,
	readAdapterJson,
	request,
	requireOkResponse,
	stripQueueParams,
	type OutputRecorder,
} from "./support.ts";

const H3_PORT = 30010;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const H3_MIN_DURATION_SECONDS = 4;
const H3_MAX_DURATION_SECONDS = 15;

interface H3Session {
	job: Job;
	ctx: AdapterContext;
	remoteId: string | null;
	controller: AbortController;
	cancelled: boolean;
}

export interface H3AdapterOptions {
	recorder: OutputRecorder;
	baseUrl: string | (() => string);
	fetch: typeof fetch;
	port?: number | (() => number);
	requestTimeoutMs?: number;
}

function mapStatus(status: unknown): AdapterProgress["status"] {
	if (status === "completed" || status === "succeeded" || status === "success") return "completed";
	if (status === "failed" || status === "error" || status === "cancelled") return "failed";
	return "running";
}

function clampDuration(value: number): number {
	return Math.min(H3_MAX_DURATION_SECONDS, Math.max(H3_MIN_DURATION_SECONDS, value));
}

// The server rejects durations outside its supported 4-15 s window, so both accepted duration fields are clamped before the payload is sent rather than letting an oversized frame count produce a failed request.
function boundH3Duration(params: Record<string, unknown>): Record<string, unknown> {
	const bounded: Record<string, unknown> = { ...params };
	const seconds = bounded.seconds;
	if (seconds !== undefined) {
		if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
			throw new AdapterError("h3 seconds must be a finite number");
		}
		bounded.seconds = clampDuration(seconds);
	}
	const target = bounded.target;
	if (!isRecord(target)) return bounded;
	const duration = target.duration_seconds;
	if (duration === undefined) return bounded;
	if (typeof duration !== "number" || !Number.isFinite(duration)) {
		throw new AdapterError("h3 target.duration_seconds must be a finite number");
	}
	bounded.target = { ...target, duration_seconds: clampDuration(duration) };
	return bounded;
}

export class H3Adapter implements ModelAdapter {
	readonly model: "h3" = "h3";
	private readonly recorder: OutputRecorder;
	private readonly baseUrl: string | (() => string);
	private readonly fetchImpl: typeof fetch;
	private readonly port: number | (() => number);
	private readonly requestTimeoutMs: number;
	private readonly sessions = new Map<string, H3Session>();

	constructor(options: H3AdapterOptions) {
		this.recorder = options.recorder;
		this.baseUrl = options.baseUrl;
		this.fetchImpl = options.fetch;
		this.port = options.port ?? H3_PORT;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	private baseUrlValue(): string {
		const value = typeof this.baseUrl === "function" ? this.baseUrl() : this.baseUrl;
		return value.replace(/\/+$/, "");
	}

	private portValue(): number {
		return typeof this.port === "function" ? this.port() : this.port;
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
		requireOkResponse(res, "h3 health check");
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		const session: H3Session = { job, ctx, remoteId: null, controller, cancelled: false };
		this.sessions.set(job.id, session);
		const base = ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/v1/videos`,
			jsonRequest(boundH3Duration(stripQueueParams(job.params))),
			{ fetch: ctx.fetch, signal: controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		const body = await readAdapterJson(res, "h3 submit");
		const remoteId = isRecord(body) ? body.id : undefined;
		if (typeof remoteId !== "string" || remoteId.length === 0) {
			throw new AdapterError("h3 submit response missing id");
		}
		session.remoteId = remoteId;
		return { jobId: job.id, model: "h3", remoteId };
	}

	resume(job: Job, ctx: AdapterContext): AdapterHandle | null {
		if (job.remoteId === null) return null;
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		this.sessions.set(job.id, { job, ctx, remoteId: job.remoteId, controller, cancelled: false });
		return { jobId: job.id, model: "h3", remoteId: job.remoteId };
	}

	async poll(handle: AdapterHandle): Promise<AdapterProgress> {
		const session = this.require(handle.jobId);
		if (session.remoteId === null) throw new Error(`h3 session ${handle.jobId} has no remote id`);
		const base = session.ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/v1/videos/${encodeURIComponent(session.remoteId)}`,
			{ method: "GET" },
			{ fetch: session.ctx.fetch, signal: session.controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		const body = await readAdapterJson(res, "h3 poll");
		const record: Record<string, unknown> = isRecord(body) ? body : {};
		const progress = isRecord(record.progress) ? record.progress : {};
		const current = progress.current;
		const total = progress.total;
		const status = record.status;
		return {
			status: mapStatus(status),
			current: typeof current === "number" ? current : null,
			total: typeof total === "number" ? total : null,
			step: typeof status === "string" ? status : null,
		};
	}

	async collect(handle: AdapterHandle): Promise<OutputRef[]> {
		const session = this.require(handle.jobId);
		if (session.remoteId === null) throw new Error(`h3 session ${handle.jobId} has no remote id`);
		const base = session.ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/v1/videos/${encodeURIComponent(session.remoteId)}/content`,
			{ method: "GET" },
			{ fetch: session.ctx.fetch, signal: session.controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		requireOkResponse(res, "h3 content fetch");
		const mime = (res.headers.get("content-type")?.split(";")[0] ?? "video/mp4").trim();
		const bytes = new Uint8Array(await res.arrayBuffer());
		const filename = `${session.job.id}.${extensionForMime(mime)}`;
		const ref = await collectOutput({ recorder: this.recorder }, session.ctx, session.job, {
			filename,
			mime,
			bytes,
		});
		this.sessions.delete(session.job.id);
		return [ref];
	}

	async cancel(handle: AdapterHandle): Promise<void> {
		const session = this.sessions.get(handle.jobId);
		if (session === undefined) return;
		session.cancelled = true;
		session.controller.abort();
		this.sessions.delete(handle.jobId);
	}

	release(handle: AdapterHandle): void {
		this.sessions.delete(handle.jobId);
	}

	private require(jobId: string): H3Session {
		const session = this.sessions.get(jobId);
		if (session === undefined) throw new Error(`unknown h3 session: ${jobId}`);
		return session;
	}
}
