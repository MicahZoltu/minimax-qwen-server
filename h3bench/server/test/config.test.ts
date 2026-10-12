import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadArms, loadOverrides, loadSettings, parseGpuIndices, resolvePaths } from "../src/config.ts";

const SETTINGS = {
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
		runsPerCase: 3,
		seed: 1101,
		defaultShortEdge: 768,
		defaultDurationSec: 5.0,
		defaultAspect: "auto",
		vramSampleMs: 500,
	},
	security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
};

const ARMS = {
	arms: [
		{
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
		},
	],
};

const OVERRIDES = {
	cases: {
		blob_01: {
			partition: "fl2va",
			task: "t2va",
			durationSeconds: 15.0,
			conditions: [],
		},
	},
};

let root: string;

function writeConfig(files: Record<string, unknown>): void {
	mkdirSync(join(root, "config"), { recursive: true });
	for (const [name, value] of Object.entries(files)) {
		writeFileSync(join(root, "config", name), JSON.stringify(value), "utf8");
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "h3bench-config-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("resolvePaths", () => {
	test("derives every path from the root", () => {
		const paths = resolvePaths("/srv/h3bench");
		expect(paths.root).toBe("/srv/h3bench");
		expect(paths.config).toBe("/srv/h3bench/config");
		expect(paths.data).toBe("/srv/h3bench/data");
		expect(paths.logs).toBe("/srv/h3bench/logs");
		expect(paths.secrets).toBe("/srv/h3bench/secrets");
		expect(paths.models).toBe("/srv/h3bench/models");
		expect(paths.outputs).toBe("/srv/h3bench/outputs");
		expect(paths.cases).toBe("/srv/h3bench/quality-tests");
		expect(paths.media).toBe("/srv/h3bench/data/media");
		expect(paths.dbPath).toBe("/srv/h3bench/data/h3bench.sqlite");
		expect(paths.manifestPath).toBe("/srv/h3bench/data/manifest.json");
	});
});

describe("loadSettings", () => {
	test("parses the full settings file", () => {
		writeConfig({ "settings.json": SETTINGS });
		const settings = loadSettings(root);
		expect(settings.web.port).toBe(8443);
		expect(settings.sglang.ports.ref2va).toBe(30011);
		expect(settings.security.maxLoginAttempts).toBe(5);
	});

	test("throws a descriptive error for a missing key", () => {
		const broken = { ...SETTINGS, security: { maxLoginAttempts: 5 } };
		writeConfig({ "settings.json": broken });
		expect(() => loadSettings(root)).toThrow(/settings\.security\.lockoutMinutes/);
	});

	test("throws for an out-of-range port", () => {
		const broken = { ...SETTINGS, web: { host: "0.0.0.0", port: 70000, sessionHours: 12 } };
		writeConfig({ "settings.json": broken });
		expect(() => loadSettings(root)).toThrow(/settings\.web\.port/);
	});

	test("rejects fractional values where integers are required", () => {
		const broken = { ...SETTINGS, benchmark: { ...SETTINGS.benchmark, runsPerCase: 2.5 } };
		writeConfig({ "settings.json": broken });
		expect(() => loadSettings(root)).toThrow(/settings\.benchmark\.runsPerCase/);
	});

	test("rejects negative and zero values where positive integers are required", () => {
		const negative = { ...SETTINGS, gpus: { h3: "0,1", ngpus: -1 } };
		writeConfig({ "settings.json": negative });
		expect(() => loadSettings(root)).toThrow(/settings\.gpus\.ngpus/);

		const zero = { ...SETTINGS, benchmark: { ...SETTINGS.benchmark, vramSampleMs: 0 } };
		writeConfig({ "settings.json": zero });
		expect(() => loadSettings(root)).toThrow(/settings\.benchmark\.vramSampleMs/);
	});

	test("defaults trustProxy to false and parses an explicit boolean", () => {
		writeConfig({ "settings.json": SETTINGS });
		expect(loadSettings(root).security.trustProxy).toBe(false);

		const trusted = { ...SETTINGS, security: { ...SETTINGS.security, trustProxy: true } };
		writeConfig({ "settings.json": trusted });
		expect(loadSettings(root).security.trustProxy).toBe(true);

		const broken = { ...SETTINGS, security: { ...SETTINGS.security, trustProxy: "yes" } };
		writeConfig({ "settings.json": broken });
		expect(() => loadSettings(root)).toThrow(/settings\.security\.trustProxy/);
	});
});

describe("parseGpuIndices", () => {
	test("does not turn the trailing newline into a phantom GPU", () => {
		expect(parseGpuIndices("0\n")).toEqual([0]);
		expect(parseGpuIndices("0\n1\n")).toEqual([0, 1]);
		expect(parseGpuIndices("")).toEqual([]);
		expect(parseGpuIndices("\n")).toEqual([]);
	});
});

