import { extname, join, resolve, sep } from "node:path";
import { trustProxy } from "./config.ts";
import type { AppContext } from "./context.ts";

export interface RequestInfo {
	clientIp: string;
}

export type Handler = (
	req: Request,
	params: Record<string, string>,
	ctx: AppContext,
	info: RequestInfo,
) => Promise<Response> | Response;

export const COOKIE_NAME = "h3bench_session";

const CSRF_HEADER = "x-h3bench";

interface Route {
	method: string;
	segments: string[];
	handler: Handler;
	public: boolean;
}

const bodyCache = new WeakMap<Request, unknown>();

export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", ...headers },
	});
}

export function cookieValue(header: string | null, name: string): string | undefined {
	if (header === null) return undefined;
	for (const part of header.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq) === name) return decodeURIComponent(trimmed.slice(eq + 1));
	}
	return undefined;
}

export async function body<T = unknown>(req: Request): Promise<T> {
	if (bodyCache.has(req)) return bodyCache.get(req) as T;
	const text = await req.text();
	let parsed: unknown = null;
	if (text.trim().length > 0) {
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = null;
		}
	}
	bodyCache.set(req, parsed);
	return parsed as T;
}

function matchRoute(pattern: string[], path: string[]): Record<string, string> | null {
	if (pattern.length !== path.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < pattern.length; i++) {
		const segment = pattern[i] as string;
		const value = path[i] as string;
		if (segment.startsWith(":")) {
			params[segment.slice(1)] = decodeURIComponent(value);
		} else if (segment !== value) {
			return null;
		}
	}
	return params;
}

function splitPath(pathname: string): string[] {
	return pathname.split("/").filter((segment) => segment.length > 0);
}

function isJsonRequest(req: Request): boolean {
	const contentType = req.headers.get("content-type");
	return contentType !== null && contentType.includes("application/json");
}

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

export function resolveStaticPath(root: string, pathname: string): string | null {
	const resolvedRoot = resolve(root);
	const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
	const target = resolve(resolvedRoot, rel);
	if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) return null;
	return target;
}

export class Router {
	private readonly ctx: AppContext;
	private readonly routes: Route[] = [];
	private readonly webDir: string;

	constructor(ctx: AppContext) {
		this.ctx = ctx;
		this.webDir = join(import.meta.dir, "web");
	}

	add(method: string, pattern: string, handler: Handler, opts: { public?: boolean } = {}): void {
		this.routes.push({
			method: method.toUpperCase(),
			segments: splitPath(pattern),
			handler,
			public: opts.public === true,
		});
	}

	async handle(req: Request, clientIp = "unknown"): Promise<Response> {
		const url = new URL(req.url);
		const pathname = url.pathname;
		const info: RequestInfo = { clientIp: this.resolveClientIp(req, clientIp) };
		try {
			const routed = await this.route(req, pathname, info);
			if (routed !== null) return routed;
			if (pathname.startsWith("/api")) return json({ error: "not found" }, 404);
			return await this.serveStatic(req, pathname);
		} catch (err) {
			console.error("request failed", err);
			return json({ error: "internal error" }, 500);
		}
	}

	private resolveClientIp(req: Request, socketIp: string): string {
		if (trustProxy(this.ctx.settings)) {
			const forwarded = req.headers.get("x-forwarded-for");
			if (forwarded !== null && forwarded.trim().length > 0) {
				return (forwarded.split(",")[0] as string).trim();
			}
		}
		return socketIp;
	}

	private async route(req: Request, pathname: string, info: RequestInfo): Promise<Response | null> {
		const segments = splitPath(pathname);
		let methodMismatch = false;
		for (const route of this.routes) {
			const params = matchRoute(route.segments, segments);
			if (params === null) continue;
			if (route.method !== req.method) {
				methodMismatch = true;
				continue;
			}
			if (!route.public) {
				const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
				if (!(await this.ctx.auth.validate(token))) return json({ error: "unauthorized" }, 401);
				if (req.method !== "GET" && req.method !== "HEAD" && req.headers.get(CSRF_HEADER) !== "1") {
					return json({ error: "forbidden" }, 403);
				}
			}
			if (req.method !== "GET" && req.method !== "HEAD" && isJsonRequest(req)) await body(req);
			return await route.handler(req, params, this.ctx, info);
		}
		if (methodMismatch) return json({ error: "method not allowed" }, 405);
		return null;
	}

	private async serveStatic(req: Request, pathname: string): Promise<Response> {
		if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "not found" }, 404);
		const root = resolve(this.webDir);
		const target = resolveStaticPath(root, pathname);
		if (target === null) return json({ error: "not found" }, 404);
		const file = Bun.file(target);
		if (await file.exists()) {
			return new Response(file, { headers: { "content-type": CONTENT_TYPES[extname(target)] ?? "application/octet-stream" } });
		}
		const index = Bun.file(join(root, "index.html"));
		if (await index.exists()) return new Response(index, { headers: { "content-type": "text/html; charset=utf-8" } });
		return new Response("not found", { status: 404 });
	}
}
