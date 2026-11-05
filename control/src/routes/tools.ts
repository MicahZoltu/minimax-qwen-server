import type { AppContext } from "../context.ts";
import { COOKIE_NAME, cookieValue, CSRF_HEADER, json, type Router } from "../router.ts";
import type { Tool } from "../types.ts";
import { errorResponse } from "./shared.ts";

const TOOLS: readonly Tool[] = [
	{
		id: "comfyui",
		name: "ComfyUI",
		path: "/comfy/",
		description: "Workflow editor and queue, proxied to the instance over the reverse tunnel.",
	},
];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const STRIPPED_HEADERS = new Set([
	"host",
	"cookie",
	"connection",
	"content-length",
	CSRF_HEADER,
	"x-forwarded-for",
	"x-forwarded-proto",
]);

export function registerTools(router: Router<AppContext>): void {
	router.add("GET", "/api/tools", (_req, _params, _ctx, _info) =>
		json({ tools: TOOLS, items: TOOLS }),
	);
}

export async function handleComfyProxy(req: Request, ctx: AppContext): Promise<Response> {
	const url = new URL(req.url);
	const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
	const user = await ctx.auth.validate(token);
	if (user === null) return errorResponse("unauthorized", 401);
	if (user.mustChangePassword) return errorResponse("password change required", 403);
	if (MUTATING_METHODS.has(req.method) && req.headers.get(CSRF_HEADER) !== "1") {
		return errorResponse("forbidden", 403);
	}
	ctx.watchdog.touch(user.id, "ui");
	const port = ctx.settings.ssh.tunnels.comfyui;
	const suffix = url.pathname.replace(/^\/comfy/, "");
	const target = `http://127.0.0.1:${port}${suffix.length > 0 ? suffix : "/"}${url.search}`;
	const headers = new Headers();
	for (const [key, value] of req.headers) {
		if (STRIPPED_HEADERS.has(key.toLowerCase())) continue;
		headers.set(key, value);
	}
	headers.set("x-forwarded-proto", "https");
	headers.set("x-forwarded-for", "127.0.0.1");
	const init: RequestInit = { method: req.method, headers };
	if (MUTATING_METHODS.has(req.method)) init.body = await req.arrayBuffer();
	try {
		return await ctx.fetch(target, init);
	} catch {
		return errorResponse("tool unavailable", 502);
	}
}
