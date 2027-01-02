import type { AppContext } from "../context.ts";
import { MODEL_IDS } from "../model-identity.ts";
import { deleteOutput, getOutput, listOutputs } from "../outputs.ts";
import { json, requestUrl, type Router } from "../router.ts";
import type { OutputFilter, OutputState } from "../types.ts";
import {
	badRequest,
	errorResponse,
	forbidden,
	isOneOf,
	narrowOwnerFilter,
	notFound,
	parseOwnerFilter,
	reachesOwner,
	requireUser,
	toOutputView,
	touch,
} from "./shared.ts";

const STATES: readonly OutputState[] = ["copying", "available", "lost"];

export function registerOutputs(router: Router<AppContext>): void {
	router.add("GET", "/api/outputs", (req, _params, ctx, info) => {
		const url = requestUrl(req.url);
		const filter: OutputFilter = {};
		const model = url.searchParams.get("model");
		if (model !== null) {
			if (!isOneOf(model, MODEL_IDS)) return badRequest("unknown model");
			filter.model = model;
		}
		const status = url.searchParams.get("status");
		if (status !== null) {
			if (!isOneOf(status, STATES)) return badRequest("unknown status");
			filter.state = status;
		}
		const owner = narrowOwnerFilter(requireUser(info), parseOwnerFilter(ctx.accounts, url.searchParams.get("owner")));
		if (owner.kind === "none") return json({ outputs: [], items: [] });
		if (owner.kind === "owner") filter.ownerUserId = owner.ownerUserId;
		const outputs = listOutputs(ctx.queue, filter).map((output) => toOutputView(ctx.accounts, output));
		return json({ outputs, items: outputs });
	});

	router.add("GET", "/api/outputs/:id", (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = getOutput(ctx.queue, id);
		if (output === null) return notFound("output not found");
		const signedIn = requireUser(info);
		if (!reachesOwner(signedIn, output.ownerUserId)) return forbidden("not the output owner");
		return json(toOutputView(ctx.accounts, output));
	});

	router.add("DELETE", "/api/outputs/:id", (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = getOutput(ctx.queue, id);
		if (output === null) return notFound("output not found");
		const user = requireUser(info);
		if (!reachesOwner(user, output.ownerUserId)) return forbidden("not the output owner");
		if (!deleteOutput(ctx.queue, id)) return notFound("output not found");
		return json({ ok: true });
	});

	router.add("GET", "/api/outputs/:id/content", async (req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const user = requireUser(info);
		const output = getOutput(ctx.queue, id);
		if (output === null) return notFound("output not found");
		// Ownership is settled before the engine is asked for anything, so another member's request never reaches the instance.
		if (!reachesOwner(user, output.ownerUserId)) return forbidden("not the output owner");
		const proxied = await ctx.contentProxy.proxy({
			videoId: output.videoId,
			filename: output.filename,
			mime: output.mime,
			signal: req.signal,
		});
		if (proxied.kind === "unavailable") return errorResponse(proxied.reason, 410);
		if (proxied.kind === "too-large") {
			return errorResponse(`the video exceeds ${proxied.limitBytes / (1024 * 1024)} MiB`, 500);
		}
		if (proxied.kind === "busy") return errorResponse("too many video streams are in flight; retry later", 503);
		if (proxied.kind === "upstream-failed") return errorResponse(proxied.reason, 502);
		touch(info, "output-view", ctx.watchdog);
		return new Response(proxied.stream, { headers: proxied.headers });
	});
}
