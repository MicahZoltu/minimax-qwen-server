import type { AppContext } from "../context.ts";
import { errorMessage } from "../logger.ts";
import { body, json, type Router } from "../router.ts";
import type { BenchmarkSelection } from "../types.ts";

function parseSelection(payload: unknown): BenchmarkSelection {
	if (typeof payload !== "object" || payload === null) return {};
	const record = payload as Record<string, unknown>;
	const selection: BenchmarkSelection = {};
	if (Array.isArray(record.arms)) {
		selection.arms = record.arms.filter((value): value is string => typeof value === "string");
	}
	if (Array.isArray(record.cases)) {
		selection.cases = record.cases.filter((value): value is string => typeof value === "string");
	}
	if (typeof record.runs === "number" && Number.isFinite(record.runs)) {
		selection.runs = Math.floor(record.runs);
	}
	if (typeof record.force === "boolean") {
		selection.force = record.force;
	}
	return selection;
}

function unknownSelection(selection: BenchmarkSelection, ctx: AppContext): string | null {
	if (selection.arms !== undefined) {
		const known = new Set(ctx.arms.map((arm) => arm.id));
		for (const id of selection.arms) {
			if (!known.has(id)) return `unknown arm: ${id}`;
		}
	}
	if (selection.cases !== undefined && ctx.cases !== null) {
		const known = new Set(ctx.cases.manifest().cases.map((entry) => entry.id));
		for (const id of selection.cases) {
			if (!known.has(id)) return `unknown case: ${id}`;
		}
	}
	return null;
}

export function registerBenchmarkRoutes(router: Router, ctx: AppContext): void {
	router.add("GET", "/api/arms", () => json({ items: ctx.arms }));

	router.add("POST", "/api/benchmark/start", async (req) => {
		if (ctx.engine === null) return json({ error: "benchmark engine unavailable" }, 503);
		const selection = parseSelection(await body(req));
		const invalid = unknownSelection(selection, ctx);
		if (invalid !== null) return json({ error: invalid }, 400);
		try {
			const id = ctx.jobs.start("benchmark", { ...selection }, (handle) => ctx.engine!.run(selection, handle));
			return json({ id }, 202);
		} catch (err) {
			return json({ error: errorMessage(err) }, 409);
		}
	});

	router.add("POST", "/api/benchmark/stop", () => {
		ctx.engine?.stop();
		return json({ ok: true });
	});
}
