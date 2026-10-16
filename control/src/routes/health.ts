import type { AppContext } from "../context.ts";
import { json, type Router } from "../router.ts";

export function registerHealth(router: Router<AppContext>): void {
	router.add("GET", "/healthz", () => json({ ok: true }), { public: true });
}
