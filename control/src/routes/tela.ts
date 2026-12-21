import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { hashToken } from "../auth.ts";
import type { AppContext } from "../context.ts";
import { newId } from "../db.ts";
import { parseJsonText } from "../json.ts";
import { errorMessage } from "../logger.ts";
import { matchRoute, splitPath } from "../router.ts";
import type { EngineHealth, InstanceStatus, Job, JobStatus, User } from "../types.ts";
import { isRecord, toJobView } from "./shared.ts";

const TELA_SEGMENT = "tela";
export const TELA_PREFIX = `/${TELA_SEGMENT}`;
export const MAX_TELA_BODY_BYTES = 256 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_CONTENT_BYTES = 256 * 1024 * 1024;
const SENTINEL_PREFIX = "tela-staged:";
const VIDEO_KIND = "video";

const JSON_HEADERS: Record<string, string> = { "content-type": "application/json; charset=utf-8" };

const CORS_HEADERS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
	"access-control-allow-headers": "Authorization, Content-Type",
	"access-control-max-age": "600",
};

const MEDIA_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/bmp": "bmp",
	"video/mp4": "mp4",
	"video/webm": "webm",
};

const DATA_URI_FIELDS = ["first_frame", "last_frame"] as const;
const POSITIVE_INTEGER_FIELDS = ["width", "height", "frames", "steps"] as const;

const TOO_LARGE_BODY = JSON.stringify({
	error: {
		message: "response exceeds 1 MiB",
		type: "server_error",
		param: null,
		code: "response_too_large",
	},
});

interface TelaRoute {
	method: string;
	segments: string[];
	handler: TelaHandler;
}

type TelaHandler = (
	req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
) => Promise<Response> | Response;

interface DecodedInput {
	index: number;
	mime: string;
	extension: string;
	bytes: Uint8Array;
}

interface StagedInputRecord {
	index: number;
	path: string;
	sha256: string;
	bytes: number;
	mime: string;
}

type DecodedUri =
	| { kind: "ok"; mime: string; extension: string; bytes: Uint8Array }
	| { kind: "invalid"; message: string };

type ContentRequestResult =
	| { kind: "ok"; request: Record<string, unknown>; inputs: DecodedInput[] }
	| { kind: "invalid"; param: string | null; message: string };

type BodyResult =
	| { kind: "ok"; value: unknown }
	| { kind: "too-large" }
	| { kind: "invalid"; message: string };

type StagedSetup = { kind: "ok"; inputs: StagedInputRecord[] } | { kind: "failed"; message: string };

function telaRoute(method: string, pattern: string, handler: TelaHandler): TelaRoute {
	return { method, segments: splitPath(pattern), handler };
}

const ROUTES: readonly TelaRoute[] = [
	telaRoute("GET", "/health", getHealth),
	telaRoute("POST", "/v1/videos", createVideo),
	telaRoute("GET", "/v1/videos/:id", getVideo),
	telaRoute("GET", "/v1/videos/:id/content", getVideoContent),
	telaRoute("DELETE", "/v1/videos/:id", deleteVideo),
];

export function isTelaPath(pathname: string): boolean {
	return pathname === TELA_PREFIX || pathname.startsWith(`${TELA_PREFIX}/`);
}

export async function handleTelaRequest(req: Request, ctx: AppContext): Promise<Response> {
	// The router is bypassed for these paths, so this is their HTTP boundary: a thrown handler still answers with an envelope the browser is allowed to read.
	try {
		return withCors(await dispatch(req, ctx));
	} catch (error) {
		ctx.logger.error("tela request failed", { error: errorMessage(error) });
		return withCors(errorEnvelope(500, "server_error", "internal_error", "internal error"));
	}
}

async function dispatch(req: Request, ctx: AppContext): Promise<Response> {
	if (req.method === "OPTIONS") return new Response(null, { status: 200 });
	const segments = splitPath(new URL(req.url).pathname);
	if (segments[0] !== TELA_SEGMENT) return notFoundEnvelope();
	const user = authenticate(req, ctx);
	if (user === null) {
		return errorEnvelope(
			401,
			"authentication_error",
			"invalid_api_key",
			"missing or unknown bearer secret",
		);
	}
	const matched = matchTelaRoute(req.method, segments.slice(1));
	if (matched === null) return notFoundEnvelope();
	return await matched.route.handler(req, matched.params, ctx, user);
}

