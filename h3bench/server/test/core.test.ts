import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../src/auth.ts";
import type { Paths } from "../src/config.ts";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { JobManager } from "../src/pipeline/jobs.ts";
import { Router } from "../src/router.ts";
import { buildStatus, parseGpus, parseProgressLine, registerCoreRoutes, type CommandRunner } from "../src/routes/core.ts";
import { SseHub } from "../src/sse.ts";
import type { CasesOverrides, Settings } from "../src/types.ts";

function testPaths(root: string): Paths {
	return {
		root,
		config: join(root, "config"),
		data: join(root, "data"),
		logs: join(root, "logs"),
		secrets: root,
		models: join(root, "models"),
		outputs: join(root, "outputs"),
		cases: join(root, "quality-tests"),
		media: join(root, "data", "media"),
		dbPath: join(root, "h3bench.sqlite"),
		manifestPath: join(root, "data", "manifest.json"),
	};
}

function makeSettings(overrides: { maxLoginAttempts?: number; lockoutMinutes?: number } = {}): Settings {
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
		security: { maxLoginAttempts: overrides.maxLoginAttempts ?? 5, lockoutMinutes: overrides.lockoutMinutes ?? 15 },
	};
}

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "h3bench-core-"));
	store = Store.open(join(dir, "test.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function build(password: string, settings: Settings): { router: Router; auth: Auth; ctx: AppContext } {
	const auth = new Auth(store, settings, dir);
	const overrides: CasesOverrides = { cases: {} };
	const ctx: AppContext = {
		settings,
		arms: [],
		overrides,
		paths: testPaths(dir),
		store,
		auth,
		sse: new SseHub(),
		jobs: new JobManager(store, new SseHub()),
		cases: null,
		engine: null,
	};
	const router = new Router(ctx);
	registerCoreRoutes(router, ctx);
	return { router, auth, ctx };
}

function loginRequest(password: string, forwarded?: string): Request {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (forwarded !== undefined) headers["x-forwarded-for"] = forwarded;
	return new Request("https://localhost/api/login", {
		method: "POST",
		headers,
		body: JSON.stringify({ password }),
	});
}

function tokenFrom(res: Response): string {
	const cookie = res.headers.get("set-cookie") ?? "";
	const match = cookie.match(/h3bench_session=([^;]+)/);
	if (match === null) throw new Error("expected a session cookie");
	return decodeURIComponent(match[1] as string);
}

function authedRequest(path: string, token: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", `h3bench_session=${token}`);
	return new Request(`https://localhost${path}`, { ...init, headers });
}

describe("core login and session", () => {
	test("logs in, reports the session, and logs out", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());

		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		expect(login.status).toBe(200);
		const token = tokenFrom(login);

		const session = await router.handle(authedRequest("/api/session", token), "1.2.3.4");
		expect(session.status).toBe(200);
		expect(await session.json()).toMatchObject({ authenticated: true });

		const logout = await router.handle(
			authedRequest("/api/logout", token, { method: "POST", headers: { "x-h3bench": "1" } }),
			"1.2.3.4",
		);
		expect(logout.status).toBe(200);

		const after = await router.handle(authedRequest("/api/session", token), "1.2.3.4");
		expect(after.status).toBe(401);
	});
});

describe("core setup models", () => {
	test("starts the model download with no body and no environment overlay", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());
		mkdirSync(join(dir, "scripts"), { recursive: true });
		writeFileSync(join(dir, "scripts", "02-fetch-models.sh"), "exit 0\n", "utf8");

		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		const token = tokenFrom(login);
		const res = await router.handle(
			authedRequest("/api/setup/models", token, { method: "POST", headers: { "x-h3bench": "1" } }),
			"1.2.3.4",
		);
		expect(res.status).toBe(202);
		const { jobId } = (await res.json()) as { jobId: string };
		expect(store.getJob(jobId)?.kind).toBe("setup-models");
		expect(store.getJob(jobId)?.params).toEqual({});

		const deadline = Date.now() + 5_000;
		while (["queued", "running"].includes(store.getJob(jobId)?.status ?? "")) {
			if (Date.now() > deadline) break;
			await Bun.sleep(20);
		}
		expect(store.getJob(jobId)?.status).toBe("completed");
	});
});