describe("loadSettings gpu detection", () => {
	function withoutGpus(): Record<string, unknown> {
		const copy = structuredClone(SETTINGS) as Record<string, unknown>;
		delete copy.gpus;
		return copy;
	}

	test("auto-detects all visible GPUs when gpus is omitted", () => {
		writeConfig({ "settings.json": withoutGpus() });
		const settings = loadSettings(root, { detectedGpuIds: [0, 1] });
		expect(settings.gpus).toEqual({ h3: "0,1", ngpus: 2 });
	});

	test("supports a single detected GPU", () => {
		writeConfig({ "settings.json": withoutGpus() });
		const settings = loadSettings(root, { detectedGpuIds: [0] });
		expect(settings.gpus).toEqual({ h3: "0", ngpus: 1 });
	});

	test("falls back to one GPU when none are detected", () => {
		writeConfig({ "settings.json": withoutGpus() });
		const settings = loadSettings(root, { detectedGpuIds: [] });
		expect(settings.gpus).toEqual({ h3: "0", ngpus: 1 });
	});

	test("an explicit gpus block overrides detection", () => {
		writeConfig({ "settings.json": SETTINGS });
		const settings = loadSettings(root, { detectedGpuIds: [0, 1, 2, 3] });
		expect(settings.gpus).toEqual({ h3: "0,1", ngpus: 2 });
	});

	test("H3BENCH_GPUS overrides detection when gpus is omitted", () => {
		writeConfig({ "settings.json": withoutGpus() });
		process.env.H3BENCH_GPUS = "1";
		try {
			const settings = loadSettings(root, { detectedGpuIds: [0, 1] });
			expect(settings.gpus).toEqual({ h3: "1", ngpus: 1 });
		} finally {
			delete process.env.H3BENCH_GPUS;
		}
	});

	test("H3BENCH_GPUS ignores trailing separators", () => {
		writeConfig({ "settings.json": withoutGpus() });
		process.env.H3BENCH_GPUS = "0,";
		try {
			const settings = loadSettings(root, { detectedGpuIds: [0, 1] });
			expect(settings.gpus).toEqual({ h3: "0", ngpus: 1 });
		} finally {
			delete process.env.H3BENCH_GPUS;
		}
	});
});

describe("loadArms", () => {
	test("parses arms and their partition params", () => {
		writeConfig({ "arms.json": ARMS });
		const arms = loadArms(root);
		expect(arms).toHaveLength(1);
		expect(arms[0]?.id).toBe("bf16");
		expect(arms[0]?.lora).toBeNull();
		expect(arms[0]?.partitions.fl2va.flowShift).toBe(12);
	});

	test("rejects an invalid quantization enum", () => {
		const broken = structuredClone(ARMS) as { arms: { quantization: string }[] };
		broken.arms[0]!.quantization = "int8";
		writeConfig({ "arms.json": broken });
		expect(() => loadArms(root)).toThrow(/quantization/);
	});

	test("rejects duplicate arm ids", () => {
		const broken = structuredClone(ARMS) as { arms: unknown[] };
		broken.arms.push(structuredClone(ARMS.arms[0]));
		writeConfig({ "arms.json": broken });
		expect(() => loadArms(root)).toThrow(/duplicate arm id/);
	});

	test("rejects a lora entry that is null for a partition", () => {
		const broken = structuredClone(ARMS) as { arms: { lora: unknown }[] };
		broken.arms[0]!.lora = {
			fl2va: null,
			ref2va: { path: "lora/ref", weightName: "ref", scale: 1, alpha: 1 },
		};
		writeConfig({ "arms.json": broken });
		expect(() => loadArms(root)).toThrow(/lora must define both fl2va and ref2va/);
	});

	test("accepts a lora entry defined for both partitions", () => {
		const withLora = structuredClone(ARMS) as { arms: { lora: unknown }[] };
		withLora.arms[0]!.lora = {
			fl2va: { path: "lora/fl", weightName: "fl", scale: 1, alpha: 1 },
			ref2va: { path: "lora/ref", weightName: "ref", scale: 1, alpha: 1 },
		};
		writeConfig({ "arms.json": withLora });
		const arms = loadArms(root);
		expect(arms[0]?.lora?.fl2va.path).toBe("lora/fl");
		expect(arms[0]?.lora?.ref2va.path).toBe("lora/ref");
	});
});

describe("loadOverrides", () => {
	test("parses per-case overrides", () => {
		writeConfig({ "cases.overrides.json": OVERRIDES });
		const overrides = loadOverrides(root);
		expect(overrides.cases.blob_01?.task).toBe("t2va");
		expect(overrides.cases.blob_01?.conditions).toEqual([]);
	});

	test("rejects an invalid task enum", () => {
		writeConfig({ "cases.overrides.json": { cases: { blob_01: { task: "t2i" } } } });
		expect(() => loadOverrides(root)).toThrow(/task/);
	});
});

describe("shipped arms.json", () => {
	const shippedRoot = join(import.meta.dir, "..", "..");

	test("defines the FP8 step sweep as endpoint-inclusive sigma counts", () => {
		const arms = loadArms(shippedRoot);
		const byId = new Map(arms.map((arm) => [arm.id, arm]));
		const expected: Record<string, number> = { fp8_10step: 11, fp8_15step: 16, fp8_25step: 26 };
		for (const [id, steps] of Object.entries(expected)) {
			const arm = byId.get(id);
			expect(arm).toBeDefined();
			expect(arm?.quantization).toBe("fp8");
			expect(arm?.textEncoderFp8).toBe(true);
			expect(arm?.lora).toBeNull();
			expect(arm?.numInferenceSteps).toBe(steps);
		}
	});
});
