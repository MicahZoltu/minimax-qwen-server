import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, createIdGenerator, newId } from "../src/db.ts";
import type { OutputInput } from "../src/db.ts";
import type { InstanceRecord, Volume } from "../src/types.ts";

let dir: string;
let store: Store;
let userId: number;

function makeInstance(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
	const now = new Date().toISOString();
	return {
		uuid: "uuid-1",
		name: "h3-control-1",
		productName: "h200-nvl-1x",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
		status: "launching",
		osBooted: false,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
		volumeIds: ["vol-1"],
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

function makeVolume(overrides: Partial<Volume> = {}): Volume {
	return {
		id: "vol-1",
		name: "h3-artifacts",
		status: "active",
		createdAt: "2026-01-01T00:00:00.000Z",
		mountPath: "/persistent/h3-artifacts",
		canManage: true,
		attachedTo: ["uuid-1"],
		hiddenAttachedCount: 0,
		...overrides,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-db-"));
	store = Store.open(join(dir, "test.sqlite"));
	const user = store.createUser({ username: "alice", passwordHash: "hash", isAdmin: true });
	userId = user.id;
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("users", () => {
	test("creates, reads, lists and looks up users", () => {
		const bob = store.createUser({ username: "bob", passwordHash: "h2" });
		expect(bob.isAdmin).toBe(false);
		expect(bob.disabled).toBe(false);
		expect(store.getUser(bob.id)?.username).toBe("bob");
		expect(store.getUserByUsername("alice")?.isAdmin).toBe(true);
		expect(store.getUserByUsername("nobody")).toBeNull();
		expect(store.listUsers().map((u) => u.username)).toEqual(["alice", "bob"]);
	});

	test("updates password, admin and disabled flags", () => {
		const updated = store.updateUser(userId, {
			passwordHash: "new",
			isAdmin: false,
			disabled: true,
		});
		expect(updated?.passwordHash).toBe("new");
		expect(updated?.isAdmin).toBe(false);
		expect(updated?.disabled).toBe(true);
		expect(store.updateUser(999, { isAdmin: true })).toBeNull();
	});

	test("soft-deletes a user and revokes its sessions", () => {
		store.createSession("token-a", userId, "2030-01-01T00:00:00.000Z");
		expect(store.getSession("token-a")).not.toBeNull();
		expect(store.deleteUser(userId)).toBe(true);
		const user = store.getUser(userId);
		expect(user).not.toBeNull();
		expect(user?.disabled).toBe(true);
		expect(store.getSession("token-a")).toBeNull();
		expect(store.deleteUser(999)).toBe(false);
	});

	test("retains jobs, outputs and activity when a user is deleted", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const output = store.createOutput({
			jobId: job.id,
			ownerUserId: userId,
			model: "h3",
			filename: "out.mp4",
			mime: "video/mp4",
			sizeBytes: 10,
			state: "available",
			localPath: "/outputs/out.mp4",
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		store.appendActivity(userId, "submit", job.id);

		expect(store.deleteUser(userId)).toBe(true);

		expect(store.getJob(job.id)?.ownerUserId).toBe(userId);
		expect(store.getOutput(output.id)?.ownerUserId).toBe(userId);
		expect(store.listOutputs({ ownerUserId: userId })).toHaveLength(1);
		expect(store.recentActivity().some((entry) => entry.userId === userId)).toBe(true);
	});

	test("rejects a duplicate username", () => {
		expect(() => store.createUser({ username: "alice", passwordHash: "x" })).toThrow();
	});
});

describe("sessions", () => {
	test("creates, reads, expires and deletes sessions", () => {
		const session = store.createSession("hash-a", userId, "2030-01-01T00:00:00.000Z");
		expect(session.userId).toBe(userId);
		expect(session.expiresAt).toBe("2030-01-01T00:00:00.000Z");
		expect(store.getSession("hash-a")?.userId).toBe(userId);

		store.createSession("hash-old", userId, "2000-01-01T00:00:00.000Z");
		expect(store.deleteExpiredSessions("2026-01-01T00:00:00.000Z")).toBe(1);
		expect(store.getSession("hash-old")).toBeNull();
		expect(store.getSession("hash-a")).not.toBeNull();

		store.deleteSession("hash-a");
		expect(store.getSession("hash-a")).toBeNull();
	});
});

describe("login attempts", () => {
	test("records failures and locks out at the maximum", () => {
		expect(store.getLoginAttempts("1.2.3.4")).toEqual({
			clientKey: "1.2.3.4",
			count: 0,
			lockedUntil: null,
		});
		store.recordLoginFailure("1.2.3.4", 3, 15);
		store.recordLoginFailure("1.2.3.4", 3, 15);
		expect(store.getLoginAttempts("1.2.3.4").count).toBe(2);
		store.recordLoginFailure("1.2.3.4", 3, 15);
		const locked = store.getLoginAttempts("1.2.3.4");
		expect(locked.count).toBe(3);
		expect(locked.lockedUntil).not.toBeNull();

		store.clearLoginFailures("1.2.3.4");
		expect(store.getLoginAttempts("1.2.3.4").count).toBe(0);
	});

	test("does not grow or extend the lockout while locked", () => {
		store.recordLoginFailure("locked-key", 2, 60);
		store.recordLoginFailure("locked-key", 2, 60);
		const locked = store.getLoginAttempts("locked-key");
		expect(locked.count).toBe(2);
		expect(locked.lockedUntil).not.toBeNull();

		store.recordLoginFailure("locked-key", 2, 60);
		store.recordLoginFailure("locked-key", 2, 60);
		const after = store.getLoginAttempts("locked-key");
		expect(after.count).toBe(2);
		expect(after.lockedUntil).toBe(locked.lockedUntil);
	});

	test("resets the counter when a lockout has expired", () => {
		store.recordLoginFailure("expired-key", 1, 0);
		expect(store.getLoginAttempts("expired-key").lockedUntil).not.toBeNull();

		store.recordLoginFailure("expired-key", 3, 60);
		const after = store.getLoginAttempts("expired-key");
		expect(after.count).toBe(1);
		expect(after.lockedUntil).toBeNull();
	});
});

describe("instances", () => {
	test("upserts, reads, lists and finds the latest", () => {
		store.upsertInstance(makeInstance());
		expect(store.getInstance("uuid-1")?.name).toBe("h3-control-1");
		expect(store.getInstance("missing")).toBeNull();

		store.upsertInstance(makeInstance({ uuid: "uuid-2", name: "h3-control-2" }));
		expect(store.listInstances()).toHaveLength(2);

		store.upsertInstance(makeInstance({ status: "ready", readyAt: "2026-01-02T00:00:00.000Z" }));
		const updated = store.getInstance("uuid-1");
		expect(updated?.status).toBe("ready");
		expect(updated?.readyAt).toBe("2026-01-02T00:00:00.000Z");
		expect(store.listInstances()).toHaveLength(2);

		expect(store.latestInstance()?.uuid).toBe("uuid-1");
	});

	test("round-trips volume ids and booleans", () => {
		store.upsertInstance(
			makeInstance({ volumeIds: ["a", "b"], degraded: true, osBooted: true, active: false }),
		);
		const record = store.getInstance("uuid-1");
		expect(record?.volumeIds).toEqual(["a", "b"]);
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
			model: "h3",
			kind: "video",
			params: { prompt: "a" },
		});
		const second = store.enqueue({
			ownerUserId: userId,
			model: "qwen",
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
		const a = store.enqueue({ ownerUserId: userId, model: "h3", kind: "video", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "qwen", kind: "image", params: {} });
		const bob = store.createUser({ username: "bob", passwordHash: "x" });
		const c = store.enqueue({ ownerUserId: bob.id, model: "h3", kind: "video", params: {} });

		expect(store.listJobs().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs({ model: "h3" }).map((j) => j.id)).toEqual([a.id, c.id]);
		expect(store.listJobs({ ownerUserId: bob.id }).map((j) => j.id)).toEqual([c.id]);
		expect(store.listJobs({ status: "queued" })).toHaveLength(3);
		expect(store.listJobs({ status: "running" })).toHaveLength(0);
	});

	test("updates job fields", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "h3", kind: "video", params: {} });
		store.updateJob(job.id, {
			status: "running",
			remoteId: "remote-1",
			attempt: 1,
			startedAt: "2026-01-01T00:00:00.000Z",
			params: { prompt: "changed" },
		});
		const updated = store.getJob(job.id);
		expect(updated?.status).toBe("running");
		expect(updated?.remoteId).toBe("remote-1");
		expect(updated?.attempt).toBe(1);
		expect(updated?.params).toEqual({ prompt: "changed" });
	});

	test("reorders queued jobs and keeps positions dense", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const c = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });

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
		const job = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		store.claimNext();
		expect(() => store.reorder(job.id, 0)).toThrow(/only queued jobs/);
	});

	test("claimNext claims the lowest position and marks it running", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });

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
		store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		store.reorder(b.id, 0);
		expect(store.claimNext()?.id).toBe(b.id);
	});

	test("cancel only cancels queued jobs", () => {
		const a = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		expect(store.cancel(a.id)).toBe(true);
		expect(store.getJob(a.id)?.status).toBe("cancelled");
		store.claimNext();
		expect(store.getJob(b.id)?.status).toBe("running");
		expect(store.cancel(b.id)).toBe(false);
	});

	test("marks only running jobs interrupted", () => {
		const running = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const queued = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		store.updateJob(running.id, { status: "running" });
		store.updateJob(queued.id, { status: "completed" });

		expect(store.markRunningJobsInterrupted()).toBe(1);
		expect(store.getJob(running.id)?.status).toBe("interrupted");
		expect(store.getJob(running.id)?.finishedAt).not.toBeNull();
		expect(store.getJob(queued.id)?.status).toBe("completed");
	});
});

