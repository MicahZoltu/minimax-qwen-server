import type { AppContext } from "../context.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { isSshError } from "../remote/ssh.ts";
import { json, type Router } from "../router.ts";
import type { HostModelState, StatusSnapshot } from "../types.ts";
import { computeSpendCents, deriveInstance } from "./shared.ts";

// The host status provider owns the status.sh invocation and its script path, so this view reports the models that provider found rather than running the script itself; an unanswered or unreadable document leaves the snapshot without model rows.
async function readModels(ctx: AppContext): Promise<HostModelState[]> {
	const record = ctx.provisioner.current();
	if (record === null || record.status !== "ready") return [];
	try {
		return (await ctx.hostStatus.status()).models;
	} catch (error) {
		if (!isSshError(error)) throw error;
		return [];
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
		const snapshot: StatusSnapshot = {
			instance: toInstanceView(record, derived),
			models: await readModels(ctx),
			queueDepth: ctx.queue.depth(),
			spendCents: computeSpendCents(record, ctx.now()),
			prerequisites: ctx.prerequisites.current(),
		};
		return json(snapshot);
	});
}
