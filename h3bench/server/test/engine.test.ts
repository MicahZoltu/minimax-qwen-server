import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Paths } from "../src/config.ts";
import type { CaseServiceLike } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { CaseService } from "../src/pipeline/cases.ts";
import { BenchmarkEngine, type EngineDeps } from "../src/pipeline/engine.ts";
import { CancelledError, JobManager, type JobHandle } from "../src/pipeline/jobs.ts";
import type { MetricsCollectorLike } from "../src/pipeline/metrics.ts";
import { assertPrerequisites } from "../src/pipeline/provision.ts";
import { buildSglangArgs } from "../src/pipeline/request.ts";
import { DockerSglangController, type CommandRunner, type SglangController } from "../src/pipeline/sglang.ts";
import { SseHub } from "../src/sse.ts";
import type { Arm, Case, CasesOverrides, JobProgress, Settings, SseEvent } from "../src/types.ts";
import { makeZip } from "./fixtures.ts";
import { startMockSglang, type MockSglang } from "./mock-sglang.ts";

const roots: string[] = [];
const mocks: MockSglang[] = [];
const stores: Store[] = [];

afterEach(async () => {
	while (stores.length > 0) stores.pop()!.close();
	while (mocks.length > 0) mocks.pop()!.stop();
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

function testSettings(overrides: { runsPerCase?: number; healthTimeoutSec?: number; requestTimeoutSec?: number } = {}): Settings {
	return {
		web: { host: "0.0.0.0", port: 8443, sessionHours: 12 },
		gpus: { h3: "0,1", ngpus: 2 },
		sglang: {
			ports: { fl2va: 30010, ref2va: 30011 },
			image: "h3bench/sglang:h3",
			healthTimeoutSec: overrides.healthTimeoutSec ?? 1200,
			requestTimeoutSec: overrides.requestTimeoutSec ?? 3600,
			mediaMount: "/data/media",
		},
		benchmark: {
			runsPerCase: overrides.runsPerCase ?? 1,
			seed: 1,
			defaultShortEdge: 768,
			defaultDurationSec: 5.0,
			defaultAspect: "auto",
			vramSampleMs: 500,
		},
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	};
}

function bf16Arm(): Arm {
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

function handle(): JobHandle {
	return { id: "test-job", log: () => {}, progress: () => {}, throwIfCancelled: () => {} };
}

interface Prepared {
	root: string;
	paths: Paths;
	settings: Settings;
	overrides: CasesOverrides;
	cases: CaseService;
	store: Store;
	events: SseEvent[];
	sse: SseHub;
	jobs: JobManager;
	mock: MockSglang;
	metrics: MetricsCollectorLike;
}

interface PrepareOptions {
	runsPerCase?: number;
	withRef2va?: boolean;
	healthTimeoutSec?: number;
	requestTimeoutSec?: number;
	mock?: { latencyMs?: number; fail?: boolean };
}

async function prepare(options: PrepareOptions = {}): Promise<Prepared> {
	const root = await mkdtemp(join(tmpdir(), "h3bench-engine-"));
	roots.push(root);
	const paths = testPaths(root);
	const settings = testSettings({
		runsPerCase: options.runsPerCase ?? 1,
		healthTimeoutSec: options.healthTimeoutSec,
		requestTimeoutSec: options.requestTimeoutSec,
	});
	await mkdir(join(paths.models, "MiniMax-H3", "FL2VA"), { recursive: true });
	await mkdir(join(paths.models, "MiniMax-H3", "Ref2VA"), { recursive: true });
	await writeFile(join(paths.models, "MiniMax-H3", "model_index.json"), "{}");
	await mkdir(paths.cases, { recursive: true });
	await writeFile(join(paths.cases, "Blob_01.zip"), makeZip([{ name: "Prompt.txt", data: "A gelatinous blob." }]));

	const overrides: CasesOverrides = {
		cases: {
			blob_01: { partition: "fl2va", task: "t2va", durationSeconds: 5.0, aspectRatio: "auto", conditions: [] },
		},
	};
	if (options.withRef2va) {
		await writeFile(
			join(paths.cases, "Raven_01.zip"),
			makeZip([{ name: "Prompt.txt", data: "A raven." }, { name: "Picture 1.png", data: new Uint8Array([137, 80, 78, 71]) }]),
		);
		overrides.cases.raven_01 = {
			partition: "ref2va",
			task: "ref2va",
			durationSeconds: 5.0,
			aspectRatio: "auto",
			conditions: [{ type: "image", file: "Picture 1.png", role: "reference" }],
		};
	}

	const cases = new CaseService(paths, settings, overrides);
	await cases.scan();

	const store = Store.open(paths.dbPath);
	stores.push(store);
	const events: SseEvent[] = [];
	const sse = { emit: (event: SseEvent) => events.push(event) } as unknown as SseHub;
	const jobs = new JobManager(store, sse);
	const mock = startMockSglang(options.mock);
	mocks.push(mock);
	const metrics: MetricsCollectorLike = { start: () => {}, stop: async () => 4096, peakMb: () => 4096 };
	return { root, paths, settings, overrides, cases, store, events, sse, jobs, mock, metrics };
}

function makeEngine(p: Prepared, overrides: Partial<EngineDeps> = {}): BenchmarkEngine {
	return new BenchmarkEngine({
		paths: p.paths,
		store: p.store,
		settings: p.settings,
		arms: [bf16Arm()],
		overrides: p.overrides,
		sse: p.sse,
		jobs: p.jobs,
		cases: p.cases,
		metrics: p.metrics,
		...overrides,
	});
}

function dockerController(p: Prepared, run?: CommandRunner, baseUrl?: () => string): DockerSglangController {
	return new DockerSglangController({
		settings: p.settings,
		paths: p.paths,
		run: run ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
		baseUrl: baseUrl ?? (() => p.mock.url),
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("waitFor timed out");
		await Bun.sleep(5);
	}
}

describe("BenchmarkEngine", () => {
	test("runs one arm and partition against the mock and records the run", async () => {
		const p = await prepare();
		const engine = makeEngine(p, { sglang: dockerController(p) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());

		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(1);
		const run = runs[0]!;
		expect(run.armId).toBe("bf16");
		expect(run.caseId).toBe("blob_01");
		expect(run.partition).toBe("fl2va");
		expect(run.status).toBe("completed");
		expect(run.durationMs).not.toBeNull();
		expect(run.vramPeakMb).toBe(4096);
		expect(run.loadMs).not.toBeNull();
		expect(run.outputPath).not.toBeNull();
		const info = await stat(run.outputPath!);
		expect(info.size).toBeGreaterThan(0);
		expect(p.mock.requests).toHaveLength(1);
		expect(p.events.some((event) => event.type === "run" && event.status === "completed")).toBe(true);
	});

	test("reports run progress against the planned total", async () => {
		const p = await prepare({ withRef2va: true, runsPerCase: 2 });
		const engine = makeEngine(p, { sglang: dockerController(p) });
		const updates: JobProgress[] = [];
		const h: JobHandle = {
			id: "test-job",
			log: () => {},
			progress: (patch) => updates.push({ current: 0, total: null, step: null, ...patch }),
			throwIfCancelled: () => {},
		};

		await engine.run({ arms: ["bf16"], cases: ["blob_01", "raven_01"], runs: 2 }, h);

		const last = updates.at(-1);
		expect(last?.total).toBe(4);
		expect(last?.current).toBe(4);
		expect(updates.some((update) => update.step !== null && update.step.includes("starting container"))).toBe(true);
		expect(updates.some((update) => update.step !== null && update.step.includes("run 1/2"))).toBe(true);
	});

	test("seeds depend only on the run index, identical across arms and cases", async () => {
		const p = await prepare({ withRef2va: true, runsPerCase: 3 });
		const armA = bf16Arm();
		const armB: Arm = { ...bf16Arm(), id: "bf16_8step", numInferenceSteps: 9 };
		const engine = makeEngine(p, { arms: [armA, armB], sglang: dockerController(p) });

		await engine.run({ arms: [armA.id, armB.id], cases: ["blob_01", "raven_01"], runs: 3 }, handle());

		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(12);
		for (let runIndex = 0; runIndex < 3; runIndex++) {
			const seeds = new Set(runs.filter((run) => run.runIndex === runIndex).map((run) => run.seed));
			expect(seeds).toEqual(new Set([runIndex + 1]));
		}
		const sentSeeds = new Set(p.mock.requests.map((request) => request.seed));
		expect(sentSeeds).toEqual(new Set([1, 2, 3]));
	});

	test("reused run rows store the seed actually sent", async () => {
		const p = await prepare();
		const engine = makeEngine(p, { sglang: dockerController(p) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());
		expect(p.store.listRuns({})[0]!.seed).toBe(1);

		p.settings.benchmark.seed = 5;
		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1, force: true }, handle());

		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(1);
		expect(runs[0]!.seed).toBe(5);
		expect(p.mock.requests[1]!.seed).toBe(5);
	});

	test("a failing run does not abort the benchmark and is recorded failed", async () => {
		const p = await prepare({ mock: { fail: true } });
		const engine = makeEngine(p, { sglang: dockerController(p) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 2 }, handle());

		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(2);
		expect(runs.every((run) => run.status === "failed")).toBe(true);
		expect(runs.every((run) => run.error !== null && run.error.length > 0)).toBe(true);
		expect(p.events.filter((event) => event.type === "run" && event.status === "failed")).toHaveLength(2);
	});

	test("a pass-level launch failure fails the job", async () => {
		const p = await prepare();
		const failing: CommandRunner = async (argv) =>
			argv[1] === "run" ? { code: 1, stdout: "", stderr: "no gpu" } : { code: 0, stdout: "", stderr: "" };
		const engine = makeEngine(p, { sglang: dockerController(p, failing) });

		const jobId = p.jobs.start("benchmark", {}, (h) => engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, h));
		await waitFor(() => p.store.getJob(jobId)?.status === "failed");

		const job = p.store.getJob(jobId)!;
		expect(job.status).toBe("failed");
		expect(job.error).toMatch(/failed to start bf16\/fl2va/);
		expect(p.store.listRuns({})).toHaveLength(0);
	});

	test("cancellation marks the in-flight run cancelled and stops the container", async () => {
		const p = await prepare();
		let stopCalls = 0;
		let engineRef: BenchmarkEngine | null = null;
		const controller: SglangController = {
			launch: async () => {},
			waitHealthy: async () => {},
			submit: async () => {
				engineRef?.stop();
				return "vid-1";
			},
			poll: async () => ({ status: "running" }),
			fetchContent: async () => 0,
			stop: async () => {
				stopCalls += 1;
			},
		};
		const engine = makeEngine(p, { sglang: controller });
		engineRef = engine;

		let caught: unknown;
		try {
			await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(CancelledError);
		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(1);
		expect(runs[0]!.status).toBe("cancelled");
		expect(runs[0]!.finishedAt).not.toBeNull();
		expect(runs[0]!.outputPath).toBeNull();
		expect(stopCalls).toBeGreaterThanOrEqual(1);
	});

	test("resume skips completed runs and does not relaunch an all-completed pass", async () => {
		const p = await prepare();
		let dockerRuns = 0;
		const run: CommandRunner = async (argv) => {
			if (argv[1] === "run") dockerRuns += 1;
			return { code: 0, stdout: "", stderr: "" };
		};
		const engine = makeEngine(p, { sglang: dockerController(p, run) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());
		expect(dockerRuns).toBe(1);
		const submitted = p.mock.requests.length;

		await engine.resume(handle());

		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(1);
		expect(runs[0]!.status).toBe("completed");
		expect(dockerRuns).toBe(1);
		expect(p.mock.requests).toHaveLength(submitted);
		expect(p.events.filter((event) => event.type === "run" && event.status === "completed")).toHaveLength(1);
	});

	test("multi-partition passes are serialized with no overlap", async () => {
		const p = await prepare({ withRef2va: true });
		const events: string[] = [];
		let active = 0;
		const controller: SglangController = {
			launch: async (spec) => {
				active += 1;
				if (active > 1) throw new Error("pass overlap");
				events.push(`launch:${spec.partition}`);
			},
			waitHealthy: async () => {},
			submit: async (_port, body) => {
				events.push(`submit:${body.task}`);
				return `id-${events.length}`;
			},
			poll: async () => ({ status: "completed" }),
			fetchContent: async () => 0,
			stop: async () => {
				active -= 1;
				events.push("stop");
			},
		};
		const engine = makeEngine(p, { sglang: controller });

		await engine.run({ arms: ["bf16"], cases: ["blob_01", "raven_01"], runs: 1 }, handle());

		expect(active).toBe(0);
		expect(events).toContain("launch:fl2va");
		expect(events).toContain("launch:ref2va");
		const firstStop = events.indexOf("stop");
		const secondLaunch = events.findIndex((event, index) => index > firstStop && event.startsWith("launch:"));
		expect(secondLaunch).toBeGreaterThan(firstStop);
		expect(p.store.listRuns({})).toHaveLength(2);
	});

	test("force re-runs a completed run", async () => {
		const p = await prepare();
		const engine = makeEngine(p, { sglang: dockerController(p) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());
		expect(p.mock.requests).toHaveLength(1);

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1, force: true }, handle());

		expect(p.mock.requests).toHaveLength(2);
		const runs = p.store.listRuns({});
		expect(runs).toHaveLength(1);
		expect(runs[0]!.status).toBe("completed");
	});

	test("a failed force-rerun clears the previous output path", async () => {
		const p = await prepare();
		let target = p.mock.url;
		const engine = makeEngine(p, { sglang: dockerController(p, undefined, () => target) });

		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1 }, handle());
		expect(p.store.listRuns({})[0]!.outputPath).not.toBeNull();

		const failing = startMockSglang({ fail: true });
		mocks.push(failing);
		target = failing.url;
		await engine.run({ arms: ["bf16"], cases: ["blob_01"], runs: 1, force: true }, handle());

		const run = p.store.listRuns({})[0]!;
		expect(run.status).toBe("failed");
		expect(run.outputPath).toBeNull();
	});

	test("sends frame_index and start_time_seconds on the wire and strips tag", async () => {
		const p = await prepare();
		const wireCase: Case = {
			id: "wire_01",
			label: "wire",
			zip: "Wire_01.zip",
			partition: "ref2va",
			task: "ref2va",
			promptFile: "Prompt.txt",
			promptText: "reference <Video 1>",
			durationSeconds: 5.0,
			aspectRatio: "auto",
			shortEdge: 768,
			numInferenceSteps: null,
			media: [],
			conditions: [
				{
					type: "video",
					uri: "file:///data/media/wire_01/V.mp4",
					role: "reference",
					frameIndex: 5,
					startTimeSeconds: 1.5,
					tag: "<Video 1>",
				},
			],
			notes: "",
		};
		const fakeCases: CaseServiceLike = {
			scan: async () => ({ generatedAt: "2026-10-03T00:00:00Z", cases: [wireCase] }),
			manifest: () => ({ generatedAt: "2026-10-03T00:00:00Z", cases: [wireCase] }),
			uploadZips: async () => [],
		};
		const engine = makeEngine(p, { cases: fakeCases, sglang: dockerController(p) });

		await engine.run({ arms: ["bf16"], cases: ["wire_01"], runs: 1 }, handle());

		expect(p.mock.requests).toHaveLength(1);
		const sent = p.mock.requests[0] as unknown as { conditions: Record<string, unknown>[] };
		expect(sent.conditions).toHaveLength(1);
		expect(sent.conditions[0]!.frame_index).toBe(5);
		expect(sent.conditions[0]!.start_time_seconds).toBe(1.5);
		expect("tag" in sent.conditions[0]!).toBe(false);
	});
});

describe("DockerSglangController.launch", () => {
	test("publishes the SGLang port, mounts models/media read-only, and appends the full serve tail", async () => {
		const p = await prepare();
		const calls: string[][] = [];
		const run: CommandRunner = async (argv) => {
			calls.push([...argv]);
			return { code: 0, stdout: "", stderr: "" };
		};
		const controller = dockerController(p, run);
		const arm = bf16Arm();
		const spec = {
			armId: arm.id,
			partition: "fl2va" as const,
			port: p.settings.sglang.ports.fl2va,
			modelVariant: "fl2va" as const,
			quantization: arm.quantization,
			textEncoderFp8: arm.textEncoderFp8,
			lora: null,
			arm,
		};

		await controller.launch(spec);

		const runCall = calls.find((argv) => argv[1] === "run");
		expect(runCall).toBeDefined();
		const argv = runCall!;
		const publishIndex = argv.indexOf("-p");
		expect(publishIndex).toBeGreaterThanOrEqual(0);
		expect(argv[publishIndex + 1]).toBe(`${spec.port}:${spec.port}`);
		expect(argv).toContain("--gpus");
		expect(argv[argv.indexOf("--gpus") + 1]).toBe(`"device=${p.settings.gpus.h3}"`);
		expect(argv).toContain(`${p.paths.models}:/models:ro`);
		expect(argv).toContain(`${p.paths.media}:${p.settings.sglang.mediaMount}:ro`);
		expect(argv.slice(argv.indexOf("sglang"))).toEqual(buildSglangArgs(spec, arm, p.settings));
	});
});

describe("assertPrerequisites", () => {
	async function basePaths(): Promise<Paths> {
		const root = await mkdtemp(join(tmpdir(), "h3bench-prereq-"));
		roots.push(root);
		const paths = testPaths(root);
		await mkdir(join(paths.models, "MiniMax-H3", "FL2VA"), { recursive: true });
		await mkdir(join(paths.models, "MiniMax-H3", "Ref2VA"), { recursive: true });
		await writeFile(join(paths.models, "MiniMax-H3", "model_index.json"), "{}");
		await mkdir(paths.data, { recursive: true });
		await writeFile(paths.manifestPath, "{}");
		return paths;
	}

	function fp8Arm(): Arm {
		return { ...bf16Arm(), id: "fp8", quantization: "fp8", textEncoderFp8: true };
	}

	test("passes for an arm with no arm-specific dependencies", async () => {
		const paths = await basePaths();
		await expect(assertPrerequisites(paths, [bf16Arm()])).resolves.toBeUndefined();
	});

	test("requires the FP8 text encoder when a selected arm enables textEncoderFp8", async () => {
		const paths = await basePaths();
		await expect(assertPrerequisites(paths, [fp8Arm()])).rejects.toThrow(/Qwen3-VL-32B-FP8/);
		await expect(assertPrerequisites(paths, [fp8Arm()])).rejects.toThrow(/02-fetch-models\.sh/);
		await mkdir(join(paths.models, "Qwen3-VL-32B-FP8"), { recursive: true });
		await expect(assertPrerequisites(paths, [fp8Arm()])).resolves.toBeUndefined();
	});

	test("requires a LoRA directory for each partition", async () => {
		const paths = await basePaths();
		const arm: Arm = {
			...bf16Arm(),
			id: "lightx2v_8step",
			lora: {
				fl2va: { path: "lora/fl2va", weightName: "w", scale: 1, alpha: 8 },
				ref2va: { path: "lora/ref2va", weightName: "w", scale: 1, alpha: 8 },
			},
		};
		await mkdir(join(paths.models, "lora", "fl2va"), { recursive: true });
		await expect(assertPrerequisites(paths, [arm])).rejects.toThrow(/lora\/ref2va/);
		await mkdir(join(paths.models, "lora", "ref2va"), { recursive: true });
		await expect(assertPrerequisites(paths, [arm])).resolves.toBeUndefined();
	});

	test("still fails when a base model directory is missing", async () => {
		const paths = await basePaths();
		await rm(join(paths.models, "MiniMax-H3", "Ref2VA"), { recursive: true, force: true });
		await expect(assertPrerequisites(paths, [bf16Arm()])).rejects.toThrow(/Ref2VA/);
	});

	test("points at the case uploader, not the model fetch, when the manifest is missing", async () => {
		const paths = await basePaths();
		await rm(paths.manifestPath, { force: true });
		await expect(assertPrerequisites(paths, [bf16Arm()])).rejects.toThrow(/upload case/);
		await expect(assertPrerequisites(paths, [bf16Arm()])).rejects.not.toThrow(/02-fetch-models/);
	});
});
