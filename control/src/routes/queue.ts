import type { AppContext } from "../context.ts";
import { MODEL_IDS } from "../model-identity.ts";
import { body, json, type Router } from "../router.ts";
import { parseTelaRequest } from "../tela-request.ts";
import type { NewJob } from "../types.ts";
import {
	badRequest,
	cancelJob,
	conflict,
	emitQueue,
	errorResponse,
	forbidden,
	isOneOf,
	isRecord,
	narrowOwnerFilter,
	notFound,
	queueAtCapacity,
	reachesOwner,
	requireUser,
	toJobView,
	touch,
} from "./shared.ts";
import { submitJob } from "./submission.ts";

// A move is answered with the order it produced and nothing of the job: the job may be another member's, so its params, remote id, and outputs are not this caller's to read.
function sharedOrder(ctx: AppContext, jobId: string): Record<string, unknown> {
	return { id: jobId, position: ctx.queue.get(jobId)?.position ?? null, depth: ctx.queue.depth() };
}

export function registerQueue(router: Router<AppContext>): void {
	router.add("GET", "/api/queue", (_req, _params, ctx, info) => {
		const owner = narrowOwnerFilter(requireUser(info), { kind: "all" });
		if (owner.kind === "none") return json({ jobs: [], items: [] });
		const jobs = ctx.queue
			.list(owner.kind === "owner" ? { ownerUserId: owner.ownerUserId } : {})
			.map((job) => toJobView(ctx.store, ctx.accounts, job));
		return json({ jobs, items: jobs });
	});

	router.add("POST", "/api/queue", async (req, _params, ctx, info) => {
		const payload = await body(req);
		const model = payload?.model;
		const kind = payload?.kind;
		const params = payload?.params;
		if (typeof model !== "string" || !isOneOf(model, MODEL_IDS)) {
			return badRequest("unknown model");
		}
		if (typeof kind !== "string" || kind.trim().length === 0) {
			return badRequest("kind is required");
		}
		if (!isRecord(params)) return badRequest("params must be an object");
		if (params.inputs !== undefined) {
			return badRequest("params.inputs is issued by the control plane and cannot be supplied");
		}
		if (!isRecord(params.request)) {
			return badRequest("params.request must be an object");
		}
		// The request is validated with the same parser the /tela façade uses, so a submitted job is checked here rather than by the consumers that read it back.
		const parsed = parseTelaRequest(params.request);
		if (parsed.kind === "invalid") {
			const detail = parsed.param === null ? parsed.message : `params.request.${parsed.param}: ${parsed.message}`;
			return badRequest(detail);
		}
		if (queueAtCapacity(ctx)) {
			return json({ error: "queue is full" }, 429);
		}
		const user = requireUser(info);
		// This route enqueues the same job type and provisions the same billed instance as the façade, so both spend one per-user submission window.
		if (!ctx.submissions.admit(user.id, ctx.now())) {
			return json({ error: "too many submissions; retry later" }, 429);
		}
		const outcome = await submitJob(ctx, user.id, parsed.inputs, (stagedInputs) => {
			const input: NewJob = {
				ownerUserId: user.id,
				model,
				kind,
				params: { ...params, request: parsed.request, inputs: stagedInputs },
			};
			if (typeof params.tag === "string") input.tag = params.tag;
			if (typeof params.priority === "number" && Number.isFinite(params.priority)) {
				input.priority = params.priority;
			}
			return input;
		});
		if (outcome.kind === "over-cap") return json({ error: outcome.message }, 429);
		if (outcome.kind === "stage-failed") {
			return errorResponse(`failed to stage the request inputs: ${outcome.message}`, 500);
		}
		return json({ job: toJobView(ctx.store, ctx.accounts, outcome.job) }, 201);
	});

	// Queue order is shared: one global sequence decides which job runs next, so any signed-in member may move a queued job. The rules that settle a job's fate — delete here, cancel and requeue on the job routes — are owner-or-admin instead.
	router.add("PATCH", "/api/queue/:id", async (req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		const payload = await body(req);
		const position = payload?.position;
		if (typeof position !== "number" || !Number.isInteger(position) || position < 0) {
			return badRequest("position must be a non-negative integer");
		}
		if (job.status !== "queued") return conflict("only queued jobs can be reordered");
		ctx.queue.reorder(job.id, position);
		touch(info, "queue-reorder", ctx.watchdog);
		emitQueue(ctx);
		return json(sharedOrder(ctx, job.id));
	});

	router.add("POST", "/api/queue/:id/bump", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (job.status !== "queued") return conflict("only queued jobs can be reordered");
		ctx.queue.reorder(job.id, 0);
		touch(info, "queue-reorder", ctx.watchdog);
		emitQueue(ctx);
		return json(sharedOrder(ctx, job.id));
	});

	router.add("DELETE", "/api/queue/:id", async (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (!reachesOwner(requireUser(info), job.ownerUserId)) return forbidden("not the job owner");
		const outcome = await cancelJob(ctx, job);
		// A running job belongs to the dispatcher, which settles it once the adapter stops, so the delete cannot reclaim it yet.
		if (outcome === "stopping") return conflict("job is still running");
		// A job the dispatcher already finished keeps its outcome and its staged inputs were already released by the shared rule, so the delete reports the same refusal the cancel route reports.
		if (outcome === "finished") return conflict("job already finished");
		return json({ ok: true });
	});
}
