import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AuthUser } from "../src/auth.ts";
import {
	body,
	clearSessionCookie,
	COOKIE_NAME,
	CSRF_HEADER,
	json,
	MAX_ROUTER_BODY_BYTES,
	readTextLimited,
	requestUrl,
	resolveClientIp,
	resolveStaticPath,
	Router,
	sessionCookie,
} from "../src/router.ts";
import type { AuthGate, FileAccess, RouterContext } from "../src/router.ts";
import { FakeFileAccess, WEB_DIR } from "./fakes.ts";

const ADMIN: AuthUser = {
	id: 1,
	username: "admin",
	isAdmin: true,
	disabled: false,
	mustChangePassword: false,
};
const MEMBER: AuthUser = {
	id: 2,
	username: "member",
	isAdmin: false,
	disabled: false,
	mustChangePassword: false,
};
const MUST_CHANGE: AuthUser = {
	id: 3,
	username: "admin",
	isAdmin: true,
	disabled: false,
	mustChangePassword: true,
};

function fakeAuth(user: AuthUser | null): AuthGate {
	return { validate: async () => user };
}

function context(user: AuthUser | null): RouterContext {
	return { auth: fakeAuth(user) };
}

function buildRouter(
	user: AuthUser | null,
	trustProxy = false,
	files: FileAccess = new FakeFileAccess(),
): Router<RouterContext> {
	return new Router(context(user), { webDir: WEB_DIR, files, trustProxy, logError: () => {} });
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

function authed(path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", `${COOKIE_NAME}=token`);
	return request(path, { ...init, headers });
}

describe("authentication gate", () => {
	test("rejects unauthenticated requests to protected routes", async () => {
		const router = buildRouter(null);
		router.add("GET", "/api/protected", () => json({ ok: true }));
		const res = await router.handle(request("/api/protected"));
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});

	test("allows public routes without a session", async () => {
		const router = buildRouter(null);
		router.add("POST", "/api/auth/login", () => json({ ok: true }), { public: true });
		const res = await router.handle(request("/api/auth/login", { method: "POST" }));
		expect(res.status).toBe(200);
	});

	test("exposes the session user to handlers", async () => {
		const router = buildRouter(MEMBER);
		router.add("GET", "/api/whoami", (_req, _params, _ctx, info) => json({ user: info.user }));
		const res = await router.handle(authed("/api/whoami"));
		expect(await res.json()).toEqual({ user: MEMBER });
	});

	test("gates admin routes by is_admin", async () => {
		const memberRouter = buildRouter(MEMBER);
		memberRouter.add("GET", "/api/users", () => json({ users: [] }), { admin: true });
		expect((await memberRouter.handle(authed("/api/users"))).status).toBe(403);

		const adminRouter = buildRouter(ADMIN);
		adminRouter.add("GET", "/api/users", () => json({ users: [] }), { admin: true });
		expect((await adminRouter.handle(authed("/api/users"))).status).toBe(200);
	});

	test("blocks authenticated actions until the password is changed", async () => {
		const router = buildRouter(MUST_CHANGE);
		router.add("GET", "/api/status", () => json({ ok: true }));
		router.add("POST", "/api/auth/change-password", () => json({ ok: true }), {
			passwordChangeAllowed: true,
		});
		router.add("POST", "/api/auth/logout", () => json({ ok: true }), {
			passwordChangeAllowed: true,
		});

		const blocked = await router.handle(authed("/api/status"));
		expect(blocked.status).toBe(403);
		expect(await blocked.json()).toEqual({ error: "password change required" });

		const allowed = await router.handle(
			authed("/api/auth/change-password", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(allowed.status).toBe(200);

		const logout = await router.handle(
			authed("/api/auth/logout", { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(logout.status).toBe(200);
	});
});

describe("csrf guard", () => {
	test("rejects a mutating request without the csrf header", async () => {
		const router = buildRouter(MEMBER);
		router.add("POST", "/api/mutate", () => json({ ok: true }));
		const res = await router.handle(authed("/api/mutate", { method: "POST" }));
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "forbidden" });
	});

	test("allows a mutating request with the csrf header", async () => {
		const router = buildRouter(MEMBER);
		router.add("POST", "/api/mutate", () => json({ ok: true }));
		const res = await router.handle(
			authed("/api/mutate", { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(res.status).toBe(200);
	});

	test("does not require csrf for read requests", async () => {
		const router = buildRouter(MEMBER);
		router.add("GET", "/api/read", () => json({ ok: true }));
		expect((await router.handle(authed("/api/read"))).status).toBe(200);
	});

	test("does not require csrf on public routes", async () => {
		const router = buildRouter(null);
		router.add("POST", "/api/auth/login", () => json({ ok: true }), { public: true });
		expect((await router.handle(request("/api/auth/login", { method: "POST" }))).status).toBe(200);
	});
});

describe("routing", () => {
	test("extracts :params from the path", async () => {
		const router = buildRouter(MEMBER);
		router.add("GET", "/api/jobs/:id", (_req, params) => json(params));
		const res = await router.handle(authed("/api/jobs/abc%20123"));
		expect(await res.json()).toEqual({ id: "abc 123" });
	});

	test("returns 405 for a known path with the wrong method", async () => {
		const router = buildRouter(MEMBER);
		router.add("GET", "/api/only-get", () => json({ ok: true }));
		const res = await router.handle(
			authed("/api/only-get", { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(res.status).toBe(405);
	});

	test("returns 404 for an unknown api route", async () => {
		const router = buildRouter(MEMBER);
		expect((await router.handle(authed("/api/missing"))).status).toBe(404);
	});

	test("parses and caches the JSON body", async () => {
		const router = buildRouter(MEMBER);
		router.add("POST", "/api/echo", async (req) => {
			const first = await body(req);
			const second = await body(req);
			const value = first !== null && typeof first.value === "number" ? first.value : null;
			return json({ same: first === second, value });
		});
		const res = await router.handle(
			authed("/api/echo", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ value: 42 }),
			}),
		);
		expect(await res.json()).toEqual({ same: true, value: 42 });
	});

	test("refuses a router JSON body over the cap", async () => {
		const req = new Request("https://localhost/api/echo", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(MAX_ROUTER_BODY_BYTES + 1),
			},
			body: "{}",
		});
		expect(await body(req)).toBeNull();
	});

	test("answers a declared or observed JSON body over the cap with the same 413", async () => {
		const router = buildRouter(MEMBER);
		let invoked = false;
		router.add("POST", "/api/echo", () => {
			invoked = true;
			return json({ ok: true });
		});
		const declared = await router.handle(
			authed("/api/echo", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[CSRF_HEADER]: "1",
					"content-length": String(MAX_ROUTER_BODY_BYTES + 1),
				},
				body: "{}",
			}),
		);
		expect(declared.status).toBe(413);
		expect(await declared.json()).toEqual({ error: "request body too large" });
		expect(invoked).toBe(false);

		const oversized = new Request("https://localhost/api/echo", {
			method: "POST",
			headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(MAX_ROUTER_BODY_BYTES + 1));
					controller.close();
				},
			}),
		});
		oversized.headers.delete("content-length");
		const observed = await router.handle(oversized);
		expect(observed.status).toBe(413);
		expect(await observed.json()).toEqual({ error: "request body too large" });
		expect(invoked).toBe(false);
	});

	test("answers a malformed percent-escape as a client error rather than throwing", async () => {
		const router = buildRouter(MEMBER);
		router.add("GET", "/api/jobs/:id", (_req, params) => json(params));
		const res = await router.handle(authed("/api/jobs/%zz"));
		expect(res.status).toBe(404);
	});

	test("answers an unhandled throw with the redacted failure reason the page can present", async () => {
		const router = buildRouter(ADMIN);
		router.add("GET", "/api/boom", () => {
			throw new Error("disk write failed: token=router-boundary-token");
		});
		const res = await router.handle(authed("/api/boom"));
		expect(res.status).toBe(500);
		const body: unknown = await res.json();
		if (typeof body !== "object" || body === null || !("error" in body) || typeof body.error !== "string") {
			throw new Error("expected an error envelope");
		}
		expect(body.error).toContain("disk write failed");
		expect(body.error).toContain("token=[redacted]");
		expect(body.error).not.toContain("router-boundary-token");
	});

	test("keeps full detail in the log line while answering with the redacted reason", async () => {
		const logged: unknown[] = [];
		const router = new Router(context(ADMIN), {
			webDir: WEB_DIR,
			files: new FakeFileAccess(),
			trustProxy: false,
			logError: (_message, error) => logged.push(error),
		});
		const failure = new Error("store write failed: token=logged-detail-token");
		router.add("GET", "/api/boom", () => {
			throw failure;
		});
		await router.handle(authed("/api/boom"));
		expect(logged).toEqual([failure]);
	});

	test("answers a throwing public route with the generic reason while the log keeps the full error", async () => {
		const logged: unknown[] = [];
		const router = new Router(context(null), {
			webDir: WEB_DIR,
			files: new FakeFileAccess(),
			trustProxy: false,
			logError: (_message, error) => logged.push(error),
		});
		const failure = new Error("no such table: sessions at /var/lib/control/control.sqlite");
		router.add(
			"POST",
			"/api/auth/login",
			() => {
				throw failure;
			},
			{ public: true },
		);
		const res = await router.handle(request("/api/auth/login", { method: "POST" }));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal error" });
		expect(logged).toEqual([failure]);
	});

	test("answers a session lookup that threw with the generic reason for a caller that never authenticated", async () => {
		const logged: unknown[] = [];
		const failure = new Error("no such table: sessions at /var/lib/control/control.sqlite");
		const router = new Router(
			{
				auth: {
					validate: async () => {
						throw failure;
					},
				},
			},
			{
				webDir: WEB_DIR,
				files: new FakeFileAccess(),
				trustProxy: false,
				logError: (_message, error) => logged.push(error),
			},
		);
		router.add("GET", "/api/status", () => json({ ok: true }));
		const res = await router.handle(request("/api/status"));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal error" });
		expect(logged).toEqual([failure]);
	});

	test("answers an unnamed throw with the generic reason instead of an empty error", async () => {
		const router = buildRouter(ADMIN);
		router.add("GET", "/api/boom", () => {
			throw new Error("");
		});
		const res = await router.handle(authed("/api/boom"));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal error" });
	});
});

