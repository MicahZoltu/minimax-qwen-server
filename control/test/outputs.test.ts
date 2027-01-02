import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_MEDIA_BYTES, MAX_RETAINED_OUTPUT_BYTES } from "../src/constants.ts";
import { Store } from "../src/db.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import { reconcileOutputs } from "../src/outputs/reconcile.ts";
import { checkRetainedOutputs, type RetainedOutputFiles } from "../src/outputs/retention.ts";
import { removeStoredOutput } from "../src/outputs/removal.ts";
import type { OutputInput } from "../src/db.ts";

let store: Store;
let jobs: JobStore;
let userId: number;

beforeEach(() => {
	store = Store.open(":memory:");
	jobs = createJobStore({ now: () => Date.now() });
	userId = 1;
});

afterEach(() => {
	store.close();
});

function output(overrides: Partial<OutputInput> = {}) {
	return store.upsertOutput({
		jobId: null,
		ownerUserId: userId,
		model: "tela",
		filename: "out.mp4",
		mime: "video/mp4",
		sizeBytes: 10,
		state: "available",
		localPath: "/outputs/out.mp4",
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	});
}

describe("stored output removal", () => {
	test("keeps the row and reports the failure when the file cannot be removed", async () => {
		const stored = output({ filename: "stuck.mp4", localPath: "/outputs/stuck.mp4" });
		const warnings: string[] = [];

		const result = await removeStoredOutput(
			{
				store,
				jobs,
				files: {
					exists: () => true,
					removeTree: async () => ({ kind: "failed", description: "device busy" }),
				},
				outputsDir: "/outputs",
				logger: { warn: (message) => warnings.push(message) },
			},
			stored,
		);

		expect(result).toEqual({ kind: "failed", description: "device busy" });
		expect(store.getOutput(stored.id)).not.toBeNull();
		expect(warnings).toHaveLength(1);
	});

	test("deletes the row once the file is gone", async () => {
		const stored = output({ filename: "free.mp4", localPath: "/outputs/free.mp4" });
		const removed: string[] = [];

		const result = await removeStoredOutput(
			{
				store,
				jobs,
				files: {
					exists: () => true,
					removeTree: async (path) => {
						removed.push(path);
						return { kind: "ok" };
					},
				},
				outputsDir: "/outputs",
				logger: { warn: () => {} },
			},
			stored,
		);

		expect(result).toEqual({ kind: "removed" });
		expect(removed).toEqual(["/outputs/free.mp4"]);
		expect(store.getOutput(stored.id)).toBeNull();
	});
});

describe("output reconciliation", () => {
	test("recovers a copying row whose file exists and marks missing rows lost", () => {
		const present = output({ filename: "present.mp4", localPath: "/outputs/present.mp4" });
		const missing = output({ filename: "missing.mp4", localPath: "/outputs/missing.mp4" });
		const copying = output({
			filename: "copying.mp4",
			localPath: "/outputs/copying.mp4",
			state: "copying",
		});
		const noPath = output({ filename: "no-path.mp4", localPath: null });
		const presentFiles = new Set(["/outputs/present.mp4", "/outputs/copying.mp4"]);

		const result = reconcileOutputs({
			store,
			fileExists: (path) => presentFiles.has(path),
		});

		expect(result).toEqual({ checked: 4, recovered: 1, lost: 2 });
		expect(store.getOutput(present.id)?.state).toBe("available");
		expect(store.getOutput(missing.id)?.state).toBe("lost");
		expect(store.getOutput(noPath.id)?.state).toBe("lost");
		expect(store.getOutput(copying.id)?.state).toBe("available");
	});

	test("marks a copying row lost when the crash happened before the file existed", () => {
		const copying = output({
			filename: "partial.mp4",
			localPath: "/outputs/partial.mp4",
			state: "copying",
		});

		const result = reconcileOutputs({
			store,
			fileExists: () => false,
		});

		expect(result).toEqual({ checked: 1, recovered: 0, lost: 1 });
		expect(store.getOutput(copying.id)?.state).toBe("lost");
	});

	test("marks a completed job's disappeared output lost and leaves the job completed", () => {
		const job = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.settle(job.id, "completed");
		const lost = output({ jobId: job.id, filename: "gone.mp4", localPath: "/outputs/gone.mp4" });

		reconcileOutputs({
			store,
			fileExists: () => false,
		});

		expect(store.getOutput(lost.id)?.state).toBe("lost");
		const updated = jobs.get(job.id);
		expect(updated?.status).toBe("completed");
		expect(jobs.list({ status: "interrupted" })).toHaveLength(0);
	});

	test("is idempotent once a missing output is already lost", () => {
		output({ localPath: "/outputs/missing.mp4" });
		const dependencies = {
			store,
			fileExists: () => false,
		};

		expect(reconcileOutputs(dependencies).lost).toBe(1);
		expect(reconcileOutputs(dependencies).lost).toBe(0);
	});
});

describe("retained output budget", () => {
	const outputsDir = "/outputs";

	function filesReporting(sizes: Record<string, number>): RetainedOutputFiles {
		return { fileSize: (path) => sizes[path] ?? null };
	}

	test("admits a job whose media still fits beside the outputs the user retains", () => {
		output({ filename: "held.mp4", localPath: "/outputs/held.mp4" });

		const budget = checkRetainedOutputs(
			filesReporting({ "/outputs/held.mp4": MAX_RETAINED_OUTPUT_BYTES - MAX_MEDIA_BYTES }),
			outputsDir,
			userId,
			store.listOutputs(),
		);

		expect(budget).toEqual({ kind: "ok" });
	});

	test("refuses a job once the media it may add would exceed the cap", () => {
		output({ filename: "held.mp4", localPath: "/outputs/held.mp4" });

		const budget = checkRetainedOutputs(
			filesReporting({ "/outputs/held.mp4": MAX_RETAINED_OUTPUT_BYTES - MAX_MEDIA_BYTES + 1 }),
			outputsDir,
			userId,
			store.listOutputs(),
		);

		expect(budget.kind).toBe("over-cap");
	});

	test("counts only the owner's files inside the outputs directory", () => {
		const other = 2;
		output({ filename: "mine.mp4", localPath: "/outputs/mine.mp4" });
		output({ filename: "theirs.mp4", localPath: "/outputs/theirs.mp4", ownerUserId: other });
		output({ filename: "escaped.mp4", localPath: "/elsewhere/escaped.mp4" });
		const sizes = {
			"/outputs/mine.mp4": 1,
			"/outputs/theirs.mp4": MAX_RETAINED_OUTPUT_BYTES,
			"/elsewhere/escaped.mp4": MAX_RETAINED_OUTPUT_BYTES,
		};

		const budget = checkRetainedOutputs(filesReporting(sizes), outputsDir, userId, store.listOutputs());

		expect(budget).toEqual({ kind: "ok" });
	});
});