function matchTelaRoute(
	method: string,
	path: string[],
): { route: TelaRoute; params: Record<string, string> } | null {
	for (const route of ROUTES) {
		if (route.method !== method) continue;
		const params = matchRoute(route.segments, path);
		if (params !== null) return { route, params };
	}
	return null;
}

function authenticate(req: Request, ctx: AppContext): User | null {
	const token = bearerToken(req);
	if (token === null) return null;
	return ctx.store.findUserByTelaSecretHash(hashToken(token));
}

function bearerToken(req: Request): string | null {
	const header = req.headers.get("authorization");
	if (header === null) return null;
	const matched = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
	if (matched === null) return null;
	const token = matched[1] ?? "";
	return token.length > 0 ? token : null;
}

function withCors(response: Response): Response {
	const headers = new Headers(response.headers);
	for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function jsonResponse(value: unknown, status: number): Response {
	const text = JSON.stringify(value);
	if (text.length > MAX_JSON_BYTES) return new Response(TOO_LARGE_BODY, { status: 500, headers: JSON_HEADERS });
	return new Response(text, { status, headers: JSON_HEADERS });
}

function errorEnvelope(
	status: number,
	type: string,
	code: string,
	message: string,
	param: string | null = null,
): Response {
	return jsonResponse({ error: { message, type, param, code } }, status);
}

function notFoundEnvelope(): Response {
	return errorEnvelope(404, "invalid_request_error", "not_found", "not found");
}

async function getHealth(_req: Request, _params: Record<string, string>, ctx: AppContext): Promise<Response> {
	const status = ctx.provisioner.current()?.status ?? "absent";
	const engine = status === "ready" ? await ctx.engine.health() : null;
	const telaStatus = healthStatus(status, engine);
	return jsonResponse(
		{
			status: telaStatus,
			ready: telaStatus === "ok",
			jobs_queued: ctx.queue.depth(),
			residency: engine?.residency ?? {},
			abi_version: engine?.abiVersion ?? 0,
		},
		200,
	);
}

function healthStatus(
	status: InstanceStatus | "absent",
	engine: EngineHealth | null,
): "ok" | "loading" | "draining" {
	if (status === "launching" || status === "booting") return "loading";
	if (status === "ready") return engine !== null && engine.ok ? "ok" : "loading";
	return "draining";
}

async function createVideo(
	req: Request,
	_params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	if (ctx.queue.depth() >= ctx.constants.queue.maxDepth) {
		return errorEnvelope(429, "rate_limit_error", "queue_full", "the queue is full");
	}
	const body = await readJsonBody(req, MAX_TELA_BODY_BYTES);
	if (body.kind === "too-large") {
		return errorEnvelope(413, "invalid_request_error", "request_too_large", "request body exceeds 256 MiB");
	}
	if (body.kind === "invalid") {
		return errorEnvelope(400, "invalid_request_error", "invalid_request", body.message);
	}
	if (!isRecord(body.value)) {
		return errorEnvelope(400, "invalid_request_error", "invalid_request", "request body must be a JSON object");
	}
	const parsed = parseContentRequest(body.value);
	if (parsed.kind === "invalid") {
		return errorEnvelope(400, "invalid_request_error", "invalid_request", parsed.message, parsed.param);
	}
	const staged = await stageInputs(ctx, parsed.inputs);
	if (staged.kind === "failed") {
		return errorEnvelope(500, "server_error", "internal_error", staged.message);
	}
	const job = ctx.queue.enqueue({
		ownerUserId: user.id,
		model: "tela",
		kind: VIDEO_KIND,
		params: { request: parsed.request, inputs: staged.inputs },
	});
	ctx.watchdog.touch(user.id, "submit");
	emitQueue(ctx);
	void ctx.dispatcher.pump();
	return jsonResponse(videoResponse(ctx, job), 202);
}

async function getVideo(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	const job = ownedJob(ctx, params.id, user);
	if (job === null) return videoNotFound();
	if (isFinalStatus(job.status)) await discardStaged(ctx, job);
	return jsonResponse(videoResponse(ctx, job), 200);
}

async function getVideoContent(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	const job = ownedJob(ctx, params.id, user);
	if (job === null) return videoNotFound();
	if (telaStatusOf(job.status) === "failed") {
		return errorEnvelope(400, "video_failed", "video_failed", failureMessage(job));
	}
	if (telaStatusOf(job.status) !== "completed") {
		return errorEnvelope(409, "conflict", "video_not_ready", "the video is still rendering");
	}
	const output = job.outputId === null ? null : ctx.store.getOutput(job.outputId);
	if (output === null || output.state === "copying") {
		return errorEnvelope(409, "conflict", "video_not_ready", "the video has not been collected yet");
	}
	if (output.state === "lost" || output.localPath === null || !ctx.files.exists(output.localPath)) {
		return errorEnvelope(400, "video_failed", "video_failed", "the collected video is not available");
	}
	const stream = ctx.files.streamFile(output.localPath);
	if (stream.size > MAX_CONTENT_BYTES) {
		return errorEnvelope(400, "video_failed", "video_failed", "the video exceeds 256 MiB");
	}
	ctx.watchdog.touch(user.id, "output-view");
	const contentType = output.mime.startsWith("video/") ? output.mime : "video/mp4";
	return new Response(stream.stream, {
		status: 200,
		headers: { "content-type": contentType, "content-length": String(stream.size) },
	});
}

function deleteVideo(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Response {
	const job = ownedJob(ctx, params.id, user);
	if (job === null) return videoNotFound();
	if (ctx.dispatcher.cancel(job.id)) emitQueue(ctx);
	return jsonResponse(videoResponse(ctx, ctx.queue.get(job.id) ?? job), 200);
}

function videoNotFound(): Response {
	return errorEnvelope(404, "invalid_request_error", "not_found", "video not found");
}

function ownedJob(ctx: AppContext, id: string | undefined, user: User): Job | null {
	if (id === undefined || id.length === 0) return null;
	const job = ctx.queue.get(id);
	if (job === null) return null;
	if (job.ownerUserId !== user.id) return null;
	return job;
}

function videoResponse(ctx: AppContext, job: Job): Record<string, unknown> {
	return {
		id: job.id,
		object: "video",
		status: telaStatusOf(job.status),
		progress: progressOf(ctx, job),
		created_at: epochSeconds(job.submittedAt, ctx),
		completed_at: job.finishedAt === null ? null : epochSeconds(job.finishedAt, ctx),
		frames: requestedFrames(job),
		error: telaError(job),
	};
}

function telaStatusOf(status: JobStatus): "queued" | "in_progress" | "completed" | "failed" {
	switch (status) {
		case "queued":
			return "queued";
		case "running":
			return "in_progress";
		case "completed":
			return "completed";
		default:
			return "failed";
	}
}

function progressOf(ctx: AppContext, job: Job): number {
	if (job.status === "completed") return 100;
	if (job.status !== "running") return 0;
	const value = ctx.dispatcher.progress(job.id);
	if (!Number.isFinite(value)) return 0;
	return Math.min(100, Math.max(0, Math.round(value)));
}

function requestedFrames(job: Job): number | null {
	const request = job.params.request;
	if (!isRecord(request)) return null;
	const frames = request.frames;
	return typeof frames === "number" && Number.isInteger(frames) ? frames : null;
}

function telaError(job: Job): Record<string, unknown> | null {
	if (telaStatusOf(job.status) !== "failed") return null;
	return {
		message: failureMessage(job),
		type: "video_failed",
		param: null,
		code: "video_failed",
	};
}

function failureMessage(job: Job): string {
	if (job.error !== null && job.error.length > 0) return job.error;
	return job.status === "cancelled" ? "cancelled" : "generation failed";
}

function epochSeconds(value: string, ctx: AppContext): number {
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) return Math.floor(ctx.now() / 1000);
	return Math.floor(parsed / 1000);
}

function isFinalStatus(status: JobStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

async function discardStaged(ctx: AppContext, job: Job): Promise<void> {
	const directories = new Set<string>();
	const inputs = job.params.inputs;
	if (!Array.isArray(inputs)) return;
	for (const entry of inputs) {
		if (!isRecord(entry)) continue;
		const path = entry.path;
		if (typeof path !== "string" || path.length === 0) continue;
		const directory = dirname(path);
		if (insideInputs(ctx, directory)) directories.add(directory);
	}
	for (const directory of directories) await ctx.files.removeTree(directory);
}

function insideInputs(ctx: AppContext, path: string): boolean {
	const root = resolve(ctx.paths.inputs);
	const target = resolve(path);
	return target !== root && target.startsWith(`${root}${sep}`);
}

async function readJsonBody(req: Request, limit: number): Promise<BodyResult> {
	const declared = req.headers.get("content-length");
	if (declared !== null) {
		const length = Number(declared);
		if (Number.isFinite(length) && length > limit) return { kind: "too-large" };
	}
	const stream = req.body;
	if (stream === null) return { kind: "invalid", message: "request body is empty" };
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = stream.getReader();
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		total += chunk.value.byteLength;
		if (total > limit) {
			await reader.cancel();
			return { kind: "too-large" };
		}
		chunks.push(chunk.value);
	}
	const text = new TextDecoder().decode(Buffer.concat(chunks));
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") return { kind: "invalid", message: "request body is not valid JSON" };
	return { kind: "ok", value: parsed.value };
}

function parseContentRequest(body: Record<string, unknown>): ContentRequestResult {
	const prompt = body.prompt;
	if (typeof prompt !== "string" || prompt.trim().length === 0) {
		return { kind: "invalid", param: "prompt", message: "prompt must be a non-empty string" };
	}
	for (const field of POSITIVE_INTEGER_FIELDS) {
		const value = body[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
			return { kind: "invalid", param: field, message: `${field} must be a positive integer` };
		}
	}
	const seed = body.seed;
	if (seed !== undefined && (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0)) {
		return { kind: "invalid", param: "seed", message: "seed must be a non-negative integer" };
	}
	const request: Record<string, unknown> = { ...body };
	const inputs: DecodedInput[] = [];
	for (const field of DATA_URI_FIELDS) {
		const value = body[field];
		if (value === undefined) continue;
		const decoded = decodeDataUri(value);
		if (decoded.kind === "invalid") {
			return { kind: "invalid", param: field, message: `${field} ${decoded.message}` };
		}
		const index = inputs.length;
		inputs.push({ index, mime: decoded.mime, extension: decoded.extension, bytes: decoded.bytes });
		request[field] = `${SENTINEL_PREFIX}${index}`;
	}
	const refs = body.refs;
	if (refs !== undefined) {
		if (!Array.isArray(refs)) {
			return { kind: "invalid", param: "refs", message: "refs must be an array of data URIs" };
		}
		const sentinels: string[] = [];
		for (const [position, entry] of refs.entries()) {
			const decoded = decodeDataUri(entry);
			if (decoded.kind === "invalid") {
				return { kind: "invalid", param: `refs[${position}]`, message: `refs[${position}] ${decoded.message}` };
			}
			const index = inputs.length;
			inputs.push({ index, mime: decoded.mime, extension: decoded.extension, bytes: decoded.bytes });
			sentinels.push(`${SENTINEL_PREFIX}${index}`);
		}
		request.refs = sentinels;
	}
	return { kind: "ok", request, inputs };
}

function decodeDataUri(value: unknown): DecodedUri {
	if (typeof value !== "string" || !value.startsWith("data:")) {
		return { kind: "invalid", message: "must be a data URI string" };
	}
	const comma = value.indexOf(",");
	if (comma === -1) return { kind: "invalid", message: "is not a valid data URI" };
	const parameters = value.slice(5, comma).split(";").map((part) => part.trim().toLowerCase());
	if (parameters.pop() !== "base64") return { kind: "invalid", message: "must be a base64 data URI" };
	const mime = parameters[0] ?? "";
	const extension = MEDIA_EXTENSIONS[mime];
	if (extension === undefined) return { kind: "invalid", message: `has unsupported media type ${mime}` };
	const payload = value.slice(comma + 1).replace(/\s+/g, "");
	if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
		return { kind: "invalid", message: "is not valid base64" };
	}
	return { kind: "ok", mime, extension, bytes: new Uint8Array(Buffer.from(payload, "base64")) };
}

async function stageInputs(ctx: AppContext, decoded: DecodedInput[]): Promise<StagedSetup> {
	if (decoded.length === 0) return { kind: "ok", inputs: [] };
	const directory = join(ctx.paths.inputs, newId());
	const inputs: StagedInputRecord[] = [];
	for (const input of decoded) {
		const path = join(directory, `${input.index}.${input.extension}`);
		const written = await ctx.files.writeFile(path, input.bytes);
		if (written.kind === "failed") {
			await ctx.files.removeTree(directory);
			return { kind: "failed", message: "failed to stage the request inputs" };
		}
		inputs.push({
			index: input.index,
			path,
			sha256: createHash("sha256").update(input.bytes).digest("hex"),
			bytes: input.bytes.byteLength,
			mime: input.mime,
		});
	}
	return { kind: "ok", inputs };
}

function emitQueue(ctx: AppContext): void {
	ctx.sse.emit({
		type: "queue.updated",
		jobs: ctx.queue.list().map((job) => toJobView(ctx.store, job)),
		depth: ctx.queue.depth(),
	});
}
