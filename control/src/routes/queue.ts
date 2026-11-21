import type { AppContext } from "../context.ts";
import { body, json, type Router } from "../router.ts";
import type { ModelId, NewJob } from "../types.ts";
import {
	badRequest,
	conflict,
	forbidden,
	isOneOf,
	isRecord,
	notFound,
	requireUser,
	toJobView,
	touch,
} from "./shared.ts";

const MODELS: readonly ModelId[] = ["comfy"];

function emitQueue(ctx: AppContext): void {
	ctx.sse.emit({
		type: "queue.updated",
		jobs: ctx.queue.list().map((job) => toJobView(ctx.store, job)),
		depth: ctx.queue.depth(),
	});
}

export function registerQueue(router: Router<AppContext>): void {
	router.add("GET", "/api/queue", (_req, _params, ctx) => {
		const jobs = ctx.queue.list().map((job) => toJobView(ctx.store, job));
		return json({ jobs, items: jobs });
	});

	router.add("POST", "/api/queue", async (req, _params, ctx, info) => {
		const payload = await body<Record<string, unknown>>(req);
		const model = payload?.model;
		const kind = payload?.kind;
		const params = payload?.params;
		if (typeof model !== "string" || !isOneOf(model, MODELS)) {
			return badRequest("model must be comfy");
		}
		if (typeof kind !== "string" || kind.trim().length === 0) {
			return badRequest("kind is required");
		}
		if (!isRecord(params)) return badRequest("params must be an object");
		if (!isRecord(params.graph)) {
			return badRequest("params.graph must be a ComfyUI API prompt object");
		}
		if (ctx.queue.depth() >= ctx.constants.queue.maxDepth) {
			return json({ error: "queue is full" }, 429);
		}
		const user = requireUser(info);
		const input: NewJob = {
			ownerUserId: user.id,
			model,
			kind,
			params,
		};
		if (typeof params.tag === "string") input.tag = params.tag;
		if (typeof params.priority === "number" && Number.isFinite(params.priority)) {
			input.priority = params.priority;
		}
		const job = ctx.queue.enqueue(input);
		touch(info, "submit", ctx.watchdog);
		emitQueue(ctx);
		void ctx.dispatcher.pump();
		return json({ job: toJobView(ctx.store, job) }, 201);
	});

	router.add("PATCH", "/api/queue/:id", async (req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		const payload = await body<Record<string, unknown>>(req);
		const position = payload?.position;
		if (typeof position !== "number" || !Number.isInteger(position) || position < 0) {
			return badRequest("position must be a non-negative integer");
		}
		if (job.status !== "queued") return conflict("only queued jobs can be reordered");
		ctx.queue.reorder(job.id, position);
		touch(info, "queue-reorder", ctx.watchdog);
		emitQueue(ctx);
		const updated = ctx.queue.get(job.id);
		return json({ job: updated === null ? null : toJobView(ctx.store, updated) });
	});

	router.add("POST", "/api/queue/:id/bump", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		if (job.status !== "queued") return conflict("only queued jobs can be reordered");
		ctx.queue.reorder(job.id, 0);
		touch(info, "queue-reorder", ctx.watchdog);
		emitQueue(ctx);
		const updated = ctx.queue.get(job.id);
		return json({ job: updated === null ? null : toJobView(ctx.store, updated) });
	});

	router.add("DELETE", "/api/queue/:id", (_req, params, ctx, info) => {
		const job = ctx.queue.get(params.id ?? "");
		if (job === null) return notFound("job not found");
		const user = requireUser(info);
		if (job.ownerUserId !== user.id && !user.isAdmin) return forbidden("not the job owner");
		if (!ctx.queue.cancel(job.id)) return conflict("job is not queued");
		emitQueue(ctx);
		return json({ ok: true });
	});
}
