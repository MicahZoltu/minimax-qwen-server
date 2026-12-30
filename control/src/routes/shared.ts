import type { AuthUser } from "../auth.ts";
import { MAX_MEDIA_BYTES } from "../constants.ts";
import type { AppContext } from "../context.ts";
import type { Store } from "../db.ts";
import { sanitizeFilename } from "../models/support.ts";
import { confinedOutputPath } from "../path-guard.ts";
import { missingOutputReason } from "../outputs/reconcile.ts";
import { removeStoredOutput, type OutputRemovalResult } from "../outputs/removal.ts";
import { json, type RequestInfo } from "../router.ts";
import { outputView } from "../sse.ts";
import { createStagedInputDiscarder } from "../staged-inputs.ts";
import type {
	ActivityKind,
	CancelOutcome,
	InstanceRecord,
	Job,
	JobView,
	Output,
	OutputView,
	User,
} from "../types.ts";

export function errorResponse(message: string, status: number): Response {
	return json({ error: message }, status);
}

export function badRequest(message: string): Response {
	return errorResponse(message, 400);
}

export function notFound(message = "not found"): Response {
	return errorResponse(message, 404);
}

export function forbidden(message = "forbidden"): Response {
	return errorResponse(message, 403);
}

export function conflict(message: string): Response {
	return errorResponse(message, 409);
}

export function requireUser(info: RequestInfo): AuthUser {
	if (info.user === null) throw new Error("authenticated route invoked without a user");
	return info.user;
}

// One parser for both bearer boundaries — the session router's launch-token endpoints and the /tela façade — so they cannot disagree about what a bearer header is.
export function bearerToken(req: Request): string | null {
	const header = req.headers.get("authorization");
	if (header === null) return null;
	const matched = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
	if (matched === null) return null;
	const token = matched[1] ?? "";
	return token.length > 0 ? token : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOneOf<Value extends string>(value: unknown, allowed: readonly Value[]): value is Value {
	return typeof value === "string" && allowed.some((allowedValue) => allowedValue === value);
}

export function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	if (typeof error !== "object") return false;
	if (error === null) return false;
	if (!("code" in error)) return false;
	if (typeof error.code !== "string") return false;
	return true;
}

// The health poll, the session API, and the /tela façade read one rule for the queue depth cap, so the draining word the health poll reports is the refusal a full queue gives a submission.
export function queueAtCapacity(ctx: AppContext): boolean {
	return ctx.queue.depth() >= ctx.constants.queue.maxDepth;
}

// The session API's view of a stored output row: the one output-view builder with the owner's username resolved, so no response reveals where the control plane keeps the media.
export function toOutputView(store: Store, output: Output): OutputView {
	return outputView(output, store.username(output.ownerUserId));
}

export function toJobView(store: Store, job: Job): JobView {
	const tag = typeof job.params.tag === "string" ? job.params.tag : null;
	return {
		...job,
		owner: store.username(job.ownerUserId),
		tag,
		outputs: store.listOutputs({ jobId: job.id }).map((output) => toOutputView(store, output)),
	};
}

export function emitQueue(ctx: AppContext): void {
	ctx.sse.emit({
		type: "queue.updated",
		jobs: ctx.queue.list().map((job) => toJobView(ctx.store, job)),
		depth: ctx.queue.depth(),
	});
}

// Staged-input cleanup is best-effort once the job's fate is settled: a failed removal is logged rather than failing a request whose cancel and output deletion already happened.
export async function discardJobStagedInputs(ctx: AppContext, job: Job): Promise<void> {
	const result = await createStagedInputDiscarder(ctx.files, ctx.paths.inputs, ctx.store)(job);
	if (result.kind === "failed") {
		ctx.logger.warn("staged input cleanup failed", { jobId: job.id, error: result.description });
	}
}

// The one rule for cancelling a job, shared by the session API's cancel, the queue delete, and the /tela façade: the dispatcher owns an in-flight run, so a job it owns is only asked to stop and keeps the staged inputs it still needs; a queued, interrupted, or unowned running job is cancelled and its staged inputs released; a job that already finished keeps its outcome but still releases the staged inputs it no longer needs.
export async function cancelJob(ctx: AppContext, job: Job): Promise<CancelOutcome> {
	// This rule relies on the invariant that a job row reads running exactly while the dispatcher owns that run: the claim and publish writes precede the run, and every active = null sits synchronously after a settle, so an await inserted between a settle and the active clear would leave a running row the dispatcher does not own.
	const outcome = ctx.dispatcher.cancel(job.id);
	if (outcome === "stopping") return "stopping";
	const current = ctx.queue.get(job.id) ?? job;
	await discardJobStagedInputs(ctx, current);
	emitQueue(ctx);
	return outcome;
}

export type OutputContentAccess =
	| { kind: "not-found" }
	| { kind: "not-ready"; output: Output }
	| { kind: "lost"; output: Output; reason: string }
	| { kind: "available"; output: Output; path: string };

export type OutputStreamOpen =
	| { kind: "ready"; stream: ReadableStream<Uint8Array>; size: number }
	| { kind: "too-large"; limitBytes: number };

// The one path that puts stored output bytes on a response: the /tela façade and the session API serve the same files, so both stream them and both refuse a file over the media cap instead of reading it into memory.
export function openOutputStream(ctx: AppContext, path: string): OutputStreamOpen {
	const file = ctx.files.streamFile(path);
	if (file.size > MAX_MEDIA_BYTES) return { kind: "too-large", limitBytes: MAX_MEDIA_BYTES };
	return { kind: "ready", stream: file.stream, size: file.size };
}

