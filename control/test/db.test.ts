import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import type { OutputInput } from "../src/db.ts";
import { createIdGenerator, newId } from "../src/ids.ts";
import type { InstanceRecord } from "../src/types.ts";

let store: Store;
let userId: number;

function makeInstance(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
	const now = new Date().toISOString();
	return {
		uuid: "uuid-1",
		name: "tela-control-1",
		productName: "pro-6000-1x",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
		status: "launching",
		osBooted: false,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
		launchWarning: null,
		launchedAt: now,
		readyAt: null,
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

// Accounts live in their own store, so a job's owner is just an id here.
const BOB_ID = 2;

beforeEach(() => {
	store = Store.open(":memory:");
	userId = 1;
});

afterEach(() => {
	store.close();
});

describe("instances", () => {
	test("upserts, reads, lists and finds the latest", () => {
		store.upsertInstance(makeInstance({ updatedAt: "2026-01-01T00:00:00.000Z" }));
		expect(store.getInstance("uuid-1")?.name).toBe("tela-control-1");
		expect(store.getInstance("missing")).toBeNull();

		store.upsertInstance(makeInstance({ uuid: "uuid-2", name: "tela-control-2", updatedAt: "2026-01-01T00:00:01.000Z" }));
		expect(store.listInstances()).toHaveLength(2);

		store.upsertInstance(makeInstance({ status: "ready", readyAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }));
		const updated = store.getInstance("uuid-1");
		expect(updated?.status).toBe("ready");
		expect(updated?.readyAt).toBe("2026-01-02T00:00:00.000Z");
		expect(store.listInstances()).toHaveLength(2);

		expect(store.latestInstance()?.uuid).toBe("uuid-1");
	});

	test("round-trips booleans", () => {
		store.upsertInstance(makeInstance({ degraded: true, osBooted: true, active: false }));
		const record = store.getInstance("uuid-1");
		expect(record?.degraded).toBe(true);
		expect(record?.osBooted).toBe(true);
		expect(record?.active).toBe(false);
	});

	test("returns null from latestInstance when empty", () => {
		expect(store.latestInstance()).toBeNull();
	});
});

describe("jobs", () => {
	test("enqueues with increasing positions and reads them back", () => {
		const first = store.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "video",
			params: { prompt: "a" },
		});
		const second = store.enqueue({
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
		expect(store.getJob(first.id)?.id).toBe(first.id);
		expect(store.getJob("missing")).toBeNull();
		expect(store.depth()).toBe(2);
	});

	test("lists jobs by filter in position order", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "image", params: {} });
		const c = store.enqueue({ ownerUserId: BOB_ID, model: "tela", kind: "video", params: {} });

		expect(store.listJobs().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs({ model: "tela" }).map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs({ ownerUserId: BOB_ID }).map((j) => j.id)).toEqual([c.id]);
		expect(store.listJobs({ status: "queued" })).toHaveLength(3);
		expect(store.listJobs({ status: "running" })).toHaveLength(0);
	});

	test("updates job fields", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		expect(
			store.moveJob(job.id, "running", {
				remoteId: "remote-1",
				attempt: 1,
				startedAt: "2026-01-01T00:00:00.000Z",
			}),
		).toBe(true);
		store.updateJob(job.id, { params: { prompt: "changed" } });
		const updated = store.getJob(job.id);
		expect(updated?.status).toBe("running");
		expect(updated?.remoteId).toBe("remote-1");
		expect(updated?.attempt).toBe(1);
		expect(updated?.params).toEqual({ prompt: "changed" });
	});

	test("persists a job error exactly as the writer supplied it", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "video", params: {} });
		const error = "upstream rejected token=job-secret";
		store.updateJob(job.id, { error });
		expect(store.getJob(job.id)?.error).toBe(error);
		expect(store.moveJob(job.id, "failed", { error })).toBe(true);
		expect(store.getJob(job.id)?.error).toBe(error);
	});

	test("reorders queued jobs and keeps positions dense", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const c = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });

		store.reorder(c.id, 0);
		expect(store.listJobs().map((j) => j.id)).toEqual([c.id, a.id, b.id]);
		expect(store.listJobs().map((j) => j.position)).toEqual([0, 1, 2]);

		store.reorder(c.id, 2);
		expect(store.listJobs().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs().map((j) => j.position)).toEqual([0, 1, 2]);

		store.reorder(a.id, 99);
		expect(store.listJobs().map((j) => j.id)).toEqual([b.id, c.id, a.id]);
	});

	test("rejects reordering a non-queued job", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.claimNext();
		expect(() => store.reorder(job.id, 0)).toThrow();
	});

	test("claimNext claims the lowest position and marks it running", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });

		const claimed = store.claimNext();
		expect(claimed?.id).toBe(a.id);
		expect(claimed?.status).toBe("running");
		expect(claimed?.admittedAt).not.toBeNull();
		expect(claimed?.startedAt).not.toBeNull();
		expect(store.depth()).toBe(1);

		expect(store.claimNext()?.id).toBe(b.id);
		expect(store.claimNext()).toBeNull();
	});

	test("claimNext respects reordering", () => {
		store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.reorder(b.id, 0);
		expect(store.claimNext()?.id).toBe(b.id);
	});

	test("cancel only cancels queued jobs", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		expect(store.cancel(a.id)).toBe(true);
		expect(store.getJob(a.id)?.status).toBe("cancelled");
		store.claimNext();
		expect(store.getJob(b.id)?.status).toBe("running");
		expect(store.cancel(b.id)).toBe(false);
	});

	test("cancels an interrupted job and never overwrites a finished one", () => {
		const interrupted = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.moveJob(interrupted.id, "interrupted");
		expect(store.cancel(interrupted.id)).toBe(true);
		expect(store.getJob(interrupted.id)?.status).toBe("cancelled");

		const completed = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		expect(store.moveJob(completed.id, "completed", { finishedAt: "2026-01-01T00:00:00.000Z" })).toBe(true);
		expect(store.moveJob(completed.id, "queued")).toBe(false);
		expect(store.moveJob(completed.id, "cancelled")).toBe(false);
		expect(store.cancel(completed.id)).toBe(false);
		expect(store.getJob(completed.id)?.status).toBe("completed");
	});

	test("deleting a job reclaims a job that can still run in the same write as the marker", () => {
		const queued = store.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "v",
			params: { request: { prompt: "a fox in snow" } },
		});
		const running = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.moveJob(running.id, "running", { remoteId: "remote-1" });
		const completed = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.moveJob(completed.id, "completed", { finishedAt: "2026-01-01T00:00:00.000Z" });

		const deletedQueued = store.markJobDeleted(queued.id);
		expect(deletedQueued?.status).toBe("cancelled");
		expect(deletedQueued?.deletedAt).not.toBeNull();
		expect(deletedQueued?.finishedAt).not.toBeNull();
		// The stored request is dropped with the marker, so a deleted job retains no prompt.
		expect(deletedQueued?.params).toEqual({});

		const deletedRunning = store.markJobDeleted(running.id);
		expect(deletedRunning?.status).toBe("cancelled");
		expect(deletedRunning?.remoteId).toBeNull();

		const deletedCompleted = store.markJobDeleted(completed.id);
		expect(deletedCompleted?.status).toBe("completed");
		expect(deletedCompleted?.deletedAt).not.toBeNull();
		expect(deletedCompleted?.finishedAt).toBe("2026-01-01T00:00:00.000Z");

		expect(store.markJobDeleted("missing")).toBeNull();
	});

	test("marks only running jobs interrupted", () => {
		const running = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const queued = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.moveJob(running.id, "running");
		store.moveJob(queued.id, "completed");

		expect(store.markRunningJobsInterrupted()).toBe(1);
		expect(store.getJob(running.id)?.status).toBe("interrupted");
		expect(store.getJob(running.id)?.finishedAt).not.toBeNull();
		expect(store.getJob(queued.id)?.status).toBe("completed");
	});
});