// A body that never produces a byte and never closes, which is what a client that stalls mid-upload presents to the reader.
function stalledBody(): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({ start() {} });
}

describe("body read deadline", () => {
	test("refuses a read whose deadline has already passed without waiting for a chunk", async () => {
		const req = request("/api/echo", { method: "POST", body: stalledBody() });
		const read = await readTextLimited(req, {
			limitBytes: MAX_ROUTER_BODY_BYTES,
			deadline: { at: Date.now() - 1, now: Date.now },
		});
		expect(read).toEqual({ kind: "timed-out" });
	});

	test("ends a stalled read at the deadline instead of holding it open for the next chunk", async () => {
		const req = request("/api/echo", { method: "POST", body: stalledBody() });
		const read = await readTextLimited(req, {
			limitBytes: MAX_ROUTER_BODY_BYTES,
			deadline: { at: Date.now() + 10, now: Date.now },
		});
		expect(read).toEqual({ kind: "timed-out" });
	});

	test("reads a body that arrives inside the deadline", async () => {
		const req = request("/api/echo", { method: "POST", body: "{}" });
		const read = await readTextLimited(req, {
			limitBytes: MAX_ROUTER_BODY_BYTES,
			deadline: { at: Date.now() + 10_000, now: Date.now },
		});
		expect(read).toEqual({ kind: "text", text: "{}" });
	});
});

