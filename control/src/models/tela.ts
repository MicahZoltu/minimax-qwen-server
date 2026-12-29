import { readBoundedBody, type ReadDeadline } from "../bounded-body.ts";
import { MAX_MEDIA_BYTES } from "../constants.ts";
import { TELA_MODEL, type ModelId } from "../model-identity.ts";
import {
	parseStagedInputs,
	resolveStagedInputPath,
	StagedInputError,
	type StagedInputRecord,
} from "../staged-inputs.ts";
import { targetTakesList, type StagedInputTarget } from "../tela-request.ts";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	EngineHealth,
	EngineHealthProbe,
	Job,
	JobStatus,
	ModelAdapter,
	OutputRef,
} from "../types.ts";
import {
	AdapterError,
	adapterError,
	collectOutput,
	describeFileSystemError,
	engineExcerptDeadline,
	isFileSystemError,
	isRecord,
	linkAbort,
	readAdapterJson,
	request,
	requireOkResponse,
	type OutputRecorder,
	type AdapterLogger,
	type OutputWriter,
} from "./support.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const CONTENT_RETRY_ATTEMPTS = 3;
const CONTENT_RETRY_DELAY_MS = 1_500;
const HEALTH_TIMEOUT_MS = 2_000;
const HEALTH_CACHE_TTL_MS = 5_000;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
// The engine's content-type header is untrusted text that both content routes serve back verbatim, so only a known video media type is stored and anything else is stored as the mp4 the collect writes.
const OUTPUT_MEDIA_TYPES: ReadonlyMap<string, { mime: string; extension: string }> = new Map([
	["video/mp4", { mime: "video/mp4", extension: ".mp4" }],
	["video/webm", { mime: "video/webm", extension: ".webm" }],
]);
const FALLBACK_OUTPUT_MEDIA_TYPE = { mime: "video/mp4", extension: ".mp4" } as const;

// The api key arrives with the launch secrets once the instance has booted, so its absence is the same transient condition in the health probe and the request path, and both classify it as retryable.
function requireApiKey(apiKey: string | null): string {
	if (apiKey === null || apiKey.length === 0) {
		throw new AdapterError("tela api key is not available", { retryable: true });
	}
	return apiKey;
}

// A cancelled collect aborts the session signal, so the content retry loop checks it instead of sleeping the retry delay and issuing another request.
function requireNotAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new AdapterError("tela content cancelled");
}

interface TelaSession {
	job: Job;
	ctx: AdapterContext;
	videoId: string | null;
	controller: AbortController;
}

// Reading a staged input is the one effect the request body needs, so the adapter receives that reader instead of reaching for the filesystem itself.
export type StagedInputReader = { readFile(path: string): Promise<Uint8Array> };

type FileReadResult =
	| { kind: "read"; bytes: Uint8Array }
	| { kind: "failed"; description: string };

// The injected reader reports a missing or unreadable file only by rejecting with a filesystem error, so this boundary turns that rejection into a typed result the submit path reports as an adapter error and lets anything else propagate.
async function readStagedFile(files: StagedInputReader, path: string): Promise<FileReadResult> {
	try {
		return { kind: "read", bytes: await files.readFile(path) };
	} catch (error) {
		if (!isFileSystemError(error)) throw error;
		return { kind: "failed", description: describeFileSystemError(error) };
	}
}

interface StagedUri {
	position: number | null | undefined;
	uri: string;
}

