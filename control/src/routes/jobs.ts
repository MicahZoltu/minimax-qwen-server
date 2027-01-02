import type { AppContext } from "../context.ts";
import { MODEL_IDS } from "../model-identity.ts";
import { json, requestUrl, type Router } from "../router.ts";
import type { Job, JobFilter, JobStatus } from "../types.ts";
import {
	badRequest,
	cancelJob,
	conflict,
	forbidden,
	isOneOf,
	narrowOwnerFilter,
	notFound,
	parseOwnerFilter,
	reachesOwner,
	requireUser,
	toJobView,
	touch,
} from "./shared.ts";

const STATUSES: readonly JobStatus[] = [
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
];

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
	router.add("GET", "/api/jobs", (req, _params, ctx, info) => {
		const url = requestUrl(req.url);
		const filter: JobFilter = {};
		const status = url.searchParams.get("status");
		if (status !== null) {
			if (!isOneOf(status, STATUSES)) return badRequest("unknown status");
			filter.status = status;
		}
		const model = url.searchParams.get("model");
		if (model !== null) {
			if (!isOneOf(model, MODEL_IDS)) return badRequest("unknown model");
			filter.model = model;
		}
		const owner = narrowOwnerFilter(requireUser(info), parseOwnerFilter(ctx.accounts, url.searchParams.get("owner")));
		if (owner.kind === "none") return json({ jobs: [], items: [] });
		if (owner.kind === "owner") filter.ownerUserId = owner.ownerUserId;
		const jobs = ctx.queue.list(filter).map((job) => toJobView(ctx.store, ctx.accounts, job));
		return json({ jobs, items: jobs });
	});

	router.add("GET", "/api/jobs/:id", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (!reachesOwner(requireUser(info), job.ownerUserId)) return forbidden("not the job owner");
		return json(toJobView(ctx.store, ctx.accounts, job));
	});

	router.add("GET", "/api/jobs/:id/log", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (!reachesOwner(requireUser(info), job.ownerUserId)) return forbidden("not the job owner");
		return json({ jobId: job.id, lines: jobLogLines(job) });
	});

	router.add("POST", "/api/jobs/:id/cancel", async (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (!reachesOwner(requireUser(info), job.ownerUserId)) return forbidden("not the job owner");
		const outcome = await cancelJob(ctx, job);
		if (outcome === "finished") return conflict("job already finished");
		if (outcome === "stopping") return conflict("job is still running");
		const updated = ctx.queue.get(job.id);
		return json({ job: updated === null ? null : toJobView(ctx.store, ctx.accounts, updated) });
	});

	router.add("POST", "/api/jobs/:id/requeue", async (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (!reachesOwner(requireUser(info), job.ownerUserId)) return forbidden("not the job owner");
		// A failed job is permanently finished and its staged inputs are already released, so requeueing it would run the request without its media; only an interrupted job still holds everything it names.
		if (job.status !== "interrupted") return conflict("only interrupted jobs can be requeued");
		// The dispatcher owns the attempt cap and the staged-input lifecycle, so the route only maps its decision onto a response.
		const outcome = await ctx.dispatcher.requeue(job);
		if (outcome.kind === "exhausted") {
			return json(
				{
					error: outcome.job.error ?? "attempt cap reached; job failed",
					job: toJobView(ctx.store, ctx.accounts, outcome.job),
				},
				409,
			);
		}
		if (outcome.kind === "refused") return conflict("the job already reached a terminal status");
		touch(info, "submit", ctx.watchdog);
		void ctx.dispatcher.pump();
		return json({ job: toJobView(ctx.store, ctx.accounts, outcome.job) });
	});
}