describe("outputs", () => {
	function createOutput(jobId: string | null, overrides: Partial<OutputInput> = {}) {
		return store.createOutput({
			jobId,
			ownerUserId: userId,
			model: "h3",
			filename: "out.mp4",
			mime: "video/mp4",
			sizeBytes: 1024,
			state: "available",
			localPath: "/outputs/out.mp4",
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
			...overrides,
		});
	}

	test("creates, gets and updates outputs", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		const output = createOutput(job.id);
		expect(output.id).toBeGreaterThan(0);
		expect(store.getOutput(output.id)?.filename).toBe("out.mp4");
		expect(store.getOutput(999)).toBeNull();

		const updated = store.updateOutput(output.id, { state: "lost", sizeBytes: 2048 });
		expect(updated?.state).toBe("lost");
		expect(updated?.sizeBytes).toBe(2048);
	});

	test("deletes an output and reports whether a row was removed", () => {
		const output = createOutput(null);
		expect(store.deleteOutput(output.id)).toBe(true);
		expect(store.getOutput(output.id)).toBeNull();
		expect(store.deleteOutput(output.id)).toBe(false);
	});

	test("filters outputs by owner, model, job and state", () => {
		const job = store.enqueue({ ownerUserId: userId, model: "h3", kind: "v", params: {} });
		createOutput(job.id);
		createOutput(null, { model: "qwen", filename: "img.png", state: "copying" });
		const bob = store.createUser({ username: "bob", passwordHash: "x" });
		createOutput(null, { ownerUserId: bob.id, model: "comfy" });

		expect(store.listOutputs()).toHaveLength(3);
		expect(store.listOutputs({ model: "qwen" })).toHaveLength(1);
		expect(store.listOutputs({ jobId: job.id })).toHaveLength(1);
		expect(store.listOutputs({ state: "copying" })).toHaveLength(1);
		expect(store.listOutputs({ ownerUserId: bob.id })).toHaveLength(1);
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
		const bob = store.createUser({ username: "bob", passwordHash: "x" });
		store.appendActivity(bob.id, "login", null);
		store.appendActivity(null, "instance-op", null);

		const last = store.lastActivityPerUser();
		expect(last.size).toBe(2);
		expect(typeof last.get(userId)).toBe("string");
		expect(typeof last.get(bob.id)).toBe("string");
	});
});

