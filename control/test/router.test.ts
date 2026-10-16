import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthUser } from "../src/auth.ts";
import {
	body,
	clearSessionCookie,
	COOKIE_NAME,
	CSRF_HEADER,
	json,
	resolveClientIp,
	resolveStaticPath,
	resolveTrustProxy,
	Router,
	sessionCookie,
} from "../src/router.ts";
import type { AuthGate, RouterContext } from "../src/router.ts";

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

function buildRouter(user: AuthUser | null, trustProxy = false): Router<RouterContext> {
	return new Router(context(user), { webDir, trustProxy, logError: () => {} });
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

function authed(path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", `${COOKIE_NAME}=token`);
	return request(path, { ...init, headers });
}

let webDir: string;

beforeEach(() => {
	webDir = mkdtempSync(join(tmpdir(), "control-router-"));
	writeFileSync(join(webDir, "index.html"), "<!doctype html><title>app</title>", "utf8");
	writeFileSync(join(webDir, "app.js"), "console.log('app')", "utf8");
	delete process.env.CONTROL_TRUST_PROXY;
});

afterEach(() => {
	rmSync(webDir, { recursive: true, force: true });
	delete process.env.CONTROL_TRUST_PROXY;
});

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
			const first = await body<{ value: number }>(req);
			const second = await body<{ value: number }>(req);
			return json({ same: first === second, value: first?.value ?? null });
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

	test("hides internal errors behind a generic 500", async () => {
		const router = buildRouter(ADMIN);
		router.add(
			"GET",
			"/api/boom",
			() => {
				throw new Error("secret internal detail");
			},
			{ public: true },
		);
		const res = await router.handle(request("/api/boom"));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal error" });
	});
});

describe("static serving", () => {
	test("serves static files and falls back to index.html", async () => {
		const router = buildRouter(null);
		const index = await router.handle(request("/"));
		expect(index.status).toBe(200);
		expect(index.headers.get("content-type")).toContain("text/html");
		expect(await index.text()).toContain("app");

		const asset = await router.handle(request("/app.js"));
		expect(asset.headers.get("content-type")).toContain("text/javascript");

		const spa = await router.handle(request("/some/spa/route"));
		expect(spa.headers.get("content-type")).toContain("text/html");
	});

	test("rejects static traversal outside the web root", () => {
		expect(resolveStaticPath(webDir, "/../secret.txt")).toBeNull();
		expect(resolveStaticPath(webDir, "/../../etc/passwd")).toBeNull();
		const encoded = resolveStaticPath(webDir, "/..%2f..%2fetc%2fpasswd");
		expect(encoded).not.toBeNull();
		expect(encoded?.startsWith(webDir)).toBe(true);
	});
});

describe("client ip", () => {
	test("honours trustProxy and the env override", () => {
		const forwarded = request("/api/x", {
			headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
		});
		expect(resolveClientIp(forwarded, "10.0.0.2", false)).toBe("10.0.0.2");
		expect(resolveClientIp(forwarded, "10.0.0.2", true)).toBe("203.0.113.9");
		expect(resolveClientIp(request("/api/x"), "10.0.0.2", true)).toBe("10.0.0.2");
		expect(resolveTrustProxy(false, undefined)).toBe(false);
		expect(resolveTrustProxy(false, "true")).toBe(true);
		expect(resolveTrustProxy(true, "0")).toBe(false);
		expect(resolveTrustProxy(false, "garbage")).toBe(false);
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

		process.env.CONTROL_TRUST_PROXY = "yes";
		const envRouter = new Router(context(MEMBER), { webDir, trustProxy: false, logError: () => {} });
		envRouter.add("GET", "/api/ip", (_req, _params, _ctx, info) => json({ ip: info.clientIp }));
		const envRes = await envRouter.handle(
			request("/api/ip", {
				headers: { cookie: `${COOKIE_NAME}=t`, "x-forwarded-for": "198.51.100.7" },
			}),
			"10.0.0.5",
		);
		expect(await envRes.json()).toEqual({ ip: "198.51.100.7" });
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