describe("outputs", () => {
	function createOutput(jobId: string | null, overrides: Partial<OutputInput> = {}) {
		return store.upsertOutput({
			jobId,
			ownerUserId: userId,
			model: "tela",
			filename: "out.mp4",
			mime: "video/mp4",
			sizeBytes: 1024,
			state: "available",
			localPath: "/outputs/out.mp4",
			createdAt: "2026-01-01T00:00:00.000Z",
			...overrides,
		});
	}

	test("creates, gets and updates outputs", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const output = createOutput(job.id);
		expect(output.id).toBeGreaterThan(0);
		expect(store.getOutput(output.id)?.filename).toBe("out.mp4");
		expect(store.getOutput(999)).toBeNull();

		const updated = store.updateOutput(output.id, { state: "lost", sizeBytes: 2048 });
		expect(updated?.state).toBe("lost");
		expect(updated?.sizeBytes).toBe(2048);
	});

	test("upserts a repeated collect for the same job and filename", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const first = createOutput(job.id, {
			filename: "clip.mp4",
			state: "copying",
			sizeBytes: null,
		});
		const second = createOutput(job.id, {
			filename: "clip.mp4",
			state: "available",
			sizeBytes: 2048,
			localPath: "/outputs/clip.mp4",
		});

		expect(second.id).toBe(first.id);
		expect(store.listOutputs({ jobId: job.id })).toHaveLength(1);
		expect(store.getOutput(first.id)?.state).toBe("available");
		expect(store.getOutput(first.id)?.sizeBytes).toBe(2048);
	});

	test("keeps separate rows for different files of one job", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const first = createOutput(job.id, { filename: "one.png" });
		const second = createOutput(job.id, { filename: "two.png" });

		expect(second.id).not.toBe(first.id);
		expect(store.listOutputs({ jobId: job.id })).toHaveLength(2);
	});

	test("marking an output lost leaves the completed job as it finished", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		store.moveJob(job.id, "completed");
		const output = createOutput(job.id);

		const lost = store.markOutputLost(output.id);

		expect(lost?.state).toBe("lost");
		expect(store.markOutputLost(9999)).toBeNull();
		const updated = store.getJob(job.id);
		expect(updated?.status).toBe("completed");
		expect(updated?.error).toBeNull();
	});

	test("deletes an output and reports whether a row was removed", () => {
		const output = createOutput(null);
		expect(store.deleteOutput(output.id)).toBe(true);
		expect(store.getOutput(output.id)).toBeNull();
		expect(store.deleteOutput(output.id)).toBe(false);
	});

	test("filters outputs by owner, model, job and state", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		createOutput(job.id);
		createOutput(null, { model: "tela", filename: "img.png", state: "copying" });
		createOutput(null, { ownerUserId: BOB_ID, model: "tela" });

		expect(store.listOutputs()).toHaveLength(3);
		expect(store.listOutputs({ model: "tela" })).toHaveLength(3);
		expect(store.listOutputs({ jobId: job.id })).toHaveLength(1);
		expect(store.listOutputs({ state: "copying" })).toHaveLength(1);
		expect(store.listOutputs({ ownerUserId: BOB_ID })).toHaveLength(1);
	});
});

