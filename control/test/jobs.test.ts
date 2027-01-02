import { beforeEach, describe, expect, test } from "bun:test";
import { MAX_RETAINED_SETTLED_JOBS } from "../src/constants.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import type { JobStatus } from "../src/types.ts";

let jobs: JobStore;
let userId: number;

// Accounts live in their own store, so a job's owner is just an id here.
const BOB_ID = 2;

beforeEach(() => {
	jobs = createJobStore({ now: () => Date.now() });
	userId = 1;
});

function status(jobId: string): JobStatus | undefined {
	return jobs.get(jobId)?.status;
}

describe("jobs", () => {
	test("enqueues with increasing positions and reads them back", () => {
		const first = jobs.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "video",
			params: { prompt: "a" },
		});
		const second = jobs.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "image",
			params: { prompt: "b" },
			tag: "demo",
			priority: 3,
		});
		expect(first.status).toBe("queued");
		expect(first.position).toBe(0);
		expect(second.position).toBe(1);
		expect(second.params.tag).toBe("demo");
		expect(second.params.priority).toBe(3);
		expect(first.params.priority).toBe(0);
		expect(jobs.get(first.id)?.id).toBe(first.id);
		expect(jobs.get("missing")).toBeNull();
		expect(jobs.depth()).toBe(2);
	});

	test("lists jobs by filter in position order", () => {
		const a = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "image", params: {} });
		const c = jobs.enqueue({ ownerUserId: BOB_ID, model: "tela", kind: "video", params: {} });

		expect(jobs.list().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(jobs.list({ model: "tela" }).map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(jobs.list({ ownerUserId: BOB_ID }).map((j) => j.id)).toEqual([c.id]);
		expect(jobs.list({ status: "queued" })).toHaveLength(3);
		expect(jobs.list({ status: "running" })).toHaveLength(0);
	});

	test("updates job fields", () => {
		const job = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		expect(
			jobs.setStatus(job.id, "running", {
				remoteId: "remote-1",
				attempt: 1,
				startedAt: "2026-01-01T00:00:00.000Z",
			}),
		).toBe(true);
		jobs.updateJob(job.id, { params: { prompt: "changed" } });
		const updated = jobs.get(job.id);
		expect(updated?.status).toBe("running");
		expect(updated?.remoteId).toBe("remote-1");
		expect(updated?.attempt).toBe(1);
		expect(updated?.params).toEqual({ prompt: "changed" });
	});

	test("keeps a job error exactly as the writer supplied it", () => {
		const job = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		const error = "upstream rejected token=job-secret";
		jobs.updateJob(job.id, { error });
		expect(jobs.get(job.id)?.error).toBe(error);
		expect(jobs.settle(job.id, "failed", { error })).toBe(true);
		expect(jobs.get(job.id)?.error).toBe(error);
	});

	test("returns a snapshot a caller cannot use to change what the store holds", () => {
		const job = jobs.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "video",
			params: { request: { prompt: "a fox" } },
		});
		const read = jobs.get(job.id);
		if (read === null) throw new Error("expected the enqueued job");
		read.status = "completed";
		read.params.request = { prompt: "a wolf" };

		expect(status(job.id)).toBe("queued");
		expect(jobs.list()[0]?.params.request).toEqual({ prompt: "a fox" });
	});

	test("reorders queued jobs and keeps positions dense", () => {
		const a = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const c = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });

		jobs.reorder(c.id, 0);
		expect(jobs.list().map((j) => j.id)).toEqual([c.id, a.id, b.id]);
		expect(jobs.list().map((j) => j.position)).toEqual([0, 1, 2]);

		jobs.reorder(c.id, 2);
		expect(jobs.list().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(jobs.list().map((j) => j.position)).toEqual([0, 1, 2]);

		jobs.reorder(a.id, 99);
		expect(jobs.list().map((j) => j.id)).toEqual([b.id, c.id, a.id]);
	});

	test("rejects reordering a non-queued job", () => {
		const job = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.claimNext();
		expect(() => jobs.reorder(job.id, 0)).toThrow();
	});

	test("claimNext claims the lowest position and marks it running", () => {
		const a = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });

		const claimed = jobs.claimNext();
		expect(claimed?.id).toBe(a.id);
		expect(claimed?.status).toBe("running");
		expect(claimed?.admittedAt).not.toBeNull();
		expect(claimed?.startedAt).not.toBeNull();
		expect(jobs.depth()).toBe(1);

		expect(jobs.claimNext()?.id).toBe(b.id);
		expect(jobs.claimNext()).toBeNull();
	});

	test("claimNext respects reordering", () => {
		jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.reorder(b.id, 0);
		expect(jobs.claimNext()?.id).toBe(b.id);
	});

	test("next answers the first runnable job and skips a deleted one", () => {
		const deleted = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const live = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.updateJob(deleted.id, { deletedAt: "2026-01-02T00:00:00.000Z" });

		expect(jobs.next()?.id).toBe(live.id);
		jobs.markJobDeleted(live.id);
		expect(jobs.next()).toBeNull();
		expect(jobs.claimNext()).toBeNull();
	});

	test("cancel only cancels queued jobs", () => {
		const a = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		expect(jobs.cancel(a.id)).toBe(true);
		expect(status(a.id)).toBe("cancelled");
		jobs.claimNext();
		expect(status(b.id)).toBe("running");
		expect(jobs.cancel(b.id)).toBe(false);
	});

	test("cancels an interrupted job and never overwrites a finished one", () => {
		const interrupted = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.setStatus(interrupted.id, "interrupted");
		expect(jobs.cancel(interrupted.id)).toBe(true);
		expect(status(interrupted.id)).toBe("cancelled");

		const completed = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		expect(
			jobs.settle(completed.id, "completed", { finishedAt: "2026-01-01T00:00:00.000Z" }),
		).toBe(true);
		expect(jobs.setStatus(completed.id, "queued")).toBe(false);
		expect(jobs.settle(completed.id, "cancelled")).toBe(false);
		expect(jobs.cancel(completed.id)).toBe(false);
		expect(status(completed.id)).toBe("completed");
	});

	test("deleting a job reclaims a job that can still run in the same write as the marker", () => {
		const queued = jobs.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "v",
			params: { request: { prompt: "a fox in snow" } },
		});
		const running = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.setStatus(running.id, "running", { remoteId: "remote-1" });
		const completed = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.settle(completed.id, "completed", { finishedAt: "2026-01-01T00:00:00.000Z" });

		const deletedQueued = jobs.markJobDeleted(queued.id);
		expect(deletedQueued?.status).toBe("cancelled");
		expect(deletedQueued?.deletedAt).not.toBeNull();
		expect(deletedQueued?.finishedAt).not.toBeNull();
		// The stored request is dropped with the marker, so a deleted job retains no prompt.
		expect(deletedQueued?.params).toEqual({});

		const deletedRunning = jobs.markJobDeleted(running.id);
		expect(deletedRunning?.status).toBe("cancelled");
		expect(deletedRunning?.remoteId).toBeNull();

		const deletedCompleted = jobs.markJobDeleted(completed.id);
		expect(deletedCompleted?.status).toBe("completed");
		expect(deletedCompleted?.deletedAt).not.toBeNull();
		expect(deletedCompleted?.finishedAt).toBe("2026-01-01T00:00:00.000Z");

		expect(jobs.markJobDeleted("missing")).toBeNull();
	});

	test("marks only running jobs interrupted", () => {
		const running = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const queued = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		jobs.setStatus(running.id, "running");
		jobs.settle(queued.id, "completed");

		expect(jobs.markRunningJobsInterrupted()).toBe(1);
		expect(status(running.id)).toBe("interrupted");
		expect(jobs.get(running.id)?.finishedAt).not.toBeNull();
		expect(status(queued.id)).toBe("completed");
	});

	test("queue order and statuses hold together across claim, cancel, and interruption", () => {
		const a = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "i", params: {} });
		const c = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "w", params: {} });
		expect(jobs.claimNext()?.id).toBe(a.id);
		expect(jobs.cancel(c.id)).toBe(true);

		expect(jobs.list().map((job) => job.id)).toEqual([a.id, b.id, c.id]);
		expect(status(a.id)).toBe("running");
		expect(status(b.id)).toBe("queued");
		expect(status(c.id)).toBe("cancelled");
		expect(jobs.depth()).toBe(1);

		expect(jobs.markRunningJobsInterrupted()).toBe(1);
		expect(status(a.id)).toBe("interrupted");
		expect(jobs.get(a.id)?.finishedAt).not.toBeNull();
	});

	// A retained settled job holds up to a full request's params and the list clones them, so the settled history is capped and the oldest whole job goes as newer ones settle: the queue and the running job are never evicted, and a job evicted is gone from every read.
	test("evicts the oldest settled job whole once the retained history is full", () => {
		const settled: string[] = [];
		for (let index = 0; index < MAX_RETAINED_SETTLED_JOBS + 3; index += 1) {
			const job = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: { request: { frames: index } } });
			jobs.setStatus(job.id, "running", { remoteId: `vid-${index}` });
			jobs.settle(job.id, "completed", { finishedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString() });
			settled.push(job.id);
		}
		const queued = jobs.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: { request: {} } });

		expect(jobs.list()).toHaveLength(MAX_RETAINED_SETTLED_JOBS + 1);
		expect(jobs.get(settled[0] ?? "")).toBeNull();
		expect(jobs.get(settled[2] ?? "")).toBeNull();
		// The newest settled job keeps its whole row, params and all, rather than a row stripped of what it held.
		const newest = jobs.get(settled[settled.length - 1] ?? "");
		expect(newest?.status).toBe("completed");
		expect(newest?.outputId).not.toBeNull();
		expect(newest?.params).toMatchObject({ request: { frames: MAX_RETAINED_SETTLED_JOBS + 2 } });
		// The job still waiting in the queue is untouched by the settled history filling up.
		expect(jobs.get(queued.id)?.status).toBe("queued");
	});

	test("fails fast when a field update names no job it holds", () => {
		expect(() => jobs.updateJob("missing", { error: "no such job" })).toThrow();
	});
});
