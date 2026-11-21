import { hostScriptPath } from "../config.ts";
import type { AppContext } from "../context.ts";
import { parseJsonText } from "../json.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { shellQuote } from "../remote/ssh.ts";
import { json, type Router } from "../router.ts";
import type { ExecResult, ModelStatus, SshTransport, StatusSnapshot } from "../types.ts";
import { computeSpendCents, deriveInstance, isRecord } from "./shared.ts";

const STATUS_TIMEOUT_MS = 30_000;

export function parseModelStatuses(text: string): ModelStatus[] {
	const parsed = parseJsonText(text);
	if (parsed.kind !== "parsed") return [];
	if (!isRecord(parsed.value)) return [];
	const rawModels = parsed.value.models;
	if (!Array.isArray(rawModels)) return [];
	const models: ModelStatus[] = [];
	for (const entry of rawModels) {
		if (!isRecord(entry)) continue;
		if (typeof entry.name !== "string") continue;
		const health =
			entry.health === "ok" || entry.health === "starting" || entry.health === "down"
				? entry.health
				: "down";
		models.push({
			name: entry.name,
			container: typeof entry.container === "string" ? entry.container : entry.name,
			port: typeof entry.port === "number" ? entry.port : 0,
			running: entry.running === true,
			health,
			vramUsedMb: typeof entry.vram_used_mb === "number" ? entry.vram_used_mb : 0,
			vramUsedGb: typeof entry.vram_used_gb === "number" ? entry.vram_used_gb : 0,
		});
	}
	return models;
}

// The ssh transport reports connection and spawn failures only by rejecting and exposes no typed error, so this is the single boundary that turns a failed host probe into null; parsing stays outside it so a parser bug still fails fast.
async function probeHostScript(ssh: SshTransport, command: string): Promise<ExecResult | null> {
	try {
		return await ssh.exec(command, { timeoutMs: STATUS_TIMEOUT_MS });
	} catch (error) {
		if (error instanceof Error) return null;
		throw error;
	}
}

async function readModels(ctx: AppContext): Promise<ModelStatus[]> {
	const record = ctx.provisioner.current();
	if (record === null || record.status !== "ready") return [];
	const script = hostScriptPath(ctx.constants.host.payloadDir, ctx.constants.host.statusScript);
	const result = await probeHostScript(ctx.ssh, `${shellQuote(script)} --json`);
	if (result === null || result.code !== 0) return [];
	return parseModelStatuses(result.stdout);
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
			ctx.constants.watchdog.reminderMinutes[0] ?? ctx.constants.watchdog.idleMinutes,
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
