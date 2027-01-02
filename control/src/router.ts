import { extname, join, resolve, sep } from "node:path";
import type { AuthUser } from "./auth.ts";
import { discardBody, readBoundedBody, type BoundedReadOptions } from "./bounded-body.ts";
import { parseJsonText } from "./json.ts";
import { errorMessage } from "./logger.ts";
import { redactText } from "./redaction.ts";
import { tryParseUrl } from "./settings.ts";

export const COOKIE_NAME = "control_session";
export const CSRF_HEADER = "x-control-csrf";

const CSRF_VALUE = "1";
export const MAX_ROUTER_BODY_BYTES = 1024 * 1024;
const PLACEHOLDER_ORIGIN = "http://control.invalid";
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// The only reason an unauthenticated caller ever receives from a failed request, and the fallback for a throw that carries no message of its own, which would otherwise leave the page showing nothing at all.
const GENERIC_FAILURE = "internal error";

export interface AuthGate {
	validate(token: string | undefined): Promise<AuthUser | null>;
}

export interface RouterContext {
	auth: AuthGate;
}

export interface FileAccess {
	exists(path: string): boolean;
	readFile(path: string): Promise<Uint8Array>;
	// The leaf throws the platform's errno when the root is absent or cannot be listed, never answering an empty listing, so a caller that tolerates an absent root branches on that errno from the listing itself and does not probe with `exists` first, because `exists` folds every stat failure — a permission fault on the root included — into false.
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
	trustProxy: boolean;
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

type RouteLookup<C extends RouterContext> =
	| { kind: "matched"; route: Route<C>; params: Record<string, string> }
	| { kind: "method-mismatch" }
	| { kind: "no-match" };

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

type JsonBodyRead =
	| { kind: "ok"; value: Record<string, unknown> }
	| { kind: "too-large" }
	| { kind: "invalid" };

const bodyCache = new WeakMap<Request, JsonBodyRead>();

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

// A malformed percent-escape in a cookie is hostile input rather than a server fault, so the value reads as absent instead of throwing out of the pre-auth path into a 500.
export function cookieValue(header: string | null, name: string): string | undefined {
	if (header === null) return undefined;
	for (const part of header.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq) === name) return decodeSegment(trimmed.slice(eq + 1)) ?? undefined;
	}
	return undefined;
}

export type BodyRead =
	| { kind: "text"; text: string }
	| { kind: "too-large" }
	| { kind: "timed-out" };

export async function readTextLimited(req: Request, options: BoundedReadOptions): Promise<BodyRead> {
	const read = await readBoundedBody(req, options);
	if (read.kind !== "bytes") return read;
	return { kind: "text", text: new TextDecoder().decode(read.bytes) };
}

// Only a finite declared length over the limit refuses, which is the same check `readBoundedBody` applies to the same header once a route reads the body.
function declaresOversizedBody(req: Request, limitBytes: number): boolean {
	const declared = req.headers.get("content-length");
	if (declared === null) return false;
	const bytes = Number(declared);
	return Number.isFinite(bytes) && bytes > limitBytes;
}

async function readJsonBody(req: Request): Promise<JsonBodyRead> {
	const cached = bodyCache.get(req);
	if (cached !== undefined) return cached;
	const read = await readTextLimited(req, { limitBytes: MAX_ROUTER_BODY_BYTES });
	let result: JsonBodyRead;
	if (read.kind === "too-large") {
		result = { kind: "too-large" };
	} else if (read.kind !== "text") {
		result = { kind: "invalid" };
	} else {
		const parsed = parseBodyText(read.text);
		result = isRecord(parsed) ? { kind: "ok", value: parsed } : { kind: "invalid" };
	}
	bodyCache.set(req, result);
	return result;
}

export async function body(
	req: Request,
): Promise<Record<string, unknown> | null> {
	const read = await readJsonBody(req);
	return read.kind === "ok" ? read.value : null;
}

// The single reverse proxy in `docs/deployment.md` "Reverse proxy" appends the peer it observed with $proxy_add_x_forwarded_for, so the last entry is the only hop the proxy vouched for; earlier entries are client-supplied and spoofable, and an empty last entry means the proxy did not append a peer.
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

// A request with no Host header arrives with an origin-form target ("/") as its URL, which the URL constructor rejects as an absolute URL; callers read only the path and query, so the target is parsed under a placeholder origin instead of failing the request.
export function requestUrl(url: string): URL {
	const parsed = tryParseUrl(url);
	if (parsed !== null) return parsed;
	const rooted = url.startsWith("/") ? url : `/${url}`;
	const absolute = tryParseUrl(`${PLACEHOLDER_ORIGIN}${rooted}`);
	if (absolute !== null) return absolute;
	return requestUrl("/");
}