describe("parseProgressLine", () => {
	test("extracts staged counts and plain section markers", () => {
		expect(parseProgressLine("=== [2/3] Qwen3-VL-32B-Instruct-FP8 (text encoder) ===")).toEqual({
			current: 2,
			total: 3,
			step: "Qwen3-VL-32B-Instruct-FP8 (text encoder)",
		});
		expect(parseProgressLine("=== Docker Engine ===")).toEqual({ step: "Docker Engine" });
		expect(parseProgressLine("   === NVIDIA Container Toolkit ===  ")).toEqual({ step: "NVIDIA Container Toolkit" });
		expect(parseProgressLine("just a log line")).toBeNull();
	});
});

describe("parseGpus", () => {
	test("parses utilization, memory, temperature, and power, tolerating N/A", () => {
		const stdout = [
			"0, NVIDIA H200 NVL, 1024, 143771, 87, 42, 61, 412.5, 700.0",
			"1, NVIDIA H200 NVL, 2048, 143771, 0, 0, [N/A], [N/A], [N/A]",
		].join("\n");
		const gpus = parseGpus(stdout);
		expect(gpus).toHaveLength(2);
		expect(gpus[0]).toMatchObject({
			index: 0,
			name: "NVIDIA H200 NVL",
			usedMb: 1024,
			totalMb: 143771,
			utilization: 87,
			memoryUtilization: 42,
			temperatureC: 61,
			powerDrawW: 412.5,
			powerLimitW: 700,
		});
		expect(gpus[1]).toMatchObject({ index: 1, utilization: 0, memoryUtilization: 0, temperatureC: null, powerDrawW: null, powerLimitW: null });
	});
});

describe("core aggregate logs", () => {
	test("GET /api/logs returns lines from every job with their job ids", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());
		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		const token = tokenFrom(login);

		store.appendJobLog("job-a", "stdout", "alpha");
		store.appendJobLog("job-b", "stderr", "beta");

		const res = await router.handle(authedRequest("/api/logs?offset=0", token), "1.2.3.4");
		expect(res.status).toBe(200);
		const data = (await res.json()) as { offset: number; lines: { jobId: string; stream: string; line: string }[] };
		expect(data.lines.map((line) => line.jobId)).toEqual(["job-a", "job-b"]);
		expect(data.lines.map((line) => line.line)).toEqual(["alpha", "beta"]);
		expect(data.lines[1]!.stream).toBe("stderr");
	});
});

describe("core hugging face token", () => {
	test("stores a token at 0600 and never returns it", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());
		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		const token = tokenFrom(login);

		const res = await router.handle(
			authedRequest("/api/setup/hf-token", token, {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ token: "hf_secret_value" }),
			}),
			"1.2.3.4",
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, hfTokenSet: true });

		const file = join(dir, "hf.env");
		expect(readFileSync(file, "utf8")).toBe("HF_TOKEN=hf_secret_value\n");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("rejects an empty token", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());
		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		const token = tokenFrom(login);
		const res = await router.handle(
			authedRequest("/api/setup/hf-token", token, {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ token: "   " }),
			}),
			"1.2.3.4",
		);
		expect(res.status).toBe(400);
	});

	test("passes the stored token to the download script", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings());
		mkdirSync(join(dir, "scripts"), { recursive: true });
		writeFileSync(join(dir, "scripts", "02-fetch-models.sh"), "printf '%s' \"$HF_TOKEN\" > token.out\n", "utf8");

		const login = await router.handle(loginRequest(password as string), "1.2.3.4");
		const token = tokenFrom(login);
		await router.handle(
			authedRequest("/api/setup/hf-token", token, {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ token: "hf_env_token" }),
			}),
			"1.2.3.4",
		);

		const res = await router.handle(
			authedRequest("/api/setup/models", token, { method: "POST", headers: { "x-h3bench": "1" } }),
			"1.2.3.4",
		);
		expect(res.status).toBe(202);
		const { jobId } = (await res.json()) as { jobId: string };
		const deadline = Date.now() + 5_000;
		while (["queued", "running"].includes(store.getJob(jobId)?.status ?? "")) {
			if (Date.now() > deadline) break;
			await Bun.sleep(20);
		}
		expect(store.getJob(jobId)?.status).toBe("completed");
		expect(readFileSync(join(dir, "token.out"), "utf8")).toBe("hf_env_token");
	});
});

