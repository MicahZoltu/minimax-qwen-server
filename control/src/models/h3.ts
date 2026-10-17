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
	adapterError,
	extensionForMime,
	isRecord,
	jsonRequest,
	linkAbort,
	request,
	stripQueueParams,
	writeOutput,
	type OutputRecorder,
} from "./support.ts";

const H3_PORT = 30010;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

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
	fetch?: typeof fetch;
	port?: number | (() => number);
	requestTimeoutMs?: number;
}

function mapStatus(status: unknown): AdapterProgress["status"] {
	if (status === "completed" || status === "succeeded" || status === "success") return "completed";
	if (status === "failed" || status === "error" || status === "cancelled") return "failed";
	return "running";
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
		this.fetchImpl = options.fetch ?? globalThis.fetch;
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
		const res = await this.fetchImpl(`${this.baseUrlValue()}/health`, {
			signal: AbortSignal.timeout(this.requestTimeoutMs),
		});
		if (!res.ok) throw new Error(`h3 health check failed: ${res.status}`);
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		const session: H3Session = { job, ctx, remoteId: null, controller, cancelled: false };
		this.sessions.set(job.id, session);
		const base = ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/v1/videos`,
			jsonRequest(stripQueueParams(job.params)),
			{ fetch: ctx.fetch, signal: controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		if (!res.ok) throw adapterError(`h3 submit failed: ${res.status}`, res.status);
		const body: unknown = await res.json();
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
		if (!res.ok) throw adapterError(`h3 poll failed: ${res.status}`, res.status);
		const body: unknown = await res.json();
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
		if (!res.ok) throw adapterError(`h3 content fetch failed: ${res.status}`, res.status);
		const mime = (res.headers.get("content-type")?.split(";")[0] ?? "video/mp4").trim();
		const bytes = new Uint8Array(await res.arrayBuffer());
		const filename = `${session.job.id}.${extensionForMime(mime)}`;
		const localPath = await writeOutput(session.ctx.outputsDir, filename, bytes);
		const ref = this.recorder.record({
			jobId: session.job.id,
			ownerUserId: session.job.ownerUserId,
			model: "h3",
			filename,
			mime,
			sizeBytes: bytes.byteLength,
			state: "available",
			localPath,
			persistentPath: null,
			createdAt: session.ctx.now(),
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
