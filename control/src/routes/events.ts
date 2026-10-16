import type { AppContext } from "../context.ts";
import type { Router } from "../router.ts";

export function registerEvents(router: Router<AppContext>): void {
	router.add("GET", "/api/events", (req, _params, ctx) => ctx.sse.stream(req));
}
