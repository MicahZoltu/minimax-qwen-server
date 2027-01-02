import type { AppContext } from "../context.ts";
import { MODEL_IDS } from "../model-identity.ts";
import { redactText } from "../redaction.ts";
import { json, requestUrl, type Router } from "../router.ts";
import type { OutputFilter, OutputState } from "../types.ts";
import {
	badRequest,
	deleteStoredOutput,
	errorResponse,
	forbidden,
	isOneOf,
	narrowOwnerFilter,
	notFound,
	openOutputStream,
	outputDownloadHeaders,
	parseOwnerFilter,
	reachesOwner,
	requireUser,
	resolveOutputForContent,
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
		const outputs = ctx.store.listOutputs(filter).map((output) => toOutputView(ctx.accounts, output));
		return json({ outputs, items: outputs });
	});

	router.add("GET", "/api/outputs/:id", (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = ctx.store.getOutput(id);
		if (output === null) return notFound("output not found");
		const signedIn = requireUser(info);
		if (!reachesOwner(signedIn, output.ownerUserId)) return forbidden("not the output owner");
		return json(toOutputView(ctx.accounts, output));
	});

	router.add("DELETE", "/api/outputs/:id", async (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const output = ctx.store.getOutput(id);
		if (output === null) return notFound("output not found");
		const user = requireUser(info);
		if (!reachesOwner(user, output.ownerUserId)) return forbidden("not the output owner");
		const removed = await deleteStoredOutput(ctx, output);
		if (removed.kind === "not-found") return notFound("output not found");
		// The file failure is what the operator has to act on, so its redacted description travels with the refusal instead of staying in the warn log the caller cannot see.
		if (removed.kind === "failed") {
			return errorResponse(`failed to remove the stored output: ${redactText(removed.description)}`, 500);
		}
		return json({ ok: true });
	});

	router.add("GET", "/api/outputs/:id/content", (_req, params, ctx, info) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return badRequest("invalid output id");
		const stored = ctx.store.getOutput(id);
		if (stored === null) return notFound("output not found");
		// Ownership is checked before the output is resolved: resolving a missing file marks the row lost and emits events for it, so another member's request must not cause that state change.
		const user = requireUser(info);
		if (!reachesOwner(user, stored.ownerUserId)) return forbidden("not the output owner");
		const access = resolveOutputForContent(ctx, id);
		if (access.kind === "not-found") return notFound("output not found");
		if (access.kind === "not-ready") return errorResponse("output is not available", 410);
		if (access.kind === "lost") return errorResponse(access.reason, 410);
		const output = access.output;
		const opened = openOutputStream(ctx, access.path);
		if (opened.kind === "too-large") {
			return errorResponse(`the output exceeds ${opened.limitBytes / (1024 * 1024)} MiB`, 500);
		}
		touch(info, "output-view", ctx.watchdog);
		return new Response(opened.stream, {
			headers: outputDownloadHeaders(output, opened.size),
		});
	});
}
