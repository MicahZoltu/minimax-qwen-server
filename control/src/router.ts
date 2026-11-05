import { extname, join, resolve, sep } from "node:path";
import type { AuthUser } from "./auth.ts";
import { parseJsonText } from "./json.ts";

export const COOKIE_NAME = "control_session";
export const CSRF_HEADER = "x-control-csrf";

const CSRF_VALUE = "1";
const MUTATING_METHODS = new Set(["POST", "PATCH", "DELETE"]);
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

export interface AuthGate {
	validate(token: string | undefined): Promise<AuthUser | null>;
}

export interface RouterContext {
	auth: AuthGate;
}

export interface FileStream {
	stream: ReadableStream<Uint8Array>;
	size: number;
}

export interface FileAccess {
	exists(path: string): boolean;
	readFile(path: string): Promise<Uint8Array>;
	streamFile(path: string): FileStream;
	listFiles(root: string): string[];
}

export interface RequestInfo {
	clientIp: string;
	user: AuthUser | null;
}

export type Handler<C extends RouterContext = RouterContext> = (
	req: Request,
	params: Record<string, string>,
	ctx: C,
	info: RequestInfo,
) => Promise<Response> | Response;

export interface RouterOptions {
	webDir: string;
	files: FileAccess;
	trustProxy?: boolean;
	trustProxyEnv?: string;
	logError: (message: string, error: unknown) => void;
}

interface Route<C extends RouterContext> {
	method: string;
	segments: string[];
	handler: Handler<C>;
	public: boolean;
	admin: boolean;
	passwordChangeAllowed: boolean;
}

