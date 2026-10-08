import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { JobManager } from "../src/pipeline/jobs.ts";
import { SseHub } from "../src/sse.ts";
import type { Job, Run, SseEvent } from "../src/types.ts";

let dir: string;
let store: Store;
let hub: SseHub;
let jobs: JobManager;

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
		await Bun.sleep(5);
	}
}

function frameReader(res: Response): () => Promise<string | null> {
	const reader = res.body?.getReader();
	if (reader === undefined) throw new Error("response has no body");
	const decoder = new TextDecoder();
	let buffer = "";
	return async () => {
		while (true) {
			const index = buffer.indexOf("\n\n");
			if (index >= 0) {
				const frame = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				return frame;
			}
			const result = await Promise.race([reader.read(), Bun.sleep(300).then(() => null)]);
			if (result === null || result.done) return null;
			buffer += decoder.decode(result.value, { stream: true });
		}
	};
}

async function drain(res: Response): Promise<string[]> {
	const next = frameReader(res);
	const frames: string[] = [];
	let frame = await next();
	while (frame !== null) {
		frames.push(frame);
		frame = await next();
	}
	return frames;
}

function makeRunningJob(id: string): Job {
	return {
		id,
		kind: "benchmark",
		status: "running",
		params: {},
		error: null,
		startedAt: new Date().toISOString(),
		finishedAt: null,
		createdAt: new Date().toISOString(),
	};
}

function makeRunningRun(): Omit<Run, "id"> {
	return {
		armId: "bf16",
		caseId: "blob_01",
		partition: "fl2va",
		runIndex: 0,
		seed: 1101,
		status: "running",
		durationMs: null,
		vramPeakMb: null,
		loadMs: null,
		outputPath: null,
		error: null,
		startedAt: new Date().toISOString(),
		finishedAt: null,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "h3bench-jobs-"));
	store = Store.open(join(dir, "test.sqlite"));
	hub = new SseHub();
	jobs = new JobManager(store, hub);
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("JobManager", () => {
	test("runs one job at a time and reports completion", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const id = jobs.start("setup-host", { step: 1 }, async (handle) => {
			handle.log("stdout", "started");
			await gate;
		});
		expect(jobs.isRunning()).toBe(true);
		expect(jobs.active()?.id).toBe(id);
		expect(() => jobs.start("setup-image", {}, async () => {})).toThrow(/already running/);

		release();
		await waitFor(() => !jobs.isRunning());
		expect(store.getJob(id)?.status).toBe("completed");
		expect(store.getJobLogs(id, 0).lines.map((line) => line.line)).toEqual(["started"]);
		expect(jobs.active()).toBeNull();
	});

	test("cancels a running job cooperatively", async () => {
		const id = jobs.start("benchmark", {}, async (handle) => {
			for (;;) {
				handle.throwIfCancelled();
				await Bun.sleep(5);
			}
		});
		await Bun.sleep(10);
		jobs.cancel(id);
		await waitFor(() => !jobs.isRunning());
		expect(store.getJob(id)?.status).toBe("cancelled");
	});

	test("records a failure with the error message", async () => {
		const id = jobs.start("setup-models", {}, async () => {
			throw new Error("download failed");
		});
		await waitFor(() => !jobs.isRunning());
		const job = store.getJob(id);
		expect(job?.status).toBe("failed");
		expect(job?.error).toBe("download failed");
		expect(store.getJobLogs(id, 0).lines.map((line) => line.line)).toContain("job failed: download failed");
	});

	test("emits job and log events to the SSE hub", async () => {
		const id = jobs.start("setup-host", {}, async (handle) => {
			handle.log("stdout", "hello");
		});
		await waitFor(() => !jobs.isRunning());
		const frames = await drain(hub.stream(new Request("http://localhost/api/events")));
		expect(frames.some((frame) => frame.includes("event: log") && frame.includes("hello"))).toBe(true);
		expect(frames.some((frame) => frame.includes("event: job") && frame.includes('"status":"running"'))).toBe(true);
		expect(frames.some((frame) => frame.includes("event: job") && frame.includes('"status":"completed"'))).toBe(true);
		expect(store.getJob(id)?.status).toBe("completed");
	});

	test("tracks progress while running and emits it on job events", async () => {
		const id = jobs.start("benchmark", {}, async (handle) => {
			handle.progress({ current: 1, total: 4, step: "bf16/fl2va" });
		});
		await waitFor(() => !jobs.isRunning());
		expect(jobs.progressOf(id)).toBeNull();
		const frames = await drain(hub.stream(new Request("http://localhost/api/events")));
		expect(
			frames.some(
				(frame) =>
					frame.includes("event: job") &&
					frame.includes('"current":1') &&
					frame.includes('"total":4') &&
					frame.includes('"step":"bf16/fl2va"'),
			),
		).toBe(true);
	});

	test("marks interrupted jobs and runs on boot without rerunning them", () => {
		store.createJob(makeRunningJob("job-boot"));
		store.createRun(makeRunningRun());
		jobs.resumeOnBoot();
		expect(store.getJob("job-boot")?.status).toBe("interrupted");
		expect(store.listRuns({})[0]?.status).toBe("interrupted");
		expect(jobs.isRunning()).toBe(false);
	});
});

describe("SseHub", () => {
	test("assigns monotonic ids and replays after Last-Event-ID", async () => {
		const first: SseEvent = { type: "log", jobId: "j", stream: "stdout", line: "one" };
		const second: SseEvent = { type: "log", jobId: "j", stream: "stdout", line: "two" };
		hub.emit(first);
		hub.emit(second);
		const frames = await drain(hub.stream(new Request("http://localhost/api/events", { headers: { "last-event-id": "1" } })));
		const data = frames.filter((frame) => frame.includes("data:"));
		expect(data).toHaveLength(1);
		expect(data[0]).toContain('"line":"two"');
		expect(data[0]).toContain("id: 2");
	});
});
