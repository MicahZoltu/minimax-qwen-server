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
	isRecord,
	jsonRequest,
	linkAbort,
	request,
	sanitizeFilename,
	writeOutput,
	type OutputRecorder,
} from "./support.ts";

const COMFY_PORT = 8188;
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

interface ComfyDescriptor {
	filename: string;
	subfolder: string | null;
	type: string | null;
}

interface ComfyHistoryEntry {
	outputs: ComfyDescriptor[];
	statusStr: string | null;
}

function parseHistoryEntry(value: unknown): ComfyHistoryEntry | null {
	if (!isRecord(value)) return null;
	return {
		outputs: parseOutputDescriptors(value.outputs),
		statusStr:
			isRecord(value.status) && typeof value.status.status_str === "string"
				? value.status.status_str
				: null,
	};
}

function parseOutputDescriptors(value: unknown): ComfyDescriptor[] {
	if (!isRecord(value)) return [];
	const descriptors: ComfyDescriptor[] = [];
	for (const node of Object.values(value)) {
		if (!isRecord(node)) continue;
		descriptors.push(...parseDescriptors(node.images));
		descriptors.push(...parseDescriptors(node.gifs));
		descriptors.push(...parseDescriptors(node.videos));
	}
	return descriptors;
}

function parseDescriptors(value: unknown): ComfyDescriptor[] {
	if (!Array.isArray(value)) return [];
	const descriptors: ComfyDescriptor[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		if (typeof entry.filename !== "string") continue;
		descriptors.push({
			filename: entry.filename,
			subfolder: typeof entry.subfolder === "string" ? entry.subfolder : null,
			type: typeof entry.type === "string" ? entry.type : null,
		});
	}
	return descriptors;
}

interface ComfySession {
	job: Job;
	ctx: AdapterContext;
	promptId: string | null;
	controller: AbortController;
	cancelled: boolean;
	history: ComfyHistoryEntry | null;
}

export interface ComfyAdapterOptions {
	recorder: OutputRecorder;
	baseUrl: string | (() => string);
	fetch?: typeof fetch;
	port?: number | (() => number);
	requestTimeoutMs?: number;
}

export class ComfyAdapter implements ModelAdapter {
	readonly model: "comfy" = "comfy";
	private readonly recorder: OutputRecorder;
	private readonly baseUrl: string | (() => string);
	private readonly fetchImpl: typeof fetch;
	private readonly port: number | (() => number);
	private readonly requestTimeoutMs: number;
	private readonly sessions = new Map<string, ComfySession>();