describe("activity", () => {
	test("appends and reads recent activity", () => {
		store.appendActivity(userId, "submit", "job-1");
		store.appendActivity(userId, "job-start", null);
		store.appendActivity(null, "instance-op", "launch");
		const recent = store.recentActivity();
		expect(recent).toHaveLength(3);
		expect(recent[0]?.kind).toBe("instance-op");
		expect(recent[0]?.userId).toBeNull();
		expect(store.recentActivity(1)).toHaveLength(1);
	});

	test("computes the last activity per user", () => {
		store.appendActivity(userId, "submit", null);
		store.appendActivity(userId, "ui", null);
		store.appendActivity(BOB_ID, "login", null);
		store.appendActivity(null, "instance-op", null);

		const last = store.lastActivityPerUser();
		expect(last.size).toBe(2);
		expect(typeof last.get(userId)).toBe("string");
		expect(typeof last.get(BOB_ID)).toBe("string");
	});
});

describe("kv", () => {
	test("stores and overwrites values", () => {
		expect(store.getKv("cursor")).toBeNull();
		store.setKv("cursor", "1");
		store.setKv("cursor", "2");
		expect(store.getKv("cursor")).toBe("2");
	});
});

describe("resumability", () => {
	test("queue order and statuses are preserved on one connection", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "tela", kind: "i", params: {} });
		const c = store.enqueue({ ownerUserId: userId, model: "tela", kind: "w", params: {} });
		expect(store.claimNext()?.id).toBe(a.id);
		expect(store.cancel(c.id)).toBe(true);

		expect(store.listJobs().map((job) => job.id)).toEqual([a.id, b.id, c.id]);
		expect(store.getJob(a.id)?.status).toBe("running");
		expect(store.getJob(b.id)?.status).toBe("queued");
		expect(store.getJob(c.id)?.status).toBe("cancelled");
		expect(store.depth()).toBe(1);

		expect(store.markRunningJobsInterrupted()).toBe(1);
		expect(store.getJob(a.id)?.status).toBe("interrupted");
		expect(store.getJob(a.id)?.finishedAt).not.toBeNull();
	});
});

