import { createHash } from "node:crypto";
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
	collectOutput,
	isRecord,
	jsonRequest,
	linkAbort,
	readAdapterJson,
	request,
	requireOkResponse,
	sanitizeFilename,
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

function isDescriptorEntry(entry: unknown): entry is Record<string, unknown> & { filename: string } {
	return (
		isRecord(entry) &&
		typeof entry.filename === "string" &&
		entry.filename.length > 0
	);
}

function parseHistoryEntry(value: unknown): ComfyHistoryEntry | null {
	if (!isRecord(value)) return null;
	const statusStr =
		isRecord(value.status) && typeof value.status.status_str === "string"
			? value.status.status_str
			: null;
	// A failed ComfyUI history entry can omit outputs entirely, so the status is read first and an error is returned without parsing the missing output object; malformed outputs remain a typed error only for successful entries.
	if (statusStr === "error") return { outputs: [], statusStr };
	return { outputs: parseOutputDescriptors(value.outputs), statusStr };
}

function parseOutputDescriptors(value: unknown): ComfyDescriptor[] {
	if (!isRecord(value)) throw new AdapterError("comfy history outputs is not an object");
	const descriptors: ComfyDescriptor[] = [];
	for (const [nodeId, node] of Object.entries(value)) {
		if (!isRecord(node)) {
			throw new AdapterError(`comfy output node "${nodeId}" is not an object`);
		}
		for (const [key, entries] of Object.entries(node)) {
			if (!Array.isArray(entries)) continue;
			descriptors.push(...parseDescriptors(nodeId, key, entries));
		}
	}
	return descriptors;
}

// ComfyUI nodes carry metadata arrays under keys such as animated, text, 3d, and camera_info. An array is a file-descriptor list only when it contains descriptor objects with a non-empty string filename, so the parser decides from content rather than a fixed key list and ignores other array metadata rather than failing a normal preview workflow.
function parseDescriptors(nodeId: string, key: string, value: unknown[]): ComfyDescriptor[] {
	const hasDescriptor = value.some(isDescriptorEntry);
	if (!hasDescriptor) {
		for (const [index, entry] of value.entries()) {
			if (isRecord(entry) && "filename" in entry) {
				throw new AdapterError(
					`comfy output "${key}" on node "${nodeId}" entry ${index} has an invalid filename`,
				);
			}
		}
		return [];
	}
	const descriptors: ComfyDescriptor[] = [];
	for (const [index, entry] of value.entries()) {
		if (!isRecord(entry)) {
			throw new AdapterError(`comfy output "${key}" on node "${nodeId}" entry ${index} is not an object`);
		}
		if (typeof entry.filename !== "string" || entry.filename.length === 0) {
			throw new AdapterError(`comfy output "${key}" on node "${nodeId}" entry ${index} has no filename`);
		}
		const filename = entry.filename;
		if (entry.subfolder !== undefined && entry.subfolder !== null && typeof entry.subfolder !== "string") {
			throw new AdapterError(`comfy output filename "${filename}" has a non-string subfolder`);
		}
		if (entry.type !== undefined && entry.type !== null && typeof entry.type !== "string") {
			throw new AdapterError(`comfy output filename "${filename}" has a non-string type`);
		}
		descriptors.push({
			filename,
			subfolder: typeof entry.subfolder === "string" ? entry.subfolder : null,
			type: typeof entry.type === "string" ? entry.type : null,
		});
	}
	return descriptors;
}

const MAX_OUTPUT_FILENAME_LENGTH = 180;

function encodeFilenameComponent(value: string): string {
	return Buffer.from(value, "utf8").toString("hex");
}

function localFilenameForDescriptor(jobId: string, descriptor: ComfyDescriptor): string {
	const components = [
		encodeFilenameComponent(jobId),
		encodeFilenameComponent(descriptor.type ?? ""),
		encodeFilenameComponent(descriptor.subfolder ?? ""),
		encodeFilenameComponent(descriptor.filename),
	];
	const joined = components.join("_");
	if (joined.length <= MAX_OUTPUT_FILENAME_LENGTH) return joined;
	return createHash("sha256").update(joined).digest("hex");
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
	fetch: typeof fetch;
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
		this.fetchImpl = options.fetch;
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
		const res = await request(
			`${this.baseUrlValue()}/system_stats`,
			{ method: "GET" },
			{
				fetch: this.fetchImpl,
				signal: AbortSignal.timeout(this.requestTimeoutMs),
				timeoutMs: this.requestTimeoutMs,
			},
		);
		requireOkResponse(res, "comfy health check");
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const graph = job.params.graph;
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
		const body = await readAdapterJson(res, "comfy submit");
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
		if (entry.statusStr === "error") throw new AdapterError(`comfy history reported error for ${handle.jobId}`);
		const base = session.ctx.baseUrl(this.portValue());
		const refs: OutputRef[] = [];
		const usedFilenames = new Set<string>();
		for (const descriptor of entry.outputs) {
			const filename = sanitizeFilename(localFilenameForDescriptor(session.job.id, descriptor));
			if (usedFilenames.has(filename)) {
				throw new AdapterError(
					`comfy output filename collision for "${descriptor.filename}" in subfolder "${descriptor.subfolder ?? ""}" type "${descriptor.type ?? ""}"`,
				);
			}
			usedFilenames.add(filename);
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
			refs.push(
				await collectOutput({ recorder: this.recorder }, session.ctx, session.job, {
					filename,
					mime: resolvedMime,
					bytes,
				}),
			);
		}
		if (refs.length === 0) {
			throw new AdapterError(`comfy collect produced no outputs for job ${handle.jobId}`);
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
		const body = await readAdapterJson(res, "comfy history");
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
