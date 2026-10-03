import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Auth } from "../src/auth.ts";
import type { Paths } from "../src/config.ts";
import type { AppContext, BenchmarkEngineLike, CaseServiceLike } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { JobManager } from "../src/pipeline/jobs.ts";
import { Router } from "../src/router.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { SseHub } from "../src/sse.ts";
import type { Arm, Case, CasesOverrides, Run, Settings } from "../src/types.ts";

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

function arm(): Arm {
	return {
		id: "bf16",
		label: "H3 BF16 (native)",
		quantization: "none",
		textEncoderFp8: false,
		numInferenceSteps: 50,
		lora: null,
		partitions: {
			fl2va: { flowShift: 12.0, audioFlowShift: 3.0 },
			ref2va: { flowShift: 12.0, audioFlowShift: 3.0 },
		},
	};
}

function manifestCase(id = "blob_01"): Case {
	return {
		id,
		label: id,
		zip: `${id}.zip`,
		partition: "fl2va",
		task: "t2va",
		promptFile: "Prompt.txt",
		promptText: "a blob",
		durationSeconds: 5.0,
		aspectRatio: "auto",
		shortEdge: 768,
		numInferenceSteps: null,
		media: [],
		conditions: [],
		notes: "",
	};
}

interface ContextOptions {
	cases?: CaseServiceLike | null;
	engine?: BenchmarkEngineLike | null;
	manifestCases?: Case[];
}

async function buildContext(options: ContextOptions = {}): Promise<{ ctx: AppContext; router: Router }> {
	const root = await mkdtemp(join(tmpdir(), "h3bench-api-"));
	roots.push(root);
	const paths = testPaths(root);
	const store = Store.open(join(root, "h3bench.sqlite"));
	stores.push(store);
	const sse = new SseHub();
	const jobs = new JobManager(store, sse);
	const auth = { validate: (token?: string) => token === "good" } as unknown as Auth;
	const engine: BenchmarkEngineLike | null =
		options.engine === undefined
			? { run: async () => {}, stop: () => {}, resume: async () => {} }
			: options.engine;
	const manifest = { generatedAt: "2026-10-03T00:00:00Z", cases: options.manifestCases ?? [manifestCase()] };
	const cases: CaseServiceLike | null =
		options.cases === undefined
			? {
					scan: async () => manifest,
					manifest: () => manifest,
					uploadZips: async () => [],
				}
			: options.cases;
	const overrides: CasesOverrides = { cases: {} };
	const ctx: AppContext = {
		settings: testSettings(),
		arms: [arm()],
		overrides,
		paths,
		store,
		auth,
		sse,
		jobs,
		cases,
		engine,
	};
	const router = new Router(ctx);
	registerRoutes(router, ctx);
	return { ctx, router };
}

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

function authed(path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", "h3bench_session=good");
	return request(path, { ...init, headers });
}

function insertRun(store: Store, patch: Partial<Run> & { armId: string; caseId: string; runIndex: number }): number {
	return store.createRun({
		armId: patch.armId,
		caseId: patch.caseId,
		partition: patch.partition ?? "fl2va",
		runIndex: patch.runIndex,
		seed: patch.seed ?? 1101,
		status: patch.status ?? "completed",
		durationMs: patch.durationMs ?? 100,
		vramPeakMb: patch.vramPeakMb ?? 1000,
		loadMs: patch.loadMs ?? 10,
		outputPath: patch.outputPath ?? null,
		error: patch.error ?? null,
		startedAt: patch.startedAt ?? null,
		finishedAt: patch.finishedAt ?? null,
	});
}

