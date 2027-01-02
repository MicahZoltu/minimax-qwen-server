import { hashToken } from "../auth.ts";
import { discardBody } from "../bounded-body.ts";
import type { AppContext } from "../context.ts";
import { MAX_TELA_BODY_BYTES } from "../constants.ts";
import { parseJsonText } from "../json.ts";
import { errorMessage } from "../logger.ts";
import { TELA_MODEL } from "../model-identity.ts";
import { redactText } from "../redaction.ts";
import { json, matchRoute, readTextLimited, requestUrl, splitPath } from "../router.ts";
import { Semaphore } from "../semaphore.ts";
import { parseTelaRequest, type StagedInputDraft } from "../tela-request.ts";
import type { Job, JobStatus, User } from "../types.ts";
import {
	bearerToken,
	cancelJob,
	deleteStoredOutput,
	emitQueue,
	isRecord,
	openOutputStream,
	outputDownloadHeaders,
	queueAtCapacity,
	reachesOwner,
	resolveOutputForContent,
} from "./shared.ts";
import { submitJob } from "./submission.ts";

const TELA_PREFIX = `/${TELA_MODEL}`;
// The nginx `/tela/v1/videos` location in `docs/deployment.md` "Reverse proxy" sets `proxy_request_buffering off` and the Caddy block there sets no buffering directive, so a slow upload can stream straight to the service and this deadline is what bounds how long one upload can hold a body-read slot: two minutes still carries a full body at under a megabyte per second, though `Bun.serve`'s 60 s `idleTimeout` in `control/src/index.ts` closes a served upload at about a minute, before this deadline is reached.
const MAX_TELA_BODY_READ_MS = 2 * 60_000;
const MAX_CONCURRENT_BODY_READS = 2;
const VIDEO_KIND = "video";

const CORS_HEADERS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
	"access-control-allow-headers": "Authorization, Content-Type",
	"access-control-max-age": "600",
};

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

type BodyRead = { kind: "ok"; value: unknown } | { kind: "rejected"; response: Response };

type BodyRejection = { kind: "too-large" } | { kind: "invalid"; message: string };

type VideoRequest =
	| { kind: "ok"; request: Record<string, unknown>; inputs: StagedInputDraft[] }
	| { kind: "rejected"; response: Response };

// The slots a request holds from its body read through parse and staging until its own teardown, shared out so one bearer holder cannot occupy them all: a slow upload reaches this limiter through the streaming proxy, and without the per-user share a single link holder could hold every slot for as long as its requests run.
interface BodyReadSlots {
	acquire(userId: number): boolean;
	release(userId: number): void;
}

function telaRoute(method: string, pattern: string, handler: TelaHandler): TelaRoute {
	return { method, segments: splitPath(pattern), handler };
}

export interface TelaFacade {
	handle(req: Request, ctx: AppContext): Promise<Response>;
}

export function isTelaPath(pathname: string): boolean {
	return pathname === TELA_PREFIX || pathname.startsWith(`${TELA_PREFIX}/`);
}

function createBodyReadSlots(): BodyReadSlots {
	const slots = new Semaphore(MAX_CONCURRENT_BODY_READS);
	const reading = new Set<number>();
	return {
		acquire(userId) {
			if (reading.has(userId)) return false;
			if (!slots.tryAcquire()) return false;
			reading.add(userId);
			return true;
		},
		release(userId) {
			reading.delete(userId);
			slots.release();
		},
	};
}

// Each façade instance owns its body-read slots, so two composition roots in one process do not share them.
export function createTelaFacade(): TelaFacade {
	const bodyReads = createBodyReadSlots();
	const routes: readonly TelaRoute[] = [
		telaRoute("GET", "/health", getHealth),
		telaRoute("POST", "/v1/videos", (req, params, ctx, user) => createVideo(req, params, ctx, user, bodyReads)),
		telaRoute("GET", "/v1/videos/:id", getVideo),
		telaRoute("GET", "/v1/videos/:id/content", getVideoContent),
		telaRoute("DELETE", "/v1/videos/:id", deleteVideo),
	];
	return {
		handle: (req, ctx) => handleTelaRequest(req, ctx, routes),
	};
}

async function handleTelaRequest(
	req: Request,
	ctx: AppContext,
	routes: readonly TelaRoute[],
): Promise<Response> {
	// The router is bypassed for these paths, so this is their HTTP boundary: a thrown handler still answers with an envelope the browser is allowed to read.
	try {
		return withCors(await dispatch(req, ctx, routes));
	} catch (error) {
		ctx.logger.error("tela request failed", { error: errorMessage(error) });
		// A thrown handler answers without reading the body, so this cancels it the way the router's own catch does: a chunked upload declares no length and would otherwise be bounded only by the service-level maxRequestBodySize.
		await discardBody(() => req.body?.cancel());
		return withCors(errorEnvelope(500, "server_error", "internal_error", "internal error"));
	}
}

