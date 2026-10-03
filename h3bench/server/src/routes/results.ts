import { resolve, sep } from "node:path";
import type { AppContext } from "../context.ts";
import { aggregate } from "../pipeline/metrics.ts";
import { json, type Router } from "../router.ts";

function runFilename(armId: string, caseId: string, runIndex: number): string {
	return `${armId}-${caseId}-run${runIndex}.mp4`;
}

function safeFilename(name: string): string {
	return name.replace(/[\u0000-\u001f\u007f"\\]/g, "_");
}

export function registerResultRoutes(router: Router, ctx: AppContext): void {
	router.add("GET", "/api/runs", (req) => {
		const url = new URL(req.url);
		const filter: { armId?: string; caseId?: string; partition?: string } = {};
		const arm = url.searchParams.get("arm");
		const caseId = url.searchParams.get("case");
		const partition = url.searchParams.get("partition");
		if (arm !== null && arm.length > 0) filter.armId = arm;
		if (caseId !== null && caseId.length > 0) filter.caseId = caseId;
		if (partition !== null && partition.length > 0) filter.partition = partition;
		return json({ items: ctx.store.listRuns(filter) });
	});

	router.add("GET", "/api/results/summary", () => json({ items: aggregate(ctx.store.listRuns({})) }));

	router.add("GET", "/api/runs/:id/output", async (_req, params) => {
		const id = Number(params.id);
		if (!Number.isInteger(id)) return json({ error: "not found" }, 404);
		const run = ctx.store.getRun(id);
		if (run === null || run.outputPath === null) return json({ error: "not found" }, 404);
		const root = resolve(ctx.paths.outputs);
		const target = resolve(run.outputPath);
		if (target !== root && !target.startsWith(root + sep)) return json({ error: "not found" }, 404);
		const file = Bun.file(target);
		if (!(await file.exists())) return json({ error: "not found" }, 404);
		return new Response(file, {
			headers: {
				"content-type": "video/mp4",
				"content-disposition": `attachment; filename="${safeFilename(runFilename(run.armId, run.caseId, run.runIndex))}"`,
			},
		});
	});
}