describe("static serving", () => {
	test("serves static files and falls back to index.html", async () => {
		const files = new FakeFileAccess();
		files.files.set(
			join(WEB_DIR, "index.html"),
			new TextEncoder().encode("<html><body>app</body></html>"),
		);
		files.files.set(join(WEB_DIR, "app.js"), new TextEncoder().encode("console.log('app')"));
		const router = buildRouter(null, false, files);
		const index = await router.handle(request("/"));
		expect(index.status).toBe(200);
		expect(index.headers.get("content-type")).toContain("text/html");
		expect(await index.text()).toContain("app");

		const asset = await router.handle(request("/app.js"));
		expect(asset.headers.get("content-type")).toContain("text/javascript");

		const spa = await router.handle(request("/some/spa/route"));
		expect(spa.headers.get("content-type")).toContain("text/html");
	});

	test("serves the web root for a request that arrived without a Host header", async () => {
		const files = new FakeFileAccess();
		files.files.set(
			join(WEB_DIR, "index.html"),
			new TextEncoder().encode("<html><body>app</body></html>"),
		);
		const router = buildRouter(null, false, files);
		// Bun hands a request with no Host header to the fetch handler with the origin-form target as its url, which the Request constructor cannot build, so an ordinary request carries it instead.
		const req = new Request("https://localhost/");
		Object.defineProperty(req, "url", { value: "/" });

		const res = await router.handle(req);

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(await res.text()).toContain("app");
	});

	test("rejects static traversal outside the web root", () => {
		expect(resolveStaticPath(WEB_DIR, "/../secret.txt")).toBeNull();
		expect(resolveStaticPath(WEB_DIR, "/../../etc/passwd")).toBeNull();
		const encoded = resolveStaticPath(WEB_DIR, "/..%2f..%2fetc%2fpasswd");
		expect(encoded).not.toBeNull();
		expect(encoded?.startsWith(WEB_DIR)).toBe(true);
	});
});