// The stored media type is the engine's, so the bytes leave as a download that a browser may not sniff into a type of its own choosing.
export function outputDownloadHeaders(output: Output, sizeBytes: number): Record<string, string> {
	return {
		"content-type": output.mime,
		"content-disposition": `attachment; filename="${sanitizeFilename(output.filename)}"`,
		"x-content-type-options": "nosniff",
		"content-length": String(sizeBytes),
		"cache-control": "private, max-age=0",
	};
}

export interface RecordCaller {
	id: number;
	isAdmin: boolean;
}

// The one ownership rule for a job or an output, applied by the session API's read, write, and list routes: an admin identity reaches any member's record, and every other identity reaches only its own. The /tela façade authenticates one user's Tela secret and carries no admin identity, so it reaches only that user's records.
export function reachesOwner(caller: RecordCaller, ownerUserId: number): boolean {
	return caller.isAdmin || ownerUserId === caller.id;
}

export type OwnerFilter =
	| { kind: "all" }
	| { kind: "owner"; ownerUserId: number }
	| { kind: "none" };

// A numeric `?owner=` value is a user id, anything else a username that matches no records when unknown.
export function parseOwnerFilter(store: Store, raw: string | null): OwnerFilter {
	if (raw === null || raw.length === 0) return { kind: "all" };
	const id = Number(raw);
	if (Number.isInteger(id)) return { kind: "owner", ownerUserId: id };
	const found = store.getUserByUsername(raw);
	return found === null ? { kind: "none" } : { kind: "owner", ownerUserId: found.id };
}

// An admin lists every owner, a member lists only its own records, and a member's `?owner=` naming someone else matches nothing.
export function narrowOwnerFilter(caller: RecordCaller, requested: OwnerFilter): OwnerFilter {
	if (requested.kind === "none") return requested;
	if (caller.isAdmin) return requested;
	if (requested.kind === "owner" && !reachesOwner(caller, requested.ownerUserId)) return { kind: "none" };
	return { kind: "owner", ownerUserId: caller.id };
}

function emitOutputLost(ctx: AppContext, lost: Output): void {
	ctx.sse.emit({
		type: "output.updated",
		output: outputView(lost, ctx.store.username(lost.ownerUserId)),
	});
	if (lost.jobId !== null) {
		const job = ctx.store.getJob(lost.jobId);
		if (job !== null) {
			ctx.sse.emit({
				type: "job.updated",
				jobId: job.id,
				status: job.status,
				admittedAt: job.admittedAt,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt,
				error: job.error,
			});
		}
	}
}

export function resolveOutputForContent(ctx: AppContext, id: number): OutputContentAccess {
	const output = ctx.store.getOutput(id);
	if (output === null) return { kind: "not-found" };
	const path = confinedOutputPath(ctx.paths.outputs, output);
	if (output.state === "available" && (path === null || !ctx.files.exists(path))) {
		const reason = missingOutputReason(output);
		const lost = ctx.store.markOutputLost(output.id);
		if (lost !== null) emitOutputLost(ctx, lost);
		return { kind: "lost", output: lost ?? output, reason };
	}
	if (output.state === "copying") return { kind: "not-ready", output };
	if (output.state !== "available" || path === null) {
		return { kind: "lost", output, reason: `output "${output.filename}" is lost` };
	}
	return { kind: "available", output, path };
}

export async function deleteStoredOutput(ctx: AppContext, output: Output): Promise<OutputRemovalResult> {
	return removeStoredOutput(
		{ store: ctx.store, files: ctx.files, outputsDir: ctx.paths.outputs, logger: ctx.logger },
		output,
	);
}

export function userView(user: User): Omit<User, "passwordHash" | "telaSecretHash"> {
	return {
		id: user.id,
		username: user.username,
		isAdmin: user.isAdmin,
		disabled: user.disabled,
		mustChangePassword: user.mustChangePassword,
		telaSecretCreatedAt: user.telaSecretCreatedAt,
		createdAt: user.createdAt,
		updatedAt: user.updatedAt,
	};
}

export function touch(info: RequestInfo, kind: ActivityKind, watchdog: { touch(id: number, kind: ActivityKind, detail?: string): void }, detail?: string): void {
	if (info.user !== null) watchdog.touch(info.user.id, kind, detail);
}

export function deriveInstance(
	record: InstanceRecord | null,
	running: boolean,
	now: number,
	reminderMinutes: number,
): "busy" | "idle" | null {
	if (record === null || record.status !== "ready") return null;
	if (running) return "busy";
	if (record.idleSince === null) return null;
	const idleMs = now - Date.parse(record.idleSince);
	if (!Number.isFinite(idleMs)) return null;
	return idleMs >= reminderMinutes * 60_000 ? "idle" : null;
}

export function computeSpendCents(record: InstanceRecord | null, now: number): number | null {
	if (record === null || record.priceCentsPerHour === null || record.launchedAt === null) return null;
	const start = Date.parse(record.launchedAt);
	const end = record.terminatedAt !== null ? Date.parse(record.terminatedAt) : now;
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	const billedMinutes = Math.ceil(Math.max(0, end - start) / 60_000);
	return Math.ceil((billedMinutes * record.priceCentsPerHour) / 60);
}
