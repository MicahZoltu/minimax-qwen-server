import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { reconcileOutputs } from "../src/outputs/reconcile.ts";
import type { OutputInput } from "../src/db.ts";

let store: Store;
let userId: number;
const NOW = "2026-01-02T00:00:00.000Z";

beforeEach(() => {
	store = Store.open(":memory:");
	userId = store.createUser({ username: "alice", passwordHash: "h" }).id;
});

afterEach(() => {
	store.close();
});

function output(overrides: Partial<OutputInput> = {}) {
	return store.upsertOutput({
		jobId: null,
		ownerUserId: userId,
		model: "comfy",
		filename: "out.mp4",
		mime: "video/mp4",
		sizeBytes: 10,
		state: "available",
		localPath: "/outputs/out.mp4",
		persistentPath: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	});
}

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
			nowIso: () => NOW,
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
			nowIso: () => NOW,
		});

		expect(result).toEqual({ checked: 1, recovered: 0, lost: 1 });
		expect(store.getOutput(copying.id)?.state).toBe("lost");
	});

	test("reopens a completed job whose output file disappeared", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "comfy", kind: "v", params: {} });
		store.updateJob(job.id, { status: "completed" });
		const lost = output({ jobId: job.id, filename: "gone.mp4", localPath: "/outputs/gone.mp4" });

		reconcileOutputs({
			store,
			fileExists: () => false,
			nowIso: () => NOW,
		});

		expect(store.getOutput(lost.id)?.state).toBe("lost");
		const updated = store.getJob(job.id);
		expect(updated?.status).toBe("interrupted");
		expect(updated?.error).toContain("gone.mp4");
	});

	test("is idempotent once a missing output is already lost", () => {
		output({ localPath: "/outputs/missing.mp4" });
		const dependencies = {
			store,
			fileExists: () => false,
			nowIso: () => NOW,
		};

		expect(reconcileOutputs(dependencies).lost).toBe(1);
		expect(reconcileOutputs(dependencies).lost).toBe(0);
	});
});