describe("request target", () => {
	test("reads the path and query of an absolute request url", () => {
		const url = requestUrl("https://control.example/api/jobs?status=queued");
		expect(url.pathname).toBe("/api/jobs");
		expect(url.searchParams.get("status")).toBe("queued");
	});

	test("reads the path and query of an origin-form target", () => {
		expect(requestUrl("/").pathname).toBe("/");
		const url = requestUrl("/api/jobs?status=queued");
		expect(url.pathname).toBe("/api/jobs");
		expect(url.searchParams.get("status")).toBe("queued");
	});

	test("keeps an unparsable target inside the path", () => {
		expect(requestUrl("http://[invalid").pathname).toBe("/http://[invalid");
	});
});

describe("client ip", () => {
	test("honours trustProxy", () => {
		const forwarded = request("/api/x", {
			headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
		});
		expect(resolveClientIp(forwarded, "10.0.0.2", false)).toBe("10.0.0.2");
		expect(resolveClientIp(forwarded, "10.0.0.2", true)).toBe("10.0.0.1");
		expect(resolveClientIp(request("/api/x"), "10.0.0.2", true)).toBe("10.0.0.2");
	});

	test("ignores a spoofed leftmost entry", () => {
		const spoofed = request("/api/x", {
			headers: { "x-forwarded-for": "198.51.100.66, 203.0.113.9, 10.0.0.1" },
		});
		expect(resolveClientIp(spoofed, "10.0.0.2", true)).toBe("10.0.0.1");
	});

	test("does not fall back to a client-supplied hop when the last entry is empty", () => {
		const emptyRightmost = request("/api/x", {
			headers: { "x-forwarded-for": "198.51.100.66, 203.0.113.9, " },
		});
		expect(resolveClientIp(emptyRightmost, "10.0.0.2", true)).toBe("10.0.0.2");
	});

	test("applies trustProxy to the request info", async () => {
		const router = buildRouter(MEMBER, true);
		router.add("GET", "/api/ip", (_req, _params, _ctx, info) => json({ ip: info.clientIp }));
		const res = await router.handle(
			request("/api/ip", {
				headers: { cookie: `${COOKIE_NAME}=t`, "x-forwarded-for": "198.51.100.7" },
			}),
			"10.0.0.5",
		);
		expect(await res.json()).toEqual({ ip: "198.51.100.7" });
	});
});

describe("session cookie", () => {
	test("builds and clears the session cookie", () => {
		const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
		const cookie = sessionCookie("tok", expiresAt);
		expect(cookie).toContain(`${COOKIE_NAME}=tok`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Strict");
		expect(cookie).toContain("Secure");
		expect(clearSessionCookie()).toContain("Max-Age=0");
	});
});
