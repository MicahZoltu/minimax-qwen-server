import { beforeEach, describe, expect, test } from "bun:test";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import { deleteOutput, getOutput, listOutputs, outputOfJob } from "../src/outputs.ts";
import type { Job } from "../src/types.ts";

let jobs: JobStore;
let alice: number;
let bob: number;

function enqueueJob(ownerUserId: number, kind = "video"): Job {
	return jobs.enqueue({ ownerUserId, model: "tela", kind, params: {} });
}

function completeJob(ownerUserId: number, remoteId: string, finishedAt = "2026-01-01T00:10:00.000Z"): Job {
	const job = enqueueJob(ownerUserId);
	jobs.setStatus(job.id, "running", { remoteId });
	jobs.settle(job.id, "completed", { finishedAt });
	const completed = jobs.get(job.id);
	if (completed === null) throw new Error("expected the completed job");
	return completed;
}

beforeEach(() => {
	jobs = createJobStore({ now: () => Date.parse("2026-01-01T00:00:00.000Z") });
	alice = 1;
	bob = 2;
});

describe("derived outputs", () => {
	test("a completed job holding an engine video id becomes an output", () => {
		const job = completeJob(alice, "vid-1");

		const outputId = job.outputId;
		if (outputId === null) throw new Error("expected a derived output id");
		const output = outputOfJob(job);
		expect(output).toEqual({
			id: outputId,
			jobId: job.id,
			ownerUserId: alice,
			model: "tela",
			filename: `${job.id}.mp4`,
			mime: "video/mp4",
			sizeBytes: null,
			state: "available",
			createdAt: "2026-01-01T00:10:00.000Z",
			videoId: "vid-1",
		});
	});

	test("a job that is not completed, has no video id, or was deleted holds no output", () => {
		const queued = enqueueJob(alice);
		expect(outputOfJob(queued)).toBeNull();

		const completedWithoutVideo = enqueueJob(alice);
		jobs.settle(completedWithoutVideo.id, "completed", { finishedAt: "2026-01-01T00:10:00.000Z" });
		const settled = jobs.get(completedWithoutVideo.id);
		if (settled === null) throw new Error("expected the settled job");
		expect(settled.outputId).toBeNull();
		expect(outputOfJob(settled)).toBeNull();

		const deleted = completeJob(alice, "vid-2");
		jobs.markJobDeleted(deleted.id);
		const marked = jobs.get(deleted.id);
		if (marked === null) throw new Error("expected the deleted job");
		expect(marked.status).toBe("completed");
		expect(marked.deletedAt).not.toBeNull();
		expect(outputOfJob(marked)).toBeNull();
	});

	test("lists outputs newest first and filters by owner, model, job and state", () => {
		const first = completeJob(alice, "vid-1", "2026-01-01T00:10:00.000Z");
		const second = completeJob(bob, "vid-2", "2026-01-01T00:20:00.000Z");

		expect(listOutputs(jobs).map((output) => output.jobId)).toEqual([second.id, first.id]);
		expect(listOutputs(jobs, { ownerUserId: alice }).map((output) => output.jobId)).toEqual([first.id]);
		expect(listOutputs(jobs, { model: "tela" })).toHaveLength(2);
		expect(listOutputs(jobs, { jobId: first.id }).map((output) => output.jobId)).toEqual([first.id]);
		expect(listOutputs(jobs, { state: "available" })).toHaveLength(2);
	});

	// The store mints the output id only for a job that settled completed without being deleted and with a video id in hand, so a row carrying an id carries the video id behind it and one that lost that pairing is a defect rather than a video that is gone.
	test("refuses a settled job whose output id outlived its video id", () => {
		const job = completeJob(alice, "vid-1");
		const broken: Job = { ...job, remoteId: null };

		expect(() => outputOfJob(broken)).toThrow(/without the video id/);
	});

	test("looks an output up by its listing id", () => {
		const job = completeJob(alice, "vid-1");
		const output = outputOfJob(job);
		if (output === null) throw new Error("expected an output");
		expect(getOutput(jobs, output.id)?.jobId).toBe(job.id);
		expect(getOutput(jobs, 999)).toBeNull();
	});

	test("deleting an output clears the job's output id and keeps the job in the list", () => {
		const job = completeJob(alice, "vid-1");
		const output = outputOfJob(job);
		if (output === null) throw new Error("expected an output");

		expect(deleteOutput(jobs, output.id)).toBe(true);

		expect(getOutput(jobs, output.id)).toBeNull();
		expect(listOutputs(jobs)).toEqual([]);
		const remaining = jobs.get(job.id);
		expect(remaining?.status).toBe("completed");
		expect(remaining?.outputId).toBeNull();
		expect(deleteOutput(jobs, output.id)).toBe(false);
	});

	test("each completed job receives its own listing id", () => {
		const first = completeJob(alice, "vid-1");
		const second = completeJob(alice, "vid-2");
		expect(first.outputId).not.toBeNull();
		expect(second.outputId).not.toBeNull();
		expect(first.outputId).not.toBe(second.outputId);
	});
});