describe("api routes", () => {
	test("GET /api/arms requires authentication", async () => {
		const { router } = await buildContext();
		const res = await router.handle(request("/api/arms"));
		expect(res.status).toBe(401);
	});

	test("GET /api/arms lists the configured arms", async () => {
		const { router } = await buildContext();
		const res = await router.handle(authed("/api/arms"));
		expect(res.status).toBe(200);
		const data = (await res.json()) as { items: Arm[] };
		expect(data.items).toHaveLength(1);
		expect(data.items[0]!.id).toBe("bf16");
	});

	test("GET /api/cases returns the manifest cases", async () => {
		const { router } = await buildContext({ manifestCases: [manifestCase("blob_01"), manifestCase("raven_01")] });
		const res = await router.handle(authed("/api/cases"));
		expect(res.status).toBe(200);
		const data = (await res.json()) as { items: Case[]; generatedAt: string };
		expect(data.items).toHaveLength(2);
		expect(data.items.map((entry) => entry.id)).toEqual(["blob_01", "raven_01"]);
	});

	test("GET /api/cases returns 503 when the case service is null", async () => {
		const { router } = await buildContext({ cases: null });
		const res = await router.handle(authed("/api/cases"));
		expect(res.status).toBe(503);
	});

	test("GET /api/runs returns an empty list", async () => {
		const { router } = await buildContext();
		const res = await router.handle(authed("/api/runs"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ items: [] });
	});

	test("GET /api/results/summary returns an empty list", async () => {
		const { router } = await buildContext();
		const res = await router.handle(authed("/api/results/summary"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ items: [] });
	});

	test("GET /api/runs/:id/output returns 404 for a missing run", async () => {
		const { router } = await buildContext();
		const res = await router.handle(authed("/api/runs/999/output"));
		expect(res.status).toBe(404);
	});

	test("GET /api/runs/:id/output rejects path traversal", async () => {
		const { ctx, router } = await buildContext();
		const outside = join(ctx.paths.root, "secret.mp4");
		await writeFile(outside, "secret");
		const id = insertRun(ctx.store, { armId: "bf16", caseId: "blob_01", runIndex: 0, outputPath: outside });
		const res = await router.handle(authed(`/api/runs/${id}/output`));
		expect(res.status).toBe(404);
	});

	test("GET /api/runs/:id/output streams the media with sanitized headers", async () => {
		const { ctx, router } = await buildContext();
		const dest = join(ctx.paths.outputs, "bf16", "blob_01", "run-0.mp4");
		await mkdir(join(ctx.paths.outputs, "bf16", "blob_01"), { recursive: true });
		await writeFile(dest, "mock-mp4-body");
		const id = insertRun(ctx.store, {
			armId: 'bad"\r\nInjected',
			caseId: "blob_01",
			runIndex: 0,
			outputPath: dest,
		});

		const res = await router.handle(authed(`/api/runs/${id}/output`));

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("video/mp4");
		const disposition = res.headers.get("content-disposition") ?? "";
		expect(disposition).not.toContain("\r");
		expect(disposition).not.toContain("\n");
		expect(disposition).toBe('attachment; filename="bad___Injected-blob_01-run0.mp4"');
		expect(await res.text()).toBe("mock-mp4-body");
	});

	test("POST /api/benchmark/start returns a job id", async () => {
		const { router } = await buildContext();
		const res = await router.handle(
			authed("/api/benchmark/start", {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }),
			}),
		);
		expect(res.status).toBe(202);
		const data = (await res.json()) as { id: string };
		expect(typeof data.id).toBe("string");
		expect(data.id.length).toBeGreaterThan(0);
	});

	test("POST /api/benchmark/start returns 503 when the engine is null", async () => {
		const { router } = await buildContext({ engine: null });
		const res = await router.handle(
			authed("/api/benchmark/start", {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }),
			}),
		);
		expect(res.status).toBe(503);
	});

	test("POST /api/benchmark/start rejects unknown arms and cases", async () => {
		const { router } = await buildContext();
		const unknownArm = await router.handle(
			authed("/api/benchmark/start", {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ arms: ["nope"] }),
			}),
		);
		expect(unknownArm.status).toBe(400);
		expect(await unknownArm.json()).toEqual({ error: "unknown arm: nope" });

		const unknownCase = await router.handle(
			authed("/api/benchmark/start", {
				method: "POST",
				headers: { "content-type": "application/json", "x-h3bench": "1" },
				body: JSON.stringify({ cases: ["nope"] }),
			}),
		);
		expect(unknownCase.status).toBe(400);
		expect(await unknownCase.json()).toEqual({ error: "unknown case: nope" });
	});

	test("POST /api/benchmark/stop stops the engine", async () => {
		let stops = 0;
		const engine: BenchmarkEngineLike = {
			run: async () => {},
			stop: () => {
				stops += 1;
			},
			resume: async () => {},
		};
		const { router } = await buildContext({ engine });
		const res = await router.handle(
			authed("/api/benchmark/stop", { method: "POST", headers: { "x-h3bench": "1" } }),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(stops).toBe(1);
	});

	test("POST /api/benchmark/start is blocked without the csrf header", async () => {
		const { router } = await buildContext();
		const res = await router.handle(
			authed("/api/benchmark/start", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}),
		);
		expect(res.status).toBe(403);
	});
});