describe("newId", () => {
	test("produces monotonic, sortable, unique ids", () => {
		const ids: string[] = [];
		for (let i = 0; i < 100; i += 1) ids.push(newId());
		expect(new Set(ids).size).toBe(100);
		expect(ids[0]).toHaveLength(26);
		expect(ids).toEqual([...ids].sort());
	});
});

describe("id generator", () => {
	test("stays monotonic and unique with an injected clock, including a backwards clock", () => {
		let time = 1000;
		const generator = createIdGenerator({ now: () => time, randomBits: () => 1n });

		const first = generator.next();
		expect(first).toHaveLength(26);

		const sameMillisecond: string[] = [first];
		let last = first;
		for (let i = 0; i < 50; i += 1) {
			const next = generator.next();
			sameMillisecond.push(next);
			last = next;
		}
		expect(new Set(sameMillisecond).size).toBe(51);
		expect(sameMillisecond).toEqual([...sameMillisecond].sort());

		time = 500;
		const backwards = generator.next();
		expect(backwards > last).toBe(true);
		expect(backwards).toHaveLength(26);

		time = 2000;
		expect(generator.next() > backwards).toBe(true);
	});
});

describe("row decoding", () => {
	test("decodes valid rows into fully typed domain records", () => {
		store.upsertInstance(makeInstance({ status: "ready", degraded: true }));
		const instance = store.getInstance("uuid-1");
		expect(instance?.status).toBe("ready");
		expect(instance?.degraded).toBe(true);

		const job = store.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "image",
			params: { prompt: "x" },
		});
		const readJob = store.getJob(job.id);
		expect(readJob?.model).toBe("tela");
		expect(readJob?.status).toBe("queued");
		expect(readJob?.params).toEqual({ prompt: "x", priority: 0 });

		const output = store.upsertOutput({
			jobId: job.id,
			ownerUserId: userId,
			model: "tela",
			filename: "o.png",
			mime: "image/png",
			sizeBytes: 3,
			state: "copying",
			localPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		expect(store.getOutput(output.id)?.state).toBe("copying");

		store.appendActivity(userId, "job-end", null);
		expect(store.recentActivity()[0]?.kind).toBe("job-end");
	});
});
