import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import type { Job, Run } from "../src/types.ts";

let dir: string;
let store: Store;

function makeJob(id: string, status: Job["status"] = "queued"): Job {
	return {
		id,
		kind: "setup-host",
		status,
		params: { arms: ["bf16"] },
		error: null,
		startedAt: null,
		finishedAt: null,
		createdAt: new Date().toISOString(),
	};
}

function makeRun(overrides: Partial<Omit<Run, "id">> = {}): Omit<Run, "id"> {
	return {
		armId: "bf16",
		caseId: "blob_01",
		partition: "fl2va",
		runIndex: 0,
		seed: 1101,
		status: "queued",
		durationMs: null,
		vramPeakMb: null,
		loadMs: null,
		outputPath: null,
		error: null,
		startedAt: null,
		finishedAt: null,
		...overrides,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "h3bench-db-"));
	store = Store.open(join(dir, "test.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("jobs", () => {
	test("creates, reads, updates and lists jobs", () => {
		store.createJob(makeJob("job-1"));
		expect(store.getJob("job-1")?.params).toEqual({ arms: ["bf16"] });

		store.updateJob("job-1", { status: "running", startedAt: "2026-01-01T00:00:00.000Z" });
		const job = store.getJob("job-1");
		expect(job?.status).toBe("running");
		expect(job?.startedAt).toBe("2026-01-01T00:00:00.000Z");

		store.createJob(makeJob("job-2"));
		expect(store.listJobs().map((j) => j.id).sort()).toEqual(["job-1", "job-2"]);
		expect(store.getJob("missing")).toBeNull();
	});

	test("marks running and queued jobs interrupted", () => {
		store.createJob(makeJob("running", "running"));
		store.createJob(makeJob("queued", "queued"));
		store.createJob(makeJob("done", "completed"));
		const count = store.markRunningInterrupted();
		expect(count).toBe(2);
		expect(store.getJob("running")?.status).toBe("interrupted");
		expect(store.getJob("queued")?.status).toBe("interrupted");
		expect(store.getJob("done")?.status).toBe("completed");
		expect(store.getJob("running")?.finishedAt).not.toBeNull();
	});
});

describe("job logs", () => {
	test("pages lines by id with a next offset", () => {
		store.createJob(makeJob("job-1"));
		store.appendJobLog("job-1", "stdout", "one");
		store.appendJobLog("job-1", "stderr", "two");
		store.appendJobLog("job-1", "stdout", "three");

		const first = store.getJobLogs("job-1", 0, 2);
		expect(first.lines.map((l) => l.line)).toEqual(["one", "two"]);
		expect(first.nextOffset).toBeGreaterThan(0);

		const second = store.getJobLogs("job-1", first.nextOffset);
		expect(second.lines.map((l) => l.line)).toEqual(["three"]);
		expect(second.lines[0]?.stream).toBe("stdout");

		const empty = store.getJobLogs("job-1", second.nextOffset);
		expect(empty.lines).toEqual([]);
		expect(empty.nextOffset).toBe(second.nextOffset);
	});
});

describe("runs", () => {
	test("creates, finds, updates and filters runs", () => {
		const id = store.createRun(makeRun());
		expect(id).toBeGreaterThan(0);
		expect(store.findRun("bf16", "blob_01", 0)?.id).toBe(id);

		store.updateRun(id, { status: "completed", durationMs: 1234, vramPeakMb: 80000 });
		const run = store.getRun(id);
		expect(run?.status).toBe("completed");
		expect(run?.durationMs).toBe(1234);
		expect(run?.vramPeakMb).toBe(80000);

		store.createRun(makeRun({ armId: "fp8", caseId: "raven_03", partition: "ref2va", runIndex: 1 }));
		expect(store.listRuns({ armId: "fp8" })).toHaveLength(1);
		expect(store.listRuns({ partition: "fl2va" })).toHaveLength(1);
		expect(store.listRuns({})).toHaveLength(2);
	});

	test("marks running runs interrupted", () => {
		const id = store.createRun(makeRun({ status: "running" }));
		store.createRun(makeRun({ status: "completed", runIndex: 1 }));
		expect(store.markRunningRunsInterrupted()).toBe(1);
		expect(store.getRun(id)?.status).toBe("interrupted");
	});
});

describe("kv and sessions", () => {
	test("stores and overwrites kv values", () => {
		expect(store.getKv("cursor")).toBeNull();
		store.setKv("cursor", "1");
		store.setKv("cursor", "2");
		expect(store.getKv("cursor")).toBe("2");
	});

	test("creates, reads, expires and deletes sessions", () => {
		store.createSession("hash-a", "2030-01-01T00:00:00.000Z");
		store.createSession("hash-old", "2000-01-01T00:00:00.000Z");
		expect(store.getSession("hash-a")?.expiresAt).toBe("2030-01-01T00:00:00.000Z");

		store.deleteExpiredSessions("2026-01-01T00:00:00.000Z");
		expect(store.getSession("hash-old")).toBeNull();
		expect(store.getSession("hash-a")).not.toBeNull();

		store.deleteSession("hash-a");
		expect(store.getSession("hash-a")).toBeNull();
	});
});

describe("login attempts", () => {
	test("records failures and locks out at the maximum", () => {
		expect(store.getLoginAttempts("1.2.3.4")).toEqual({ count: 0, lockedUntil: null });
		store.recordLoginFailure("1.2.3.4", 3, 15);
		store.recordLoginFailure("1.2.3.4", 3, 15);
		expect(store.getLoginAttempts("1.2.3.4").count).toBe(2);
		store.recordLoginFailure("1.2.3.4", 3, 15);
		const locked = store.getLoginAttempts("1.2.3.4");
		expect(locked.count).toBe(3);
		expect(locked.lockedUntil).not.toBeNull();

		store.clearLoginFailures("1.2.3.4");
		expect(store.getLoginAttempts("1.2.3.4")).toEqual({ count: 0, lockedUntil: null });
	});
});
