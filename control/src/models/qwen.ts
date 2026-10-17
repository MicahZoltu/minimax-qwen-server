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
	decodeBase64,
	extensionForMime,
	isRecord,
	jsonRequest,
	linkAbort,
	request,
	stripQueueParams,
	writeOutput,
	type OutputRecorder,
} from "./support.ts";

const QWEN_PORT = 30011;
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

interface QwenSession {
	job: Job;
	ctx: AdapterContext;
	controller: AbortController;
	cancelled: boolean;
	bytes: Uint8Array | null;
	mime: string;
}

export interface QwenAdapterOptions {
	recorder: OutputRecorder;
	baseUrl: string | (() => string);
	fetch?: typeof fetch;
	port?: number | (() => number);
	requestTimeoutMs?: number;
}

export class QwenAdapter implements ModelAdapter {
	readonly model: "qwen" = "qwen";
	private readonly recorder: OutputRecorder;
	private readonly baseUrl: string | (() => string);
	private readonly fetchImpl: typeof fetch;
	private readonly port: number | (() => number);
	private readonly requestTimeoutMs: number;
	private readonly sessions = new Map<string, QwenSession>();

	constructor(options: QwenAdapterOptions) {
		this.recorder = options.recorder;
		this.baseUrl = options.baseUrl;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.port = options.port ?? QWEN_PORT;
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
		if (!res.ok) throw new Error(`qwen health check failed: ${res.status}`);
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		const session: QwenSession = {
			job,
			ctx,
			controller,
			cancelled: false,
			bytes: null,
			mime: "image/png",
		};
		this.sessions.set(job.id, session);
		const base = ctx.baseUrl(this.portValue());
		const url = job.kind === "edit" ? `${base}/v1/images/edits` : `${base}/v1/images/generations`;
		const init = job.kind === "edit" ? editRequest(job) : jsonRequest(stripQueueParams(job.params));
		const res = await request(url, init, {
			fetch: ctx.fetch,
			signal: controller.signal,
			timeoutMs: this.requestTimeoutMs,
		});
		if (!res.ok) throw adapterError(`qwen submit failed: ${res.status}`, res.status);
		const body: unknown = await res.json();
		const rawData = isRecord(body) ? body.data : undefined;
		const first = Array.isArray(rawData) ? rawData[0] : undefined;
		const encoded = isRecord(first) ? first.b64_json : undefined;
		if (typeof encoded !== "string" || encoded.length === 0) {
			throw new AdapterError("qwen response missing data[0].b64_json");
		}
		session.bytes = decodeBase64(encoded);
		return { jobId: job.id, model: "qwen", remoteId: null };
	}

	resume(_job: Job, _ctx: AdapterContext): AdapterHandle | null {
		return null;
	}

	async poll(handle: AdapterHandle): Promise<AdapterProgress> {
		const session = this.require(handle.jobId);
		if (session.cancelled) {
			return { status: "cancelled", current: null, total: null, step: null };
		}
		if (session.bytes === null) {
			return { status: "running", current: null, total: null, step: "generating" };
		}
		return { status: "completed", current: 1, total: 1, step: "generated" };
	}

	async collect(handle: AdapterHandle): Promise<OutputRef[]> {
		const session = this.require(handle.jobId);
		if (session.bytes === null) throw new Error(`qwen output not ready for ${handle.jobId}`);
		const filename = `${session.job.id}.${extensionForMime(session.mime)}`;
		const localPath = await writeOutput(session.ctx.outputsDir, filename, session.bytes);
		const ref = this.recorder.record({
			jobId: session.job.id,
			ownerUserId: session.job.ownerUserId,
			model: "qwen",
			filename,
			mime: session.mime,
			sizeBytes: session.bytes.byteLength,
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

	private require(jobId: string): QwenSession {
		const session = this.sessions.get(jobId);
		if (session === undefined) throw new Error(`unknown qwen session: ${jobId}`);
		return session;
	}
}

function editRequest(job: Job): RequestInit {
	const form = new FormData();
	for (const [key, value] of Object.entries(stripQueueParams(job.params))) {
		if (key === "image" || key === "imageName") continue;
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			form.set(key, String(value));
		}
	}
	const image = job.params.image;
	if (typeof image === "string") {
		const filename = typeof job.params.imageName === "string" ? job.params.imageName : "input.png";
		form.set("image", new Blob([decodeBase64(image)], { type: "image/png" }), filename);
	}
	return { method: "POST", body: form };
}