describe("buildStatus active job", () => {
	test("reflects the active job even inside the status cache window", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { ctx } = build(password as string, makeSettings());
		const run: CommandRunner = async () => ({ exitCode: 0, stdout: "", stderr: "" });

		await buildStatus(ctx, run);

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const id = ctx.jobs.start("setup-image", {}, async (handle) => {
			handle.progress({ step: "building" });
			await gate;
		});

		const during = await buildStatus(ctx, run);
		expect(during.activeJob?.id).toBe(id);

		release();
		const deadline = Date.now() + 2_000;
		while (ctx.jobs.isRunning()) {
			if (Date.now() > deadline) break;
			await Bun.sleep(5);
		}

		const after = await buildStatus(ctx, run);
		expect(after.activeJob).toBeNull();
	});
});

describe("core lockout keyed by socket ip", () => {
	test("locks out an ip after the maximum failures and ignores X-Forwarded-For", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings({ maxLoginAttempts: 3 }));

		expect((await router.handle(loginRequest("wrong-1", "1.1.1.1"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-2", "1.1.1.1"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-3", "1.1.1.1"), "9.9.9.9")).status).toBe(401);

		const locked = await router.handle(loginRequest("wrong-4", "1.1.1.1"), "9.9.9.9");
		expect(locked.status).toBe(429);

		const rotatedHeader = await router.handle(loginRequest("wrong-5", "2.2.2.2"), "9.9.9.9");
		expect(rotatedHeader.status).toBe(429);

		const correctWithRotatedHeader = await router.handle(loginRequest(password as string, "2.2.2.2"), "9.9.9.9");
		expect(correctWithRotatedHeader.status).toBe(429);
	});

	test("does not lock out a different socket ip", async () => {
		const { password } = Auth.ensurePassword(dir);
		const { router } = build(password as string, makeSettings({ maxLoginAttempts: 2 }));

		expect((await router.handle(loginRequest("wrong-1"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-2"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-3"), "9.9.9.9")).status).toBe(429);

		const otherIp = await router.handle(loginRequest(password as string), "8.8.8.8");
		expect(otherIp.status).toBe(200);
	});

	test("honours X-Forwarded-For when trustProxy is enabled", async () => {
		const { password } = Auth.ensurePassword(dir);
		const base = makeSettings({ maxLoginAttempts: 2 });
		const trusted = { ...base, security: { ...base.security, trustProxy: true } } as unknown as Settings;
		const { router } = build(password as string, trusted);

		expect((await router.handle(loginRequest("wrong-1", "1.1.1.1"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-2", "1.1.1.1"), "9.9.9.9")).status).toBe(401);
		expect((await router.handle(loginRequest("wrong-3", "1.1.1.1"), "9.9.9.9")).status).toBe(429);
		expect((await router.handle(loginRequest("wrong-3", "2.2.2.2"), "9.9.9.9")).status).toBe(401);
	});
});

describe("sse hub", () => {
	test("emits a heartbeat and replays events after Last-Event-ID", async () => {
		const hub = new SseHub(20);
		hub.emit({ type: "log", jobId: "job-1", stream: "stdout", line: "one" });
		hub.emit({ type: "log", jobId: "job-1", stream: "stdout", line: "two" });

		const res = hub.stream(new Request("https://localhost/api/events", { headers: { "last-event-id": "1" } }));
		if (res.body === null) throw new Error("expected a stream body");
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let text = "";
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline) {
			const result = await reader.read();
			if (result.done) break;
			text += decoder.decode(result.value, { stream: true });
			if (text.includes(": ping") && text.includes('"line":"two"')) break;
		}
		await reader.cancel();

		expect(text).toContain(": ping");
		expect(text).toContain('"line":"two"');
		expect(text).not.toContain('"line":"one"');
	});
});
