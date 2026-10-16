import type { AppContext } from "../context.ts";
import { json, type Router } from "../router.ts";
import type { Job, JobFilter, JobStatus, ModelId } from "../types.ts";
import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	requireUser,
	toJobView,
	touch,
} from "./shared.ts";

function emitQueue(ctx: AppContext): void {
	ctx.sse.emit({
		type: "queue.updated",
		jobs: ctx.queue.list().map((job) => toJobView(ctx.store, job)),
		depth: ctx.queue.depth(),
	});
}

const MODELS: readonly ModelId[] = ["h3", "qwen", "comfy"];
const STATUSES: readonly JobStatus[] = [
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
];
const TERMINAL: ReadonlySet<JobStatus> = new Set([
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);

interface LogLine {
	ts: string | null;
	stream: "stdout" | "stderr";
	line: string;
}

function jobLogLines(job: Job): LogLine[] {
	const lines: LogLine[] = [
		{ ts: job.submittedAt, stream: "stdout", line: `queued ${job.model}/${job.kind}` },
	];
	if (job.admittedAt !== null) lines.push({ ts: job.admittedAt, stream: "stdout", line: "admitted" });
	if (job.startedAt !== null) lines.push({ ts: job.startedAt, stream: "stdout", line: "started" });
	if (job.remoteId !== null) {
		lines.push({ ts: job.startedAt, stream: "stdout", line: `remote handle ${job.remoteId}` });
	}
	if (job.error !== null) lines.push({ ts: job.finishedAt, stream: "stderr", line: job.error });
	if (job.finishedAt !== null) {
		lines.push({ ts: job.finishedAt, stream: "stdout", line: `finished ${job.status}` });
	}
	return lines;
}

export function registerJobs(router: Router<AppContext>): void {
	router.add("GET", "/api/jobs", (req, _params, ctx) => {
		const url = new URL(req.url);
		const filter: JobFilter = {};
		const status = url.searchParams.get("status");
		if (status !== null) {
			if (!STATUSES.includes(status as JobStatus)) return badRequest("unknown status");
			filter.status = status as JobStatus;
		}
		const model = url.searchParams.get("model");
		if (model !== null) {
			if (!MODELS.includes(model as ModelId)) return badRequest("unknown model");
			filter.model = model as ModelId;
		}
		const owner = url.searchParams.get("owner");
		if (owner !== null && owner.length > 0) {
			const id = Number(owner);
			if (Number.isInteger(id)) {
				filter.ownerUserId = id;
			} else {
				const found = ctx.store.getUserByUsername(owner);
				if (found === null) return json({ jobs: [], items: [] });
				filter.ownerUserId = found.id;
			}
		}
		const jobs = ctx.queue.list(filter).map((job) => toJobView(ctx.store, job));
		return json({ jobs, items: jobs });
	});

	router.add("GET", "/api/jobs/:id", (_req, params, ctx) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		return json(toJobView(ctx.store, job));
	});

	router.add("GET", "/api/jobs/:id/log", (_req, params, ctx) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		return json({ jobId: job.id, lines: jobLogLines(job) });
	});

	router.add("POST", "/api/jobs/:id/cancel", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		const user = requireUser(info);
		if (job.ownerUserId !== user.id && !user.isAdmin) return forbidden("not the job owner");
		if (TERMINAL.has(job.status)) return conflict("job already finished");
		ctx.dispatcher.cancel(job.id);
		const updated = ctx.queue.get(job.id);
		return json({ job: updated === null ? null : toJobView(ctx.store, updated) });
	});

	router.add("POST", "/api/jobs/:id/requeue", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		const user = requireUser(info);
		if (job.ownerUserId !== user.id && !user.isAdmin) return forbidden("not the job owner");
		if (job.status !== "interrupted" && job.status !== "failed") {
			return conflict("only interrupted or failed jobs can be requeued");
		}
		const cap = ctx.settings.queue.maxAttempts;
		const attempt = job.attempt + 1;
		if (attempt >= cap) {
			ctx.queue.setStatus(job.id, "failed", {
				attempt,
				error: `attempt cap (${cap}) reached`,
				finishedAt: new Date(ctx.now()).toISOString(),
			});
			emitQueue(ctx);
			const capped = ctx.queue.get(job.id);
			return json(
				{
					error: `attempt cap (${cap}) reached; job failed`,
					job: capped === null ? null : toJobView(ctx.store, capped),
				},
				409,
			);
		}
		ctx.queue.setStatus(job.id, "queued", {
			attempt,
			remoteId: null,
			admittedAt: null,
			startedAt: null,
			finishedAt: null,
			error: null,
		});
		touch(info, "submit", ctx.watchdog);
		emitQueue(ctx);
		void ctx.dispatcher.pump();
		const updated = ctx.queue.get(job.id);
		return json({ job: updated === null ? null : toJobView(ctx.store, updated) });
	});
}