async function dispatch(
	req: Request,
	ctx: AppContext,
	routes: readonly TelaRoute[],
): Promise<Response> {
	if (req.method === "OPTIONS") {
		await discardBody(() => req.body?.cancel());
		return new Response(null, { status: 200 });
	}
	const segments = splitPath(requestUrl(req.url).pathname);
	if (segments[0] !== TELA_MODEL) {
		await discardBody(() => req.body?.cancel());
		return notFoundEnvelope();
	}
	const user = authenticate(req, ctx);
	// A refusal here answers without reading the body, so it cancels it the way the router's own refusals do: a chunked upload declares no length and would otherwise be bounded only by the service-level maxRequestBodySize.
	if (user === null) {
		await discardBody(() => req.body?.cancel());
		return errorEnvelope(
			401,
			"authentication_error",
			"invalid_api_key",
			"missing or unknown bearer secret",
		);
	}
	// The router refuses an account flagged must-change-password on every route but the password change itself, and a Tela link must not be the way around that gate.
	if (user.mustChangePassword) {
		await discardBody(() => req.body?.cancel());
		return errorEnvelope(
			403,
			"authentication_error",
			"password_change_required",
			"the account must change its password before it may use the Tela façade",
		);
	}
	const matched = matchTelaRoute(req.method, segments.slice(1), routes);
	if (matched === null) {
		await discardBody(() => req.body?.cancel());
		return notFoundEnvelope();
	}
	const response = await matched.route.handler(req, matched.params, ctx, user);
	// A response that read no body leaves a chunked upload bounded only by the service-level maxRequestBodySize, so it cancels the body the way the refusals above do; the catch in `handleTelaRequest` covers a handler that throws.
	if (!req.bodyUsed) await discardBody(() => req.body?.cancel());
	return response;
}

function matchTelaRoute(
	method: string,
	path: string[],
	routes: readonly TelaRoute[],
): { route: TelaRoute; params: Record<string, string> } | null {
	for (const route of routes) {
		if (route.method !== method) continue;
		const params = matchRoute(route.segments, path);
		if (params !== null) return { route, params };
	}
	return null;
}