export interface RouteOptions {
	public?: boolean;
	admin?: boolean;
	passwordChangeAllowed?: boolean;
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

const bodyCache = new WeakMap<Request, unknown>();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBodyText(text: string): unknown {
	if (text.trim().length === 0) return null;
	const parsed = parseJsonText(text);
	return parsed.kind === "parsed" ? parsed.value : null;
}

export function json(
	value: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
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

// The type parameter is retained so callers may annotate the shape they will narrow to; the boundary returns the validated JSON object (or null) and never asserts the caller's type.
export async function body<T = Record<string, unknown>>(
	req: Request,
): Promise<Record<string, unknown> | null> {
	if (bodyCache.has(req)) {
		const cached = bodyCache.get(req);
		return isRecord(cached) ? cached : null;
	}
	const parsed = parseBodyText(await req.text());
	bodyCache.set(req, parsed);
	return isRecord(parsed) ? parsed : null;
}

export function resolveTrustProxy(configured: boolean, env: string | undefined): boolean {
	if (env === undefined) return configured;
	const value = env.trim().toLowerCase();
	if (TRUE_VALUES.has(value)) return true;
	if (FALSE_VALUES.has(value)) return false;
	return configured;
}

// The documented single reverse proxy appends the peer it observed with $proxy_add_x_forwarded_for, so the last entry is the only hop the proxy vouched for; earlier entries are client-supplied and spoofable, and an empty last entry means the proxy did not append a peer.
export function resolveClientIp(req: Request, socketIp: string, trustProxy: boolean): string {
	if (trustProxy) {
		const forwarded = req.headers.get("x-forwarded-for");
		if (forwarded !== null) {
			const entries = forwarded.split(",");
			const last = entries[entries.length - 1]?.trim();
			if (last !== undefined && last.length > 0) return last;
		}
	}
	return socketIp;
}

export function resolveStaticPath(root: string, pathname: string): string | null {
	const resolvedRoot = resolve(root);
	const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
	const target = resolve(resolvedRoot, rel);
	if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) return null;
	return target;
}

export function sessionCookie(token: string, expiresAt: string, secure = true): string {
	const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
	const parts = [
		`${COOKIE_NAME}=${encodeURIComponent(token)}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Strict",
		`Max-Age=${maxAge}`,
		`Expires=${new Date(expiresAt).toUTCString()}`,
	];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

export function clearSessionCookie(secure = true): string {
	const parts = [`${COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

function isMutating(method: string): boolean {
	return MUTATING_METHODS.has(method);
}

function isJsonRequest(req: Request): boolean {
	const contentType = req.headers.get("content-type");
	return contentType !== null && contentType.includes("application/json");
}

function splitPath(pathname: string): string[] {
	return pathname.split("/").filter((segment) => segment.length > 0);
}

function matchRoute(pattern: string[], path: string[]): Record<string, string> | null {
	if (pattern.length !== path.length) return null;
	const params: Record<string, string> = {};
	for (const [index, segment] of pattern.entries()) {
		const value = path[index];
		if (value === undefined) return null;
		if (segment.startsWith(":")) {
			params[segment.slice(1)] = decodeURIComponent(value);
		} else if (segment !== value) {
			return null;
		}
	}
	return params;
}

export class Router<C extends RouterContext = RouterContext> {
	private readonly ctx: C;
	private readonly routes: Route<C>[] = [];
	private readonly webDir: string;
	private readonly files: FileAccess;
	private readonly trustProxy: boolean;
	private readonly logError: (message: string, error: unknown) => void;

	constructor(ctx: C, options: RouterOptions) {
		this.ctx = ctx;
		this.webDir = resolve(options.webDir);
		this.files = options.files;
		this.trustProxy = resolveTrustProxy(options.trustProxy ?? false, options.trustProxyEnv);
		this.logError = options.logError;
	}

	add(
		method: string,
		pattern: string,
		handler: Handler<C>,
		opts: RouteOptions = {},
	): void {
		this.routes.push({
			method: method.toUpperCase(),
			segments: splitPath(pattern),
			handler,
			public: opts.public === true,
			admin: opts.admin === true,
			passwordChangeAllowed: opts.passwordChangeAllowed === true,
		});
	}

	async handle(req: Request, socketIp = "unknown"): Promise<Response> {
		const url = new URL(req.url);
		const pathname = url.pathname;
		const info: RequestInfo = {
			clientIp: resolveClientIp(req, socketIp, this.trustProxy),
			user: null,
		};
		try {
			const routed = await this.route(req, pathname, info);
			if (routed !== null) return routed;
			if (pathname.startsWith("/api")) return json({ error: "not found" }, 404);
			return await this.serveStatic(req, pathname);
		} catch (error) {
			// This is the HTTP request boundary: a thrown handler error must become a response rather than crash the server, so the detail is logged and a generic 500 returned.
			this.logError("request failed", error);
			return json({ error: "internal error" }, 500);
		}
	}

	private async route(
		req: Request,
		pathname: string,
		info: RequestInfo,
	): Promise<Response | null> {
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
				const user = await this.ctx.auth.validate(token);
				if (user === null) return json({ error: "unauthorized" }, 401);
				info.user = user;
				if (user.mustChangePassword && !route.passwordChangeAllowed) {
					return json({ error: "password change required" }, 403);
				}
				if (route.admin && !user.isAdmin) return json({ error: "forbidden" }, 403);
				if (isMutating(req.method) && req.headers.get(CSRF_HEADER) !== CSRF_VALUE) {
					return json({ error: "forbidden" }, 403);
				}
			}
			if (isMutating(req.method) && isJsonRequest(req)) await body(req);
			return await route.handler(req, params, this.ctx, info);
		}
		if (methodMismatch) return json({ error: "method not allowed" }, 405);
		return null;
	}

	private async serveStatic(req: Request, pathname: string): Promise<Response> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return json({ error: "not found" }, 404);
		}
		const target = resolveStaticPath(this.webDir, pathname);
		if (target === null) return json({ error: "not found" }, 404);
		if (this.files.exists(target)) {
			return new Response(await this.files.readFile(target), {
				headers: {
					"content-type": CONTENT_TYPES[extname(target)] ?? "application/octet-stream",
				},
			});
		}
		const index = join(this.webDir, "index.html");
		if (this.files.exists(index)) {
			return new Response(await this.files.readFile(index), {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		return json({ error: "not found" }, 404);
	}
}
