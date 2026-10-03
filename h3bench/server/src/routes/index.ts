import type { AppContext } from "../context.ts";
import type { Router } from "../router.ts";
import { registerBenchmarkRoutes } from "./benchmark.ts";
import { registerCaseRoutes } from "./cases.ts";
import { registerCoreRoutes } from "./core.ts";
import { registerResultRoutes } from "./results.ts";

export function registerRoutes(router: Router, ctx: AppContext): void {
	registerCoreRoutes(router, ctx);
	registerCaseRoutes(router, ctx);
	registerBenchmarkRoutes(router, ctx);
	registerResultRoutes(router, ctx);
}