function authenticate(req: Request, ctx: AppContext): User | null {
	const token = bearerToken(req);
	if (token === null) return null;
	return ctx.accounts.findUserByTelaSecretHash(hashToken(token));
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

function errorEnvelope(
	status: number,
	type: string,
	code: string,
	message: string,
	param: string | null = null,
): Response {
	return json({ error: { message, type, param, code } }, status);
}

function notFoundEnvelope(): Response {
	return errorEnvelope(404, "invalid_request_error", "not_found", "not found");
}

async function getHealth(
	_req: Request,
	_params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	// The client submits only while the status reads ok, so ok covers every state in which the queue takes the job: the dispatcher provisions an instance for an absent, terminated or errored one and waits out a boot for a launching or booting one. A queue at its depth cap is a refusal the submission route makes out of control-plane state, so that is the draining state, and the façade always answers this poll, so loading is never emitted.
	const status = queueAtCapacity(ctx) ? "draining" : "ok";
	const engine = ctx.provisioner.current()?.status === "ready" ? await ctx.engine.health() : null;
	return json(
		{
			status,
			ready: status === "ok",
			// The count is the caller's own queued work: the whole queue's depth would let one bearer holder watch every other user's submissions.
			jobs_queued: ctx.queue.list({ ownerUserId: user.id, status: "queued" }).length,
			residency: engine?.residency ?? {},
			abi_version: engine?.abiVersion ?? 0,
		},
		200,
	);
}

async function createVideo(
	req: Request,
	_params: Record<string, string>,
	ctx: AppContext,
	user: User,
	bodyReads: BodyReadSlots,
): Promise<Response> {
	if (queueAtCapacity(ctx)) {
		await discardBody(() => req.body?.cancel());
		return errorEnvelope(429, "rate_limit_error", "queue_full", "the queue is full");
	}
	// The slot is taken before the submission is charged, so a request refused because the slots are held by other callers costs the caller no admission.
	// It stays held for the lifetime `BodyReadSlots` states rather than releasing when the body has arrived, because the memory a request holds peaks after the read: the parse slices and decodes the body, and staging writes it out.
	if (!bodyReads.acquire(user.id)) {
		await discardBody(() => req.body?.cancel());
		return errorEnvelope(429, "rate_limit_error", "too_many_requests", "too many concurrent request bodies");
	}
	try {
		const request = await readVideoRequest(ctx, req, user.id);
		if (request.kind === "rejected") return request.response;
		const outcome = await submitJob(ctx, user.id, request.inputs, (stagedInputs) => ({
			ownerUserId: user.id,
			model: TELA_MODEL,
			kind: VIDEO_KIND,
			params: { request: request.request, inputs: stagedInputs },
		}));
		if (outcome.kind === "over-cap") {
			return errorEnvelope(429, "rate_limit_error", "too_many_requests", outcome.message);
		}
		if (outcome.kind === "stage-failed") {
			return errorEnvelope(500, "server_error", "internal_error", `failed to stage the request inputs: ${outcome.message}`);
		}
		return json(videoResponse(ctx, outcome.job), 202);
	} finally {
		bodyReads.release(user.id);
	}
}

async function getVideo(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	const job = liveVideo(ctx, params.id, user);
	if (job === null) return videoNotFound();
	return json(videoResponse(ctx, job), 200);
}

async function getVideoContent(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	const job = liveVideo(ctx, params.id, user);
	if (job === null) return videoNotFound();
	if (telaStatusOf(job.status) === "failed") {
		return errorEnvelope(400, "video_failed", "video_failed", failureMessage(job));
	}
	if (telaStatusOf(job.status) !== "completed") {
		return errorEnvelope(409, "conflict", "video_not_ready", "the video is still rendering");
	}
	// A completed job without a collected output will not become ready on its own, so it answers as unavailable rather than as still collecting and sends a poller round again.
	if (job.outputId === null) {
		return errorEnvelope(400, "video_failed", "video_failed", "no collected video is available");
	}
	// Ownership is checked before the output is resolved: resolving a missing file marks the row lost and emits events for it, so another member's request must not cause that state change.
	const stored = ctx.store.getOutput(job.outputId);
	if (stored === null) {
		return videoUnavailable();
	}
	if (!reachesOwner({ id: user.id, isAdmin: false }, stored.ownerUserId)) {
		return videoUnavailable();
	}
	const access = resolveOutputForContent(ctx, job.outputId);
	if (access.kind === "not-ready") {
		return errorEnvelope(409, "conflict", "video_not_ready", "the video is still being collected");
	}
	if (access.kind !== "available") {
		return videoUnavailable();
	}
	const output = access.output;
	const opened = openOutputStream(ctx, access.path);
	if (opened.kind === "too-large") {
		return errorEnvelope(
			400,
			"video_failed",
			"video_failed",
			`the video exceeds ${opened.limitBytes / (1024 * 1024)} MiB`,
		);
	}
	ctx.watchdog.touch(user.id, "output-view");
	return new Response(opened.stream, {
		status: 200,
		headers: outputDownloadHeaders(output, opened.size),
	});
}

async function deleteVideo(
	_req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	user: User,
): Promise<Response> {
	const job = liveVideo(ctx, params.id, user);
	if (job === null) return videoNotFound();
	// The cancel rule settles the job out of the runnable set before any file is removed, so no collect can settle completed between the removal of an output and the deleted marker; a job that already finished keeps its outcome, because the guarded settle refuses a terminal job.
	const outcome = await cancelJob(ctx, job);
	// The dispatcher owns a run that is still in flight and settles it once the adapter stops, so the client is told to retry instead of that the video is gone while the work continues.
	if (outcome === "stopping") {
		return errorEnvelope(409, "conflict", "video_not_ready", "the video is still rendering; retry the delete");
	}
	// A failed removal still answers 500 with the job visible to this client, so a retry reclaims the file instead of leaving an orphan behind a marker the client can no longer see.
	for (const output of ctx.store.listOutputs({ jobId: job.id })) {
		const removed = await deleteStoredOutput(ctx, output);
		if (removed.kind === "failed") {
			emitQueue(ctx);
			// The client retries against what the message names, so the redacted file failure rides with the refusal instead of staying in the warn log.
			return errorEnvelope(500, "server_error", "internal_error", `failed to delete the stored output: ${redactText(removed.description)}`);
		}
	}
	// The marker and the reclaim of a job that can still run land in one store write, so no crash can leave a runnable job the dispatcher would still pay for; a job that already finished keeps its outcome.
	if (ctx.store.markJobDeleted(job.id) === null) return videoNotFound();
	emitQueue(ctx);
	return json({ id: job.id, object: "video", deleted: true }, 200);
}

function videoNotFound(): Response {
	return errorEnvelope(404, "invalid_request_error", "not_found", "video not found");
}

// Every way a completed video's collected output can fail to be servable answers the same failure, so a poller sees one outcome whichever check refused it.
function videoUnavailable(): Response {
	return errorEnvelope(400, "video_failed", "video_failed", "the collected video is not available");
}

// The façade answers only for the bearer identity that owns the job — it carries no admin identity — and a deleted video is gone for that client, so the status and content routes answer 404 instead of reporting a render outcome the client did not wait for.
function liveVideo(ctx: AppContext, id: string | undefined, user: User): Job | null {
	if (id === undefined || id.length === 0) return null;
	const job = ctx.queue.get(id);
	if (job === null) return null;
	if (job.ownerUserId !== user.id) return null;
	if (job.deletedAt !== null) return null;
	return job;
}

function videoResponse(ctx: AppContext, job: Job): Record<string, unknown> {
	return {
		id: job.id,
		object: "video",
		status: telaStatusOf(job.status),
		progress: progressOf(ctx, job),
		created_at: epochSeconds(job.submittedAt),
		completed_at: completedAt(job),
		frames: requestedFrames(job),
		error: telaError(job),
	};
}

// Only a job that reached completed has a completion moment: a restart stamps finished_at on a job it interrupts, and dating that as the completion of a video would report a render that never happened.
function completedAt(job: Job): number | null {
	if (job.status !== "completed" || job.finishedAt === null) return null;
	return epochSeconds(job.finishedAt);
}

// A job that a control-plane restart interrupted is still pending — the dispatcher's poll loop resumes or requeues it — so the façade reports it as queued for the client to poll rather than as a permanent failure.
function telaStatusOf(status: JobStatus): "queued" | "in_progress" | "completed" | "failed" {
	switch (status) {
		case "queued":
		case "interrupted":
			return "queued";
		case "running":
			return "in_progress";
		case "completed":
			return "completed";
		case "failed":
		case "cancelled":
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

// A stored timestamp that cannot be dated is reported as absent: substituting the current time would report a plausible wrong moment for the video.
function epochSeconds(value: string): number | null {
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) return null;
	return Math.floor(parsed / 1000);
}

function rejectBody(rejection: BodyRejection): BodyRead {
	switch (rejection.kind) {
		case "too-large":
			return {
				kind: "rejected",
				response: errorEnvelope(
					413,
					"invalid_request_error",
					"request_too_large",
					`request body exceeds ${MAX_TELA_BODY_BYTES / (1024 * 1024)} MiB`,
				),
			};
		case "invalid":
			return {
				kind: "rejected",
				response: errorEnvelope(400, "invalid_request_error", "invalid_request", rejection.message),
			};
	}
}

// An admitted request is charged before its body is read, so an over-quota caller is refused without a read while a body that arrives malformed still spends one.
async function readAdmittedBody(ctx: AppContext, req: Request, userId: number): Promise<BodyRead> {
	if (!ctx.submissions.admit(userId, ctx.now())) {
		await discardBody(() => req.body?.cancel());
		return {
			kind: "rejected",
			response: errorEnvelope(
				429,
				"rate_limit_error",
				"too_many_requests",
				"too many submissions; retry later",
			),
		};
	}
	return await readJsonBody(ctx, req);
}

// The parsed body holds every data-URI string the client sent, which is hundreds of MiB for a maximal submission, so the body is read and parsed in this one step: only the request's pass-through params and the decoded inputs leave it, and those strings are collectable before the inputs are written to disk.
async function readVideoRequest(ctx: AppContext, req: Request, userId: number): Promise<VideoRequest> {
	const body = await readAdmittedBody(ctx, req, userId);
	if (body.kind === "rejected") return body;
	if (!isRecord(body.value)) {
		return {
			kind: "rejected",
			response: errorEnvelope(400, "invalid_request_error", "invalid_request", "request body must be a JSON object"),
		};
	}
	const parsed = parseTelaRequest(body.value);
	if (parsed.kind === "invalid") {
		return {
			kind: "rejected",
			response: errorEnvelope(400, "invalid_request_error", "invalid_request", parsed.message, parsed.param),
		};
	}
	return parsed;
}

async function readJsonBody(ctx: AppContext, req: Request): Promise<BodyRead> {
	const read = await readTextLimited(req, {
		limitBytes: MAX_TELA_BODY_BYTES,
		deadline: { at: ctx.now() + MAX_TELA_BODY_READ_MS, now: ctx.now },
	});
	if (read.kind === "too-large") return rejectBody({ kind: "too-large" });
	if (read.kind === "timed-out") return rejectBody({ kind: "invalid", message: "request body read timed out" });
	const parsed = parseJsonText(read.text);
	if (parsed.kind === "not-json") return rejectBody({ kind: "invalid", message: "request body is not valid JSON" });
	return { kind: "ok", value: parsed.value };
}