async function buildRequestBody(
	telaRequest: Record<string, unknown>,
	job: Job,
	inputsRoot: string,
	stagedFiles: StagedInputReader,
	logger: AdapterLogger,
): Promise<Record<string, unknown>> {
	let inputs: StagedInputRecord[];
	try {
		inputs = parseStagedInputs(job.params.inputs, job.ownerUserId);
	} catch (error) {
		if (error instanceof StagedInputError) throw new AdapterError(error.message);
		throw error;
	}
	if (inputs.length === 0) return telaRequest;
	const stagedByTarget = new Map<StagedInputTarget, StagedUri[]>();
	for (const input of [...inputs].sort((left, right) => left.index - right.index)) {
		const path = resolveStagedInputPath(inputsRoot, input);
		if (path === null) {
			throw new AdapterError(`staged input ${input.index} is outside the inputs directory`);
		}
		const result = await readStagedFile(stagedFiles, path);
		if (result.kind === "failed") {
			logger.warn("staged input read failed", {
				jobId: job.id,
				index: input.index,
				error: result.description,
			});
			throw new AdapterError(`failed to read staged input ${input.index}`);
		}
		const uri = `data:${input.mime};base64,${Buffer.from(result.bytes).toString("base64")}`;
		const group = stagedByTarget.get(input.target) ?? [];
		group.push({ position: input.position, uri });
		stagedByTarget.set(input.target, group);
	}
	const body: Record<string, unknown> = { ...telaRequest };
	for (const [target, staged] of stagedByTarget) {
		const stringEntry = staged.find((entry) => entry.position === null);
		if (stringEntry !== undefined) {
			if (staged.length !== 1) {
				throw new AdapterError(`staged inputs for ${target} mix a single value with array entries`);
			}
			body[target] = stringEntry.uri;
			continue;
		}
		if (!targetTakesList(target)) {
			const entry = staged[0];
			if (entry === undefined || staged.length !== 1) {
				throw new AdapterError(`staged inputs for ${target} must name one image`);
			}
			body[target] = entry.uri;
			continue;
		}
		const existing = telaRequest[target];
		let list: unknown[];
		if (existing === undefined) {
			list = [];
		} else if (Array.isArray(existing)) {
			list = [...existing];
		} else {
			throw new AdapterError(`tela request ${target} is not an array for its staged inputs`);
		}
		const positioned: Array<{ position: number; uri: string }> = [];
		for (const entry of staged) {
			if (typeof entry.position === "number") positioned.push({ position: entry.position, uri: entry.uri });
		}
		positioned.sort((left, right) => left.position - right.position);
		for (const entry of positioned) {
			if (entry.position > list.length) {
				throw new AdapterError(`staged input position ${entry.position} is past the end of ${target}`);
			}
			list.splice(entry.position, 0, entry.uri);
		}
		// A row written before positions were recorded appends its staged entries in index order, which is the order this group carries them in.
		for (const entry of staged) {
			if (entry.position !== undefined) continue;
			list.push(entry.uri);
		}
		body[target] = list;
	}
	return body;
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

interface TelaHealthOptions {
	fetch: typeof fetch;
	baseUrl: string;
	apiKey: string | null;
	excerptDeadline: () => ReadDeadline;
	timeoutMs?: number;
}

interface TelaHealthReading {
	status: string;
	health: EngineHealth;
}

async function readTelaHealth(options: TelaHealthOptions): Promise<TelaHealthReading> {
	const apiKey = requireApiKey(options.apiKey);
	const base = options.baseUrl.replace(/\/+$/, "");
	const res = await request(
		`${base}/health`,
		{ method: "GET", headers: { authorization: `Bearer ${apiKey}` } },
		{
			fetch: options.fetch,
			signal: new AbortController().signal,
			timeoutMs: options.timeoutMs ?? HEALTH_TIMEOUT_MS,
		},
	);
	const parsed = await readAdapterJson(res, "tela health", options.excerptDeadline);
	if (!isRecord(parsed)) throw new AdapterError("tela health response is not an object");
	const status = parsed.status;
	if (typeof status !== "string" || status.length === 0) {
		throw new AdapterError("tela health response missing status");
	}
	let abiVersion: number | null = null;
	const rawAbiVersion = parsed.abi_version;
	if (rawAbiVersion !== undefined && rawAbiVersion !== null) {
		if (
			typeof rawAbiVersion !== "number" ||
			!Number.isInteger(rawAbiVersion) ||
			rawAbiVersion < 0
		) {
			throw new AdapterError("tela health returned invalid abi_version");
		}
		abiVersion = rawAbiVersion;
	}
	const rawResidency = parsed.residency;
	if (rawResidency !== undefined && !isRecord(rawResidency)) {
		throw new AdapterError("tela health returned invalid residency");
	}
	return {
		status,
		health: {
			ok: status === "ok",
			abiVersion,
			residency: isRecord(rawResidency) ? rawResidency : {},
		},
	};
}

export interface TelaHealthProbeOptions {
	fetch: typeof fetch;
	baseUrl: () => string;
	apiKey: () => string | null;
	clock: () => number;
	timeoutMs?: number;
	cacheTtlMs?: number;
}

export function createTelaHealthProbe(options: TelaHealthProbeOptions): EngineHealthProbe {
	let cached: { apiKey: string; health: EngineHealth | null; expiresAt: number } | null = null;
	return {
		async health(): Promise<EngineHealth | null> {
			const apiKey = options.apiKey();
			if (apiKey === null || apiKey.length === 0) return null;
			const now = options.clock();
			if (cached !== null && cached.apiKey === apiKey && now < cached.expiresAt) {
				return cached.health;
			}
			const baseUrl = options.baseUrl();
			let health: EngineHealth | null = null;
			try {
				health = (
					await readTelaHealth({
						fetch: options.fetch,
						baseUrl,
						apiKey,
						excerptDeadline: () => engineExcerptDeadline(options.clock),
						timeoutMs: options.timeoutMs,
					})
				).health;
			} catch (error) {
				if (!(error instanceof AdapterError)) throw error;
				health = null;
			}
			cached = {
				apiKey,
				health,
				expiresAt: options.clock() + (options.cacheTtlMs ?? HEALTH_CACHE_TTL_MS),
			};
			return health;
		},
	};
}

export interface TelaAdapterOptions {
	recorder: OutputRecorder;
	baseUrl: () => string;
	apiKey: () => string | null;
	fetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	inputsDir: string;
	stagedFiles: StagedInputReader;
	writeOutput: OutputWriter;
	logger: AdapterLogger;
	// The refusal excerpt bound is measured on the app clock the composition root supplies, so a test can hand the adapter a deadline that is already due instead of waiting out the engine bound.
	excerptReadDeadline: () => ReadDeadline;
	requestTimeoutMs?: number;
}

export class TelaAdapter implements ModelAdapter {
	readonly model: ModelId = TELA_MODEL;
	private readonly recorder: OutputRecorder;
	private readonly baseUrl: () => string;
	private readonly apiKey: () => string | null;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly inputsDir: string;
	private readonly stagedFiles: StagedInputReader;
	private readonly writeOutput: OutputWriter;
	private readonly logger: AdapterLogger;
	private readonly excerptReadDeadline: () => ReadDeadline;
	private readonly requestTimeoutMs: number;
	private readonly sessions = new Map<string, TelaSession>();

	constructor(options: TelaAdapterOptions) {
		this.recorder = options.recorder;
		this.baseUrl = options.baseUrl;
		this.apiKey = options.apiKey;
		this.fetchImpl = options.fetch;
		this.sleep = options.sleep;
		this.inputsDir = options.inputsDir;
		this.stagedFiles = options.stagedFiles;
		this.writeOutput = options.writeOutput;
		this.logger = options.logger;
		this.excerptReadDeadline = options.excerptReadDeadline;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	private baseUrlValue(): string {
		return this.baseUrl().replace(/\/+$/, "");
	}

	private authHeaders(): Record<string, string> {
		return { authorization: `Bearer ${requireApiKey(this.apiKey())}` };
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
		const reading = await readTelaHealth({
			fetch: this.fetchImpl,
			baseUrl: this.baseUrlValue(),
			apiKey: this.apiKey(),
			excerptDeadline: this.excerptReadDeadline,
			timeoutMs: HEALTH_TIMEOUT_MS,
		});
		if (!reading.health.ok) {
			throw new AdapterError(`tela health status is ${reading.status}`, { retryable: true });
		}
	}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		const telaRequest = job.params.request;
		if (!isRecord(telaRequest)) throw new AdapterError("tela params missing request");
		const body = await buildRequestBody(telaRequest, job, this.inputsDir, this.stagedFiles, this.logger);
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
		const parsed = await readAdapterJson(res, "tela submit", this.excerptReadDeadline);
		const id = isRecord(parsed) ? parsed.id : undefined;
		if (typeof id !== "string" || !VIDEO_ID_PATTERN.test(id)) {
			throw new AdapterError("tela submit response missing a valid video id");
		}
		session.videoId = id;
		return { jobId: job.id, model: TELA_MODEL, remoteId: id };
	}

	resume(job: Job, ctx: AdapterContext): AdapterHandle | null {
		if (job.remoteId === null || !VIDEO_ID_PATTERN.test(job.remoteId)) return null;
		const controller = new AbortController();
		linkAbort(ctx.signal, controller);
		this.sessions.set(job.id, { job, ctx, videoId: job.remoteId, controller });
		return { jobId: job.id, model: TELA_MODEL, remoteId: job.remoteId };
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
		const parsed = await readAdapterJson(res, "tela poll", this.excerptReadDeadline);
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
			requireNotAborted(session.controller.signal);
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
				requireNotAborted(session.controller.signal);
				await this.sleep(CONTENT_RETRY_DELAY_MS);
				continue;
			}
			requireOkResponse(res, "tela content");
			const mimeHeader = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
			const outputMedia = OUTPUT_MEDIA_TYPES.get(mimeHeader) ?? FALLBACK_OUTPUT_MEDIA_TYPE;
			const read = await readBoundedBody(res, MAX_MEDIA_BYTES);
			if (read.kind === "too-large") {
				throw new AdapterError(`tela content exceeds ${MAX_MEDIA_BYTES / (1024 * 1024)} MiB`);
			}
			const output = await collectOutput(
				{ recorder: this.recorder, writeOutput: this.writeOutput, logger: this.logger },
				session.ctx,
				session.job,
				{ filename: `${session.job.id}${outputMedia.extension}`, mime: outputMedia.mime, bytes: read.bytes },
			);
			this.sessions.delete(session.job.id);
			return [output];
		}
	}

	async cancel(handle: AdapterHandle): Promise<void> {
		const session = this.sessions.get(handle.jobId);
		if (session === undefined) {
			// Without a session there is no engine client to issue a cancel through, so the engine may keep rendering a video the control plane can neither cancel nor collect.
			this.logger.warn("tela cancel has no session; the engine may keep rendering an orphan", {
				jobId: handle.jobId,
			});
			return;
		}
		session.controller.abort();
		const videoId = handle.remoteId ?? session.videoId;
		if (videoId === null) {
			// A cancel that lands while submit is in flight arrives before the engine names its video id, so the control plane has no id to cancel or collect the render with.
			this.logger.warn("tela cancel has no video id; the engine may keep rendering an orphan", {
				jobId: handle.jobId,
			});
			this.sessions.delete(handle.jobId);
			return;
		}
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
		this.sessions.delete(handle.jobId);
	}

	release(handle: AdapterHandle): void {
		this.sessions.delete(handle.jobId);
	}
}