// The web root itself is refused beside anything outside it, so an answer always names a file under the root rather than the directory the files are served from.
export function resolveStaticPath(root: string, pathname: string): string | null {
	const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(join(root, rel));
	if (resolvedTarget === resolvedRoot) return null;
	if (!resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) return null;
	return resolvedTarget;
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

export function splitPath(pathname: string): string[] {
	return pathname.split("/").filter((segment) => segment.length > 0);
}

// A malformed percent-escape is hostile input rather than a server fault, so the segment does not match instead of throwing out of the router.
function decodeSegment(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch (error) {
		if (error instanceof URIError) return null;
		throw error;
	}
}

export function matchRoute(pattern: string[], path: string[]): Record<string, string> | null {
	if (pattern.length !== path.length) return null;
	const params: Record<string, string> = {};
	for (const [index, segment] of pattern.entries()) {
		const value = path[index];
		if (value === undefined) return null;
		if (segment.startsWith(":")) {
			const decoded = decodeSegment(value);
			if (decoded === null) return null;
			params[segment.slice(1)] = decoded;
		} else if (segment !== value) {
			return null;
		}
	}
	return params;
}

// The failure reason a request the page made answers with: a disk, vendor, or store failure reaches the page as the operator's only clue, so the message is scrubbed of secret-shaped values and a throw carrying no message falls back to the generic one.
function failureReason(error: unknown): string {
	const reason = redactText(errorMessage(error)).trim();
	return reason.length > 0 ? reason : GENERIC_FAILURE;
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
		this.trustProxy = options.trustProxy;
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
		// No route reads a body past MAX_ROUTER_BODY_BYTES, so a request declaring more than that is refused before a byte of it is read: an unknown path, a request that fails a route's auth or CSRF check, and a read method all return before any route's body read, where only the service-level maxRequestBodySize would bound them.
		// The body of a request refused here is cancelled the way readBoundedBody cancels an oversized one, so the runtime stops pulling it instead of draining it.
		if (declaresOversizedBody(req, MAX_ROUTER_BODY_BYTES)) {
			await discardBody(() => req.body?.cancel());
			return json({ error: "request body too large" }, 413);
		}
		const pathname = requestUrl(req.url).pathname;
		const info: RequestInfo = {
			clientIp: resolveClientIp(req, socketIp, this.trustProxy),
			user: null,
		};
		const lookup = this.findRoute(req, splitPath(pathname));
		// Every response this router answers without reading the body — the refusals here, in dispatch, in serveStatic, and in the catch below, plus the static file responses serveStatic returns — cancels the body the same way, because a chunked body declares no length and an uncancelled one is bounded only by the service-level maxRequestBodySize.
		try {
			if (lookup.kind === "method-mismatch") {
				await discardBody(() => req.body?.cancel());
				return json({ error: "method not allowed" }, 405);
			}
			if (lookup.kind === "matched") {
				return await this.dispatch(req, lookup.route, lookup.params, info);
			}
			if (pathname.startsWith("/api")) {
				await discardBody(() => req.body?.cancel());
				return json({ error: "not found" }, 404);
			}
			return await this.serveStatic(req, pathname);
		} catch (error) {
			// This is the HTTP request boundary: a thrown handler error must become a response rather than crash the server, and the reason travels back for the page to present only to a caller that authenticated, because any other caller would be handed internal paths and SQL verbatim.
			// The dispatch records the session user only once `auth.validate` answered with one, so a session lookup that threw leaves the caller unauthenticated and the generic reason is the only one it receives.
			this.logError("request failed", error);
			await discardBody(() => req.body?.cancel());
			return json({ error: info.user === null ? GENERIC_FAILURE : failureReason(error) }, 500);
		}
	}

	private findRoute(req: Request, segments: string[]): RouteLookup<C> {
		let methodMismatch = false;
		for (const route of this.routes) {
			const params = matchRoute(route.segments, segments);
			if (params === null) continue;
			if (route.method !== req.method) {
				methodMismatch = true;
				continue;
			}
			return { kind: "matched", route, params };
		}
		if (methodMismatch) return { kind: "method-mismatch" };
		return { kind: "no-match" };
	}

	private async dispatch(
		req: Request,
		route: Route<C>,
		params: Record<string, string>,
		info: RequestInfo,
	): Promise<Response> {
		if (!route.public) {
			const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
			const user = await this.ctx.auth.validate(token);
			if (user === null) {
				await discardBody(() => req.body?.cancel());
				return json({ error: "unauthorized" }, 401);
			}
			info.user = user;
			if (user.mustChangePassword && !route.passwordChangeAllowed) {
				await discardBody(() => req.body?.cancel());
				return json({ error: "password change required" }, 403);
			}
			if (route.admin && !user.isAdmin) {
				await discardBody(() => req.body?.cancel());
				return json({ error: "forbidden" }, 403);
			}
			if (isMutating(req.method) && req.headers.get(CSRF_HEADER) !== CSRF_VALUE) {
				await discardBody(() => req.body?.cancel());
				return json({ error: "forbidden" }, 403);
			}
		}
		if (isMutating(req.method)) {
			const read = await readJsonBody(req);
			if (read.kind === "too-large") return json({ error: "request body too large" }, 413);
		}
		const response = await route.handler(req, params, this.ctx, info);
		// A response that read no body leaves a chunked upload bounded only by the service-level maxRequestBodySize, so it cancels the body the way the refusals above do; a body the handler read itself is already spent, and the catch in `handle` covers a handler that throws.
		if (!req.bodyUsed) await discardBody(() => req.body?.cancel());
		return response;
	}

	private async serveStatic(req: Request, pathname: string): Promise<Response> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			await discardBody(() => req.body?.cancel());
			return json({ error: "not found" }, 404);
		}
		const target = resolveStaticPath(this.webDir, pathname);
		if (target === null) {
			await discardBody(() => req.body?.cancel());
			return json({ error: "not found" }, 404);
		}
		if (this.files.exists(target)) {
			await discardBody(() => req.body?.cancel());
			return new Response(await this.files.readFile(target), {
				headers: {
					"content-type": CONTENT_TYPES[extname(target)] ?? "application/octet-stream",
				},
			});
		}
		const index = join(this.webDir, "index.html");
		if (this.files.exists(index)) {
			await discardBody(() => req.body?.cancel());
			return new Response(await this.files.readFile(index), {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		await discardBody(() => req.body?.cancel());
		return json({ error: "not found" }, 404);
	}
}
