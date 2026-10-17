import type { AuthUser } from "../auth.ts";
import type { Store } from "../db.ts";
import { json, type RequestInfo } from "../router.ts";
import type {
	ActivityKind,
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

export type JsonTextParseResult =
	| { readonly kind: "parsed"; readonly value: unknown }
	| { readonly kind: "not-json"; readonly description: string };

// JSON.parse reports malformed input only by throwing, so this single boundary turns that failure into a typed result; any other exception is a programming error and propagates.
export function parseJsonText(text: string): JsonTextParseResult {
	try {
		return { kind: "parsed", value: JSON.parse(text) };
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof RangeError) {
			return { kind: "not-json", description: error.message };
		}
		throw error;
	}
}

export function ownerName(store: Store, userId: number): string {
	return store.getUser(userId)?.username ?? `user-${userId}`;
}

export function toOutputView(store: Store, output: Output): OutputView {
	return { ...output, owner: ownerName(store, output.ownerUserId) };
}

export function toJobView(store: Store, job: Job): JobView {
	const tag = typeof job.params.tag === "string" ? job.params.tag : null;
	return {
		...job,
		owner: ownerName(store, job.ownerUserId),
		tag,
		outputs: store.listOutputs({ jobId: job.id }).map((output) => toOutputView(store, output)),
	};
}

export function userView(user: User): Omit<User, "passwordHash"> {
	return {
		id: user.id,
		username: user.username,
		isAdmin: user.isAdmin,
		disabled: user.disabled,
		mustChangePassword: user.mustChangePassword,
		createdAt: user.createdAt,
		updatedAt: user.updatedAt,
	};
}

export function touch(info: RequestInfo, kind: ActivityKind, watchdog: { touch(id: number, kind: ActivityKind): void }): void {
	if (info.user !== null) watchdog.touch(info.user.id, kind);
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
