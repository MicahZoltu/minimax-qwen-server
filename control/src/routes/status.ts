import type { AppContext } from "../context.ts";
import { errorMessage } from "../logger.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { isSshError } from "../remote/ssh.ts";
import { redactText } from "../redaction.ts";
import { json, type Router } from "../router.ts";
import type { HostModelState, StatusSnapshot } from "../types.ts";
import { computeSpendCents, deriveInstance } from "./shared.ts";

// An empty model list means either that no read ran or that the read failed, so the failure carries its redacted reason for the snapshot while the full detail goes to the log.
type ModelsRead =
	| { kind: "ok"; models: HostModelState[] }
	| { kind: "failed"; reason: string };

// The host status provider owns the status.sh invocation and its script path, so this view reports the models that provider found rather than running the script itself; an unanswered or unreadable document leaves the snapshot without model rows.
async function readModels(ctx: AppContext): Promise<ModelsRead> {
	const record = ctx.provisioner.current();
	if (record === null || record.status !== "ready") return { kind: "ok", models: [] };
	try {
		return { kind: "ok", models: (await ctx.hostStatus.status()).models };
	} catch (error) {
		if (!isSshError(error)) throw error;
		const reason = errorMessage(error);
		ctx.logger.warn("host status read failed", { error: reason });
		return { kind: "failed", reason: redactText(reason) };
	}
}

export function registerStatus(router: Router<AppContext>): void {
	router.add(
		"POST",
		"/api/prerequisites",
		async (_req, _params, ctx) => {
			const report = await ctx.refreshPrerequisites();
			return json({ prerequisites: report });
		},
		{ admin: true },
	);

	router.add(
		"GET",
		"/api/logs",
		async (_req, _params, ctx) => {
			// Serves only the lines the logger's retain sink kept: redacted records, never a credential line, newest MAX_RETAINED_LOG_LINES of them.
			// Each retained line is capped at MAX_RETAINED_LOG_LINE_CHARS characters and carries a trailing `...` when it was cut.
			return json({ lines: ctx.logs.lines() }, 200, { "cache-control": "no-store" });
		},
		{ admin: true },
	);

	router.add("GET", "/api/status", async (_req, _params, ctx) => {
		// A settings write starts a probe in the background, so this read waits for the newest one: reading the stored report at once would answer with the snapshot that write invalidated.
		await ctx.probeSettled();
		const record = ctx.provisioner.current();
		const running = ctx.queue.list({ status: "running" }).length > 0;
		const derived = deriveInstance(
			record,
			running,
			ctx.now(),
			ctx.constants.watchdog.reminderMinutes[0] ?? ctx.constants.watchdog.idleMinutes,
		);
		const models = await readModels(ctx);
		const snapshot: StatusSnapshot = {
			instance: toInstanceView(record, derived),
			models: models.kind === "ok" ? models.models : [],
			modelsReadReason: models.kind === "failed" ? models.reason : null,
			queueDepth: ctx.queue.depth(),
			spendCents: computeSpendCents(record, ctx.now()),
			prerequisites: ctx.prerequisites.current(),
		};
		return json(snapshot);
	});
}
