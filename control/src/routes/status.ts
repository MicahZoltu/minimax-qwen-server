import { hostScriptPath } from "../config.ts";
import type { AppContext } from "../context.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { shellQuote } from "../remote/ssh.ts";
import { json, type Router } from "../router.ts";
import type { ModelStatus, StatusSnapshot } from "../types.ts";
import { computeSpendCents, deriveInstance } from "./shared.ts";

const STATUS_TIMEOUT_MS = 30_000;

export function parseModelStatuses(text: string): ModelStatus[] {
	const parsed = JSON.parse(text) as { models?: unknown };
	if (!Array.isArray(parsed.models)) return [];
	const models: ModelStatus[] = [];
	for (const entry of parsed.models) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.name !== "string") continue;
		const health =
			record.health === "ok" || record.health === "starting" || record.health === "down"
				? record.health
				: "down";
		models.push({
			name: record.name,
			container: typeof record.container === "string" ? record.container : record.name,
			port: typeof record.port === "number" ? record.port : 0,
			running: record.running === true,
			health,
			vramUsedMb: typeof record.vram_used_mb === "number" ? record.vram_used_mb : 0,
			vramUsedGb: typeof record.vram_used_gb === "number" ? record.vram_used_gb : 0,
		});
	}
	return models;
}

async function readModels(ctx: AppContext): Promise<ModelStatus[]> {
	const record = ctx.provisioner.current();
	if (record === null || record.status !== "ready") return [];
	try {
		const script = hostScriptPath(
			ctx.settings.host.payloadDir,
			ctx.settings.host.statusScript,
		);
		const result = await ctx.ssh.exec(`${shellQuote(script)} --json`, {
			timeoutMs: STATUS_TIMEOUT_MS,
		});
		if (result.code !== 0) return [];
		return parseModelStatuses(result.stdout);
	} catch {
		return [];
	}
}

export function registerStatus(router: Router<AppContext>): void {
	router.add(
		"POST",
		"/api/prerequisites",
		async (_req, _params, ctx) => {
			const report = await ctx.reprobe();
			return json({ prerequisites: report });
		},
		{ admin: true },
	);

	router.add("GET", "/api/status", async (_req, _params, ctx) => {
		const record = ctx.provisioner.current();
		const running = ctx.queue.list({ status: "running" }).length > 0;
		const derived = deriveInstance(
			record,
			running,
			ctx.now(),
			ctx.settings.watchdog.reminderMinutes[0] ?? ctx.settings.watchdog.idleMinutes,
		);
		const snapshot: StatusSnapshot = {
			instance: toInstanceView(record, derived),
			models: await readModels(ctx),
			volume: ctx.provisioner.hostState()?.volume ?? null,
			queueDepth: ctx.queue.depth(),
			spendCents: computeSpendCents(record, ctx.now()),
			prerequisites: ctx.prerequisites.current(),
		};
		return json(snapshot);
	});
}
