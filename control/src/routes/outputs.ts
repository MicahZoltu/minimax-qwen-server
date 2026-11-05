import type { AppContext } from "../context.ts";
import { json, type Router } from "../router.ts";
import type { ModelId, OutputFilter, OutputState } from "../types.ts";
import {
	badRequest,
	errorResponse,
	forbidden,
	isOneOf,
	notFound,
	requireUser,
	toOutputView,
	touch,
} from "./shared.ts";

const MODELS: readonly ModelId[] = ["h3", "qwen", "comfy"];
const STATES: readonly OutputState[] = ["copying", "available", "lost"];

function safeFilename(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]+/g, "_");
}

export function registerOutputs(router: Router<AppContext>): void {
	router.add("GET", "/api/outputs", (req, _params, ctx) => {
		const url = new URL(req.url);
		const filter: OutputFilter = {};
		const model = url.searchParams.get("model");
		if (model !== null) {
			if (!isOneOf(model, MODELS)) return badRequest("unknown model");
			filter.model = model;
		}
		const status = url.searchParams.get("status");
		if (status !== null) {
			if (!isOneOf(status, STATES)) return badRequest("unknown status");
			filter.state = status;
		}
		const user = url.searchParams.get("user");
		if (user !== null && user.length > 0) {
			const id = Number(user);
			if (Number.isInteger(id)) {
				filter.ownerUserId = id;
			} else {
				const found = ctx.store.getUserByUsername(user);
				if (found === null) return json({ outputs: [], items: [] });
				filter.ownerUserId = found.id;
			}
		}
		const outputs = ctx.store.listOutputs(filter).map((output) => toOutputView(ctx.store, output));
		return json({ outputs, items: outputs });
	});

	router.add("GET", "/api/outputs/:id", (_req, params, ctx) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = ctx.store.getOutput(id);
		if (output === null) return notFound("output not found");
		return json(toOutputView(ctx.store, output));
	});

	router.add("DELETE", "/api/outputs/:id", (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = ctx.store.getOutput(id);
		if (output === null) return notFound("output not found");
		const user = requireUser(info);
		if (output.ownerUserId !== user.id && !user.isAdmin) {
			return forbidden("not the output owner");
		}
		if (!ctx.store.deleteOutput(id)) return notFound("output not found");
		return json({ ok: true });
	});

	router.add("GET", "/api/outputs/:id/content", async (req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = ctx.store.getOutput(id);
		if (output === null) return notFound("output not found");
		if (
			output.state === "available" &&
			(output.localPath === null || !ctx.files.exists(output.localPath))
		) {
			const lostAt = new Date(ctx.now()).toISOString();
			const reason =
				output.localPath === null
					? `output "${output.filename}" is lost: no local path is recorded`
					: `output "${output.filename}" is lost: local file is missing`;
			const lost = ctx.store.markOutputLost(output.id, reason, lostAt);
			if (lost !== null) {
				ctx.sse.emit({
					type: "output.updated",
					output: toOutputView(ctx.store, lost),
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
			return errorResponse("output is lost: local file is missing", 410);
		}
		if (output.state !== "available" || output.localPath === null) {
			return errorResponse("output is not available", 410);
		}
		touch(info, "output-view", ctx.watchdog);
		return new Response(req.method === "HEAD" ? null : await ctx.files.readFile(output.localPath), {
			headers: {
				"content-type": output.mime,
				"content-disposition": `attachment; filename="${safeFilename(output.filename)}"`,
				"cache-control": "private, max-age=0",
			},
		});
	});
}
