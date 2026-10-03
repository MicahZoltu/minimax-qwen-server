import { describe, expect, test } from "bun:test";
import type { GpuSample, MetricsCollectorLike } from "../src/pipeline/metrics.ts";
import { aggregate, MetricsCollector, parseGpuIds } from "../src/pipeline/metrics.ts";
import type { Run } from "../src/types.ts";

function makeRun(partial: Partial<Run> & { runIndex: number }): Run {
	return {
		id: partial.id ?? partial.runIndex + 1,
		armId: partial.armId ?? "bf16",
		caseId: partial.caseId ?? "blob_01",
		partition: partial.partition ?? "fl2va",
		runIndex: partial.runIndex,
		seed: partial.seed ?? 1101,
		status: partial.status ?? "completed",
		durationMs: partial.durationMs ?? null,
		vramPeakMb: partial.vramPeakMb ?? null,
		loadMs: partial.loadMs ?? null,
		outputPath: partial.outputPath ?? null,
		error: partial.error ?? null,
		startedAt: partial.startedAt ?? null,
		finishedAt: partial.finishedAt ?? null,
	};
}

function scriptedCollector(script: GpuSample[][], gpuIds: number[]): MetricsCollectorLike {
	let cursor = 0;
	return new MetricsCollector({
		intervalMs: 5,
		gpuIds,
		sample: async () => {
			const value = script[Math.min(cursor, script.length - 1)] ?? [];
			cursor += 1;
			return value;
		},
	});
}

describe("parseGpuIds", () => {
	test("parses a comma separated device list", () => {
		expect(parseGpuIds("0,1")).toEqual([0, 1]);
		expect(parseGpuIds(" 2 , 3 ")).toEqual([2, 3]);
		expect(parseGpuIds("")).toEqual([]);
	});
});

describe("MetricsCollector", () => {
	test("tracks the peak only over owned gpu ids", async () => {
		const collector = scriptedCollector(
			[
				[{ index: 0, usedMb: 100 }, { index: 1, usedMb: 900 }],
				[{ index: 0, usedMb: 300 }],
				[{ index: 0, usedMb: 200 }, { index: 2, usedMb: 9999 }],
			],
			[0],
		);
		collector.start();
		await Bun.sleep(30);
		expect(await collector.stop()).toBe(300);
		expect(collector.peakMb()).toBe(300);
	});

	test("resets the peak when started again", async () => {
		const collector = scriptedCollector([[{ index: 0, usedMb: 500 }]], [0]);
		collector.start();
		await Bun.sleep(10);
		expect(await collector.stop()).toBe(500);
		collector.start();
		await Bun.sleep(10);
		expect(await collector.stop()).toBe(500);
	});

	test("stop awaits an in-flight sample", async () => {
		let resolveSample: (samples: GpuSample[]) => void = () => {};
		const collector = new MetricsCollector({
			intervalMs: 10_000,
			gpuIds: [0],
			sample: () =>
				new Promise<GpuSample[]>((resolve) => {
					resolveSample = resolve;
				}),
		});
		collector.start();
		resolveSample([{ index: 0, usedMb: 777 }]);
		expect(await collector.stop()).toBe(777);
	});

	test("never throws when the sampler fails", async () => {
		const collector = new MetricsCollector({
			intervalMs: 5,
			gpuIds: [0],
			sample: async () => {
				throw new Error("nvidia-smi unavailable");
			},
		});
		collector.start();
		await Bun.sleep(20);
		expect(await collector.stop()).toBe(0);
	});
});

describe("aggregate", () => {
	test("groups runs and computes medians, min and max over completed runs", () => {
		const runs: Run[] = [
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 0, durationMs: 100, vramPeakMb: 1000 }),
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 1, durationMs: 300, vramPeakMb: 2000 }),
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 2, status: "failed" }),
			makeRun({ armId: "a", caseId: "d", partition: "ref2va", runIndex: 0, durationMs: 500, vramPeakMb: 3000 }),
		];

		const summary = aggregate(runs);
		expect(summary).toHaveLength(2);

		const first = summary.find((entry) => entry.caseId === "c");
		expect(first).toBeDefined();
		expect(first!.runs).toBe(3);
		expect(first!.completed).toBe(2);
		expect(first!.failed).toBe(1);
		expect(first!.medianMs).toBe(200);
		expect(first!.minMs).toBe(100);
		expect(first!.maxMs).toBe(300);
		expect(first!.vramPeakMb).toBe(2000);

		const second = summary.find((entry) => entry.caseId === "d");
		expect(second).toBeDefined();
		expect(second!.runs).toBe(1);
		expect(second!.completed).toBe(1);
		expect(second!.failed).toBe(0);
		expect(second!.medianMs).toBe(500);
		expect(second!.minMs).toBe(500);
		expect(second!.maxMs).toBe(500);
		expect(second!.vramPeakMb).toBe(3000);
	});

	test("uses the odd middle and returns nulls without completed runs", () => {
		const runs: Run[] = [
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 0, durationMs: 10 }),
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 1, durationMs: 30 }),
			makeRun({ armId: "a", caseId: "c", partition: "fl2va", runIndex: 2, durationMs: 20 }),
			makeRun({ armId: "a", caseId: "e", partition: "fl2va", runIndex: 0, status: "failed" }),
		];

		const summary = aggregate(runs);
		const grouped = summary.find((entry) => entry.caseId === "c");
		expect(grouped!.medianMs).toBe(20);
		expect(grouped!.minMs).toBe(10);
		expect(grouped!.maxMs).toBe(30);

		const empty = summary.find((entry) => entry.caseId === "e");
		expect(empty!.medianMs).toBeNull();
		expect(empty!.minMs).toBeNull();
		expect(empty!.maxMs).toBeNull();
		expect(empty!.vramPeakMb).toBeNull();
	});
});
