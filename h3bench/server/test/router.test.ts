import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Auth } from "../src/auth.ts";
import type { Paths } from "../src/config.ts";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { JobManager } from "../src/pipeline/jobs.ts";
import { json, resolveStaticPath, Router } from "../src/router.ts";
import { SseHub } from "../src/sse.ts";
import type { CasesOverrides, Settings } from "../src/types.ts";

const roots: string[] = [];
const stores: Store[] = [];

afterEach(async () => {
	while (stores.length > 0) stores.pop()!.close();
	while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true });
});

function testPaths(root: string): Paths {
	return {
		root,
		config: join(root, "config"),
		data: join(root, "data"),
		logs: join(root, "logs"),
		secrets: join(root, "secrets"),
		models: join(root, "models"),
		outputs: join(root, "outputs"),
		cases: join(root, "quality-tests"),
		media: join(root, "data", "media"),
		dbPath: join(root, "data", "h3bench.sqlite"),
		manifestPath: join(root, "data", "manifest.json"),
	};
}

function testSettings(): Settings {
	return {
		web: { host: "0.0.0.0", port: 8443, sessionHours: 12 },
		gpus: { h3: "0,1", ngpus: 2 },
		sglang: {
			ports: { fl2va: 30010, ref2va: 30011 },
			image: "h3bench/sglang:h3",
			healthTimeoutSec: 1200,
			requestTimeoutSec: 3600,
			mediaMount: "/data/media",
		},
		benchmark: {
			runsPerCase: 1,
			seed: 1101,
			defaultShortEdge: 768,
			defaultDurationSec: 5.0,
			defaultAspect: "auto",
			vramSampleMs: 500,
		},
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	};
}

function fakeAuth(valid: boolean): Auth {
	return {
		validate: async () => valid,
		expiry: () => null,
		login: async () => ({ error: "invalid" }),
		logout: async () => {},
	} as unknown as Auth;
}

async function buildRouter(auth: Auth): Promise<Router> {
	const root = await mkdtemp(join(tmpdir(), "h3bench-router-"));
	roots.push(root);
	const store = Store.open(join(root, "h3bench.sqlite"));
	stores.push(store);
	const overrides: CasesOverrides = { cases: {} };
	const ctx: AppContext = {
		settings: testSettings(),
		arms: [],
		overrides,
		paths: testPaths(root),
		store,
		auth,
		sse: new SseHub(),
		jobs: new JobManager(store, new SseHub()),
		cases: null,
		engine: null,
	};
	return new Router(ctx);
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

describe("Router authentication and CSRF", () => {
	test("returns 401 without a session", async () => {
		const router = await buildRouter(fakeAuth(false));
		router.add("GET", "/api/protected", () => json({ ok: true }));
		const res = await router.handle(request("/api/protected"));
		expect(res.status).toBe(401);
	});

	test("returns 403 on a mutating request without the csrf header", async () => {
		const router = await buildRouter(fakeAuth(true));
		router.add("POST", "/api/mutate", () => json({ ok: true }));
		const res = await router.handle(request("/api/mutate", { method: "POST", headers: { cookie: "h3bench_session=good" } }));
		expect(res.status).toBe(403);
	});

	test("allows a mutating request with the csrf header", async () => {
		const router = await buildRouter(fakeAuth(true));
		router.add("POST", "/api/mutate", () => json({ ok: true }));
		const res = await router.handle(
			request("/api/mutate", { method: "POST", headers: { cookie: "h3bench_session=good", "x-h3bench": "1" } }),
		);
		expect(res.status).toBe(200);
	});

	test("returns 405 for a wrong method", async () => {
		const router = await buildRouter(fakeAuth(true));
		router.add("GET", "/api/only-get", () => json({ ok: true }));
		const res = await router.handle(request("/api/only-get", { method: "POST" }));
		expect(res.status).toBe(405);
	});
});

describe("Router static traversal", () => {
	test("rejects a resolved path outside the web root", () => {
		expect(resolveStaticPath("/srv/h3bench/server/src/web", "/../secret.txt")).toBeNull();
		expect(resolveStaticPath("/srv/h3bench/server/src/web", "/../../etc/passwd")).toBeNull();
	});

	test("keeps percent-encoded separators inside the web root", () => {
		const target = resolveStaticPath("/srv/h3bench/server/src/web", "/..%2f..%2fetc%2fpasswd");
		expect(target).not.toBeNull();
		expect(target!.startsWith("/srv/h3bench/server/src/web/")).toBe(true);
	});
});

describe("Router error handling", () => {
	test("returns a generic 500 and hides the internal message", async () => {
		const errorSpy = spyOn(console, "error").mockImplementation(() => {});
		try {
			const router = await buildRouter(fakeAuth(true));
			router.add("GET", "/api/boom", () => {
				throw new Error("secret internal detail");
			}, { public: true });
			const res = await router.handle(request("/api/boom"));
			expect(res.status).toBe(500);
			const data = (await res.json()) as { error: string };
			expect(data).toEqual({ error: "internal error" });
			expect(JSON.stringify(data)).not.toContain("secret internal detail");
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("keeps specific 4xx messages", async () => {
		const router = await buildRouter(fakeAuth(false));
		router.add("GET", "/api/protected", () => json({ ok: true }));
		const res = await router.handle(request("/api/protected"));
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});
});