	constructor(options: ComfyAdapterOptions) {
		this.recorder = options.recorder;
		this.baseUrl = options.baseUrl;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.port = options.port ?? COMFY_PORT;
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
		const res = await this.fetchImpl(`${this.baseUrlValue()}/system_stats`, {
			signal: AbortSignal.timeout(this.requestTimeoutMs),
		});
		if (!res.ok) throw new Error(`comfy health check failed: ${res.status}`);
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const graph = job.params.graph ?? job.params.prompt ?? job.params.workflow;
		if (graph === undefined) throw new AdapterError("comfy params missing graph");
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		const session: ComfySession = {
			job,
			ctx,
			promptId: null,
			controller,
			cancelled: false,
			history: null,
		};
		this.sessions.set(job.id, session);
		const base = ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/prompt`,
			jsonRequest({ prompt: graph, client_id: job.id }),
			{ fetch: ctx.fetch, signal: controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		if (!res.ok) throw adapterError(`comfy submit failed: ${res.status}`, res.status);
		const body: unknown = await res.json();
		const promptId = isRecord(body) ? body.prompt_id : undefined;
		if (typeof promptId !== "string" || promptId.length === 0) {
			throw new AdapterError("comfy submit response missing prompt_id");
		}
		session.promptId = promptId;
		return { jobId: job.id, model: "comfy", remoteId: promptId };
	}

	resume(job: Job, ctx: AdapterContext): AdapterHandle | null {
		if (job.remoteId === null) return null;
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		this.sessions.set(job.id, {
			job,
			ctx,
			promptId: job.remoteId,
			controller,
			cancelled: false,
			history: null,
		});
		return { jobId: job.id, model: "comfy", remoteId: job.remoteId };
	}

	async poll(handle: AdapterHandle): Promise<AdapterProgress> {
		const session = this.require(handle.jobId);
		const entry = await this.fetchHistory(session);
		if (entry === null) {
			return { status: "running", current: null, total: null, step: "queued" };
		}
		if (entry.statusStr === "error") {
			return { status: "failed", current: null, total: null, step: "error" };
		}
		return { status: "completed", current: null, total: null, step: "done" };
	}

	async collect(handle: AdapterHandle): Promise<OutputRef[]> {
		const session = this.require(handle.jobId);
		const entry = session.history ?? (await this.fetchHistory(session));
		if (entry === null) throw new Error(`comfy history missing for ${handle.jobId}`);
		const base = session.ctx.baseUrl(this.portValue());
		const refs: OutputRef[] = [];
		for (const descriptor of entry.outputs) {
			const params = new URLSearchParams({ filename: descriptor.filename });
			if (descriptor.subfolder !== null) params.set("subfolder", descriptor.subfolder);
			if (descriptor.type !== null) params.set("type", descriptor.type);
			const res = await request(
				`${base}/view?${params.toString()}`,
				{ method: "GET" },
				{ fetch: session.ctx.fetch, signal: session.controller.signal, timeoutMs: this.requestTimeoutMs },
			);
			if (!res.ok) throw adapterError(`comfy view failed: ${res.status}`, res.status);
			const mime = (res.headers.get("content-type")?.split(";")[0] ?? "").trim();
			const bytes = new Uint8Array(await res.arrayBuffer());
			const resolvedMime = mime.length > 0 ? mime : "application/octet-stream";
			const filename = `${session.job.id}-${sanitizeFilename(descriptor.filename)}`;
			const localPath = await writeOutput(session.ctx.outputsDir, filename, bytes);
			refs.push(
				this.recorder.record({
					jobId: session.job.id,
					ownerUserId: session.job.ownerUserId,
					model: "comfy",
					filename,
					mime: resolvedMime,
					sizeBytes: bytes.byteLength,
					state: "available",
					localPath,
					persistentPath: null,
					createdAt: session.ctx.now(),
				}),
			);
		}
		this.sessions.delete(session.job.id);
		return refs;
	}

	async cancel(handle: AdapterHandle): Promise<void> {
		const session = this.sessions.get(handle.jobId);
		if (session === undefined) return;
		session.cancelled = true;
		session.controller.abort();
		const base = session.ctx.baseUrl(this.portValue());
		try {
			await request(
				`${base}/interrupt`,
				{ method: "POST" },
				{ fetch: session.ctx.fetch, signal: AbortSignal.timeout(this.requestTimeoutMs), timeoutMs: this.requestTimeoutMs },
			);
			if (session.promptId !== null) {
				await request(
					`${base}/queue`,
					jsonRequest({ delete: [session.promptId] }),
					{ fetch: session.ctx.fetch, signal: AbortSignal.timeout(this.requestTimeoutMs), timeoutMs: this.requestTimeoutMs },
				);
			}
		} catch (error) {
			if (!(error instanceof AdapterError)) throw error;
		}
		this.sessions.delete(handle.jobId);
	}

	release(handle: AdapterHandle): void {
		this.sessions.delete(handle.jobId);
	}

	private async fetchHistory(session: ComfySession): Promise<ComfyHistoryEntry | null> {
		if (session.promptId === null) return null;
		const base = session.ctx.baseUrl(this.portValue());
		const res = await request(
			`${base}/history/${encodeURIComponent(session.promptId)}`,
			{ method: "GET" },
			{ fetch: session.ctx.fetch, signal: session.controller.signal, timeoutMs: this.requestTimeoutMs },
		);
		if (!res.ok) throw adapterError(`comfy history failed: ${res.status}`, res.status);
		const body: unknown = await res.json();
		const entry = isRecord(body) ? parseHistoryEntry(body[session.promptId]) : null;
		if (entry === null) return null;
		session.history = entry;
		return entry;
	}

	private require(jobId: string): ComfySession {
		const session = this.sessions.get(jobId);
		if (session === undefined) throw new Error(`unknown comfy session: ${jobId}`);
		return session;
	}
}
