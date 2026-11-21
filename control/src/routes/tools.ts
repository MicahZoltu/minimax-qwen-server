import type { AuthUser } from "../auth.ts";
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
	"origin",
	"referer",
	"sec-fetch-site",
	"sec-fetch-mode",
	"sec-fetch-dest",
	"sec-fetch-user",
]);
const PROMPT_BLOCK_MESSAGE =
	"workflow submission through the ComfyUI UI is disabled; submit through the control-plane queue";
const PROMPT_SUBMISSION_PATHS = new Set(["/comfy/prompt", "/comfy/api/prompt"]);
const IMAGE_UPLOAD_PATHS = new Set([
	"/comfy/upload/image",
	"/comfy/api/upload/image",
	"/comfy/upload/mask",
	"/comfy/api/upload/mask",
]);

export function registerTools(router: Router<AppContext>): void {
	router.add("GET", "/api/tools", (_req, _params, _ctx, _info) =>
		json({ tools: TOOLS, items: TOOLS }),
	);
}

export type ComfySessionAuthentication =
	| { kind: "authorized"; user: AuthUser }
	| { kind: "unauthorized" }
	| { kind: "password-change-required" };

export async function authenticateComfySession(
	req: Request,
	dependencies: { validate(token: string | undefined): Promise<AuthUser | null> },
): Promise<ComfySessionAuthentication> {
	const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
	const user = await dependencies.validate(token);
	if (user === null) return { kind: "unauthorized" };
	if (user.mustChangePassword) return { kind: "password-change-required" };
	return { kind: "authorized", user };
}

function comfyTunnelPath(pathname: string): string {
	const suffix = pathname.replace(/^\/comfy/, "");
	return suffix.length > 0 ? suffix : "/";
}

function normalizeComfyPath(pathname: string): string {
	const collapsed = pathname.replace(/\/+/g, "/");
	return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

function isComfyPromptSubmissionPath(pathname: string): boolean {
	return PROMPT_SUBMISSION_PATHS.has(normalizeComfyPath(pathname));
}

function isComfyImageUploadPath(pathname: string): boolean {
	return IMAGE_UPLOAD_PATHS.has(normalizeComfyPath(pathname));
}

// ComfyUI's frontend uploads reference images with a same-origin fetch but cannot attach the control-plane CSRF header. The session cookie plus SameSite=Strict remain the primary defense, and this check requires a same-origin signal before the upload path skips the header requirement.
function hasSameOriginSignal(req: Request, publicOrigin: string): boolean {
	const origin = req.headers.get("origin");
	if (origin !== null) return origin === publicOrigin;
	if (req.headers.get("sec-fetch-site") === "same-origin") return true;
	const referer = req.headers.get("referer");
	return referer !== null && referer.startsWith(`${publicOrigin}/`);
}

function comfyHttpTarget(url: URL, port: number): string {
	return `http://127.0.0.1:${port}${comfyTunnelPath(url.pathname)}${url.search}`;
}

export function comfyWebSocketTarget(url: URL, port: number): string {
	return `ws://127.0.0.1:${port}${comfyTunnelPath(url.pathname)}${url.search}`;
}

export async function handleComfyProxy(req: Request, ctx: AppContext): Promise<Response> {
	const url = new URL(req.url);
	const session = await authenticateComfySession(req, {
		validate: (token) => ctx.auth.validate(token),
	});
	if (session.kind === "unauthorized") return errorResponse("unauthorized", 401);
	if (session.kind === "password-change-required") {
		return errorResponse("password change required", 403);
	}
	if (MUTATING_METHODS.has(req.method)) {
		if (isComfyImageUploadPath(url.pathname)) {
			if (!hasSameOriginSignal(req, ctx.settings.web.publicOrigin)) {
				return errorResponse("forbidden", 403);
			}
		} else if (req.headers.get(CSRF_HEADER) !== "1") {
			return errorResponse("forbidden", 403);
		}
	}
	if (req.method === "POST" && isComfyPromptSubmissionPath(url.pathname)) {
		return errorResponse(PROMPT_BLOCK_MESSAGE, 403);
	}
	ctx.watchdog.touch(session.user.id, "ui");
	const target = comfyHttpTarget(url, ctx.constants.ssh.tunnels.comfyui);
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