describe("volumes", () => {
	test("upserts, reads, lists and deletes volumes", () => {
		store.upsertVolume(makeVolume());
		expect(store.getVolume("vol-1")?.name).toBe("h3-artifacts");
		expect(store.getVolumeByName("h3-artifacts")?.id).toBe("vol-1");
		expect(store.getVolume("missing")).toBeNull();
		expect(store.listVolumes()).toHaveLength(1);

		store.upsertVolume(makeVolume({ status: "error", statusMessage: "boom" }));
		const updated = store.getVolume("vol-1");
		expect(updated?.status).toBe("error");
		expect(updated?.statusMessage).toBe("boom");

		expect(store.deleteVolume("vol-1")).toBe(true);
		expect(store.listVolumes()).toHaveLength(0);
		expect(store.deleteVolume("vol-1")).toBe(false);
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

describe("migrations", () => {
	test("records every migration and is idempotent on reopen", () => {
		const path = join(dir, "migrate.sqlite");
		Store.open(path).close();

		const raw = new Database(path);
		expect(raw.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
		]);
		raw.close();

		Store.open(path).close();
		const again = new Database(path);
		expect(again.query("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({
			count: 3,
		});
		again.close();
	});

	test("upgrades a pre-migration database without schema_migrations", () => {
		const path = join(dir, "legacy.sqlite");
		const raw = new Database(path);
		raw.exec(
			"CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
		);
		raw.close();

		const legacy = Store.open(path);
		const user = legacy.createUser({ username: "legacy", passwordHash: "h" });
		expect(user.username).toBe("legacy");
		legacy.close();
	});
});

describe("resumability", () => {
	test("queue order and statuses survive a close and reopen", () => {
		const path = join(dir, "resume.sqlite");
		const first = Store.open(path);
		const owner = first.createUser({ username: "resume", passwordHash: "h" });
		const a = first.enqueue({ ownerUserId: owner.id, model: "h3", kind: "v", params: {} });
		const b = first.enqueue({ ownerUserId: owner.id, model: "qwen", kind: "i", params: {} });
		const c = first.enqueue({ ownerUserId: owner.id, model: "comfy", kind: "w", params: {} });
		expect(first.claimNext()?.id).toBe(a.id);
		expect(first.cancel(c.id)).toBe(true);
		first.close();

		const second = Store.open(path);
		expect(second.listJobs().map((job) => job.id)).toEqual([a.id, b.id, c.id]);
		expect(second.getJob(a.id)?.status).toBe("running");
		expect(second.getJob(b.id)?.status).toBe("queued");
		expect(second.getJob(c.id)?.status).toBe("cancelled");
		expect(second.depth()).toBe(1);

		expect(second.markRunningJobsInterrupted()).toBe(1);
		expect(second.getJob(a.id)?.status).toBe("interrupted");
		expect(second.getJob(a.id)?.finishedAt).not.toBeNull();
		second.close();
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
		store.upsertInstance(makeInstance({ status: "ready", volumeIds: ["a"], degraded: true }));
		const instance = store.getInstance("uuid-1");
		expect(instance?.status).toBe("ready");
		expect(instance?.degraded).toBe(true);
		expect(instance?.volumeIds).toEqual(["a"]);

		const job = store.enqueue({
			ownerUserId: userId,
			model: "qwen",
			kind: "image",
			params: { prompt: "x" },
		});
		const readJob = store.getJob(job.id);
		expect(readJob?.model).toBe("qwen");
		expect(readJob?.status).toBe("queued");
		expect(readJob?.params).toEqual({ prompt: "x", priority: 0 });

		const output = store.createOutput({
			jobId: job.id,
			ownerUserId: userId,
			model: "comfy",
			filename: "o.png",
			mime: "image/png",
			sizeBytes: 3,
			state: "copying",
			localPath: null,
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		expect(store.getOutput(output.id)?.state).toBe("copying");

		store.appendActivity(userId, "job-end", null);
		expect(store.recentActivity()[0]?.kind).toBe("job-end");

		store.upsertVolume(makeVolume({ status: "creating" }));
		expect(store.getVolume("vol-1")?.status).toBe("creating");
	});

	test("fails fast with the column name and value when an enum is invalid", () => {
		const path = join(dir, "invalid-enum.sqlite");
		const seeded = Store.open(path);
		seeded.upsertVolume(makeVolume());
		seeded.close();

		const raw = new Database(path);
		raw.exec("PRAGMA ignore_check_constraints = ON;");
		raw.exec("UPDATE volumes SET state = 'bogus' WHERE id = 'vol-1'");
		raw.close();

		const reopened = Store.open(path);
		expect(() => reopened.getVolume("vol-1")).toThrow(
			/invalid value for column "state" in table "volumes": expected one of creating, active, deleting, error, got "bogus"/,
		);
		reopened.close();
	});

	test("fails fast when a boolean flag is outside 0 and 1", () => {
		const path = join(dir, "invalid-flag.sqlite");
		const seeded = Store.open(path);
		seeded.upsertVolume(makeVolume());
		seeded.close();

		const raw = new Database(path);
		raw.exec("UPDATE volumes SET can_manage = 5 WHERE id = 'vol-1'");
		raw.close();

		const reopened = Store.open(path);
		expect(() => reopened.getVolume("vol-1")).toThrow(
			/invalid value for column "can_manage" in table "volumes": expected 0 or 1, got 5/,
		);
		reopened.close();
	});

	test("enforces enum columns with CHECK constraints at the database layer", () => {
		const path = join(dir, "check.sqlite");
		const seeded = Store.open(path);
		seeded.upsertVolume(makeVolume());
		seeded.close();

		const raw = new Database(path);
		expect(() =>
			raw
				.query(
					"INSERT INTO volumes (id, name, state, mount_path, can_manage, attached_to, hidden_attached_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"vol-2",
					"bad",
					"bogus",
					"/m",
					0,
					"[]",
					0,
					"2026-01-01T00:00:00.000Z",
					"2026-01-01T00:00:00.000Z",
				),
		).toThrow();
		raw.close();
	});
});

