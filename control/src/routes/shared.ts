import type { AccountsStore } from "../accounts.ts";
import type { AuthUser } from "../auth.ts";
import type { AppContext } from "../context.ts";
import { outputOfJob } from "../outputs.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { json, type RequestInfo } from "../router.ts";
import { outputView } from "../sse.ts";
import { createStagedInputDiscarder } from "../staged-inputs.ts";
import type {
	CancelOutcome,
	InstanceRecord,
	InstanceView,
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

// The /tela façade authenticates with a bearer secret alone rather than the session cookie, and this is the one reader of that header.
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

// The health poll, the session API, and the /tela façade read one rule for the queue depth cap, so the draining word the health poll reports is the refusal a full queue gives a submission.
export function queueAtCapacity(ctx: AppContext): boolean {
	return ctx.queue.depth() >= ctx.constants.queue.maxDepth;
}

// The session API's view of an output: the one output-view builder with the owner's username resolved, so no response reveals the engine video id behind it.
export function toOutputView(accounts: AccountsStore, output: Output): OutputView {
	return outputView(output, accounts.username(output.ownerUserId));
}

export function toJobView(accounts: AccountsStore, job: Job): JobView {
	const tag = typeof job.params.tag === "string" ? job.params.tag : null;
	const output = outputOfJob(job);
	return {
		...job,
		owner: accounts.username(job.ownerUserId),
		tag,
		outputs: output === null ? [] : [toOutputView(accounts, output)],
	};
}

export function emitQueue(ctx: AppContext): void {
	ctx.sse.emit({
		type: "queue.updated",
		jobs: ctx.queue.list().map((job) => toJobView(ctx.accounts, job)),
		depth: ctx.queue.depth(),
	});
}

// The staged bytes a settled or deleted job no longer needs are dropped here, so a long-running process holds no accumulation of media its jobs have finished with.
export function discardJobStagedInputs(ctx: AppContext, job: Job): void {
	createStagedInputDiscarder(ctx.stagedInputs, ctx.queue)(job);
}

// The one rule for cancelling a job, shared by the session API's cancel, the queue delete, and the /tela façade: the dispatcher owns an in-flight run, so a job it owns is only asked to stop and keeps the staged inputs it still needs; a queued, interrupted, or unowned running job is cancelled and its staged inputs released; a job that already finished keeps its outcome but still releases the staged inputs it no longer needs.
export function cancelJob(ctx: AppContext, job: Job): CancelOutcome {
	// This rule relies on the invariant that a job reads running exactly while the dispatcher owns that run: the claim and publish writes precede the run, and every active = null sits synchronously after a settle, so an await inserted between a settle and the active clear would leave a running job the dispatcher does not own.
	const outcome = ctx.dispatcher.cancel(job.id);
	if (outcome === "stopping") return "stopping";
	const current = ctx.queue.get(job.id) ?? job;
	discardJobStagedInputs(ctx, current);
	emitQueue(ctx);
	return outcome;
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
export function parseOwnerFilter(accounts: AccountsStore, raw: string | null): OwnerFilter {
	if (raw === null || raw.length === 0) return { kind: "all" };
	const id = Number(raw);
	if (Number.isInteger(id)) return { kind: "owner", ownerUserId: id };
	const found = accounts.getUserByUsername(raw);
	return found === null ? { kind: "none" } : { kind: "owner", ownerUserId: found.id };
}

// An admin lists every owner, a member lists only its own records, and a member's `?owner=` naming someone else matches nothing.
export function narrowOwnerFilter(caller: RecordCaller, requested: OwnerFilter): OwnerFilter {
	if (requested.kind === "none") return requested;
	if (caller.isAdmin) return requested;
	if (requested.kind === "owner" && !reachesOwner(caller, requested.ownerUserId)) return { kind: "none" };
	return { kind: "owner", ownerUserId: caller.id };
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

// The surface a route touches to reset the idle window the watchdog terminates on.
export interface IdleWindowTouch {
	touch(): void;
}

// Any authenticated request resets the idle window the watchdog terminates on, whatever the request was for, so the activity a signed-in caller makes needs only that caller to be signed in.
export function touch(info: RequestInfo, watchdog: IdleWindowTouch): void {
	if (info.user !== null) watchdog.touch();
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

// The one builder of the instance view the REST routes answer: the derived state from the shared work the instance holds, the failure that settled a torn-down record, and the idle window the watchdog would terminate the instance at, so every reader of the view counts down to the deadline the watchdog acts on.
export function instanceView(ctx: AppContext): InstanceView {
	const record = ctx.provisioner.current();
	const running = ctx.queue.list({ status: "running" }).length > 0;
	const derived = deriveInstance(
		record,
		running,
		ctx.now(),
		ctx.constants.watchdog.reminderMinutes[0] ?? ctx.constants.watchdog.idleMinutes,
	);
	return toInstanceView(record, derived, ctx.provisioner.settledError(), {
		deadlineMs: ctx.watchdog.idleDeadline(),
		timeoutMs: ctx.constants.watchdog.idleMinutes * 60_000,
		nowMs: ctx.now(),
	});
}

export function computeSpendCents(record: InstanceRecord | null, now: number): number | null {
	if (record === null || record.priceCentsPerHour === null || record.launchedAt === null) return null;
	const start = Date.parse(record.launchedAt);
	const end = record.terminatedAt !== null ? Date.parse(record.terminatedAt) : now;
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	const billedMinutes = Math.ceil(Math.max(0, end - start) / 60_000);
	return Math.ceil((billedMinutes * record.priceCentsPerHour) / 60);
}
