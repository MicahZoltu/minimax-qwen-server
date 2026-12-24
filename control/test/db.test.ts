import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { hashToken } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import { createIdGenerator, newId } from "../src/ids.ts";
import { migrate } from "../src/migrations.ts";
import type { OutputInput } from "../src/db.ts";
import type { InstanceRecord } from "../src/types.ts";

let store: Store;
let userId: number;

// bun:sqlite has no shared in-memory mode, so a second connection cannot observe the same database; tests that need raw SQL operate on the Store's own connection instead.
function databaseHandle(store: Store): Database {
	const handle: unknown = Reflect.get(store, "db");
	if (!(handle instanceof Database)) {
		throw new Error("Store does not expose a bun:sqlite Database handle");
	}
	return handle;
}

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

beforeEach(() => {
	store = Store.open(":memory:");
	const user = store.createUser({ username: "alice", passwordHash: "hash", isAdmin: true });
	userId = user.id;
});

afterEach(() => {
	store.close();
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
		const job = store.enqueue({ ownerUserId: userId, model: "tela", kind: "v", params: {} });
		const output = store.upsertOutput({
			jobId: job.id,
			ownerUserId: userId,
			model: "tela",
			filename: "out.mp4",
			mime: "video/mp4",
			sizeBytes: 10,
			state: "available",
			localPath: "/outputs/out.mp4",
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

	test("stores, resolves, rotates and clears a tela secret hash without plaintext", () => {
		const secret = "plain-tela-secret";
		const secretHash = hashToken(secret);
		const updated = store.setTelaSecret(userId, secretHash);
		expect(updated?.telaSecretHash).toBe(secretHash);
		expect(updated?.telaSecretCreatedAt).not.toBeNull();
		expect(store.findUserByTelaSecretHash(secretHash)?.id).toBe(userId);
		expect(store.findUserByTelaSecretHash(hashToken("other"))).toBeNull();

		const raw = databaseHandle(store);
		expect(raw.query("SELECT tela_secret_hash FROM users WHERE id = ?").get(userId)).toEqual({
			tela_secret_hash: secretHash,
		});
		expect(JSON.stringify(raw.query("SELECT * FROM users").all())).not.toContain(secret);

		const nextHash = hashToken("second-secret");
		expect(store.setTelaSecret(userId, nextHash)?.telaSecretHash).toBe(nextHash);
		expect(store.findUserByTelaSecretHash(secretHash)).toBeNull();
		expect(store.findUserByTelaSecretHash(nextHash)?.id).toBe(userId);

		expect(store.clearTelaSecret(userId)).toBe(true);
		expect(store.findUserByTelaSecretHash(nextHash)).toBeNull();
		expect(store.getUser(userId)?.telaSecretHash).toBeNull();
		expect(store.getUser(userId)?.telaSecretCreatedAt).toBeNull();
		expect(store.clearTelaSecret(999)).toBe(false);
	});

	test("clears the tela secret a disable or a deletion revokes, so a later re-enable restores no link", () => {
		const secretHash = hashToken("secret-a");
		expect(store.setTelaSecret(userId, secretHash)?.telaSecretHash).toBe(secretHash);
		store.updateUser(userId, { disabled: true });
		expect(store.getUser(userId)?.telaSecretHash).toBeNull();
		expect(store.getUser(userId)?.telaSecretCreatedAt).toBeNull();
		store.updateUser(userId, { disabled: false });
		expect(store.findUserByTelaSecretHash(secretHash)).toBeNull();

		const nextHash = hashToken("secret-b");
		expect(store.setTelaSecret(userId, nextHash)?.telaSecretHash).toBe(nextHash);
		expect(store.deleteUser(userId)).toBe(true);
		expect(store.getUser(userId)?.telaSecretHash).toBeNull();
		store.updateUser(userId, { disabled: false });
		expect(store.findUserByTelaSecretHash(nextHash)).toBeNull();
	});

	test("rejects a tela secret for a disabled user", () => {
		const secretHash = hashToken("secret-a");
		store.setTelaSecret(userId, secretHash);
		store.updateUser(userId, { disabled: true });
		expect(store.findUserByTelaSecretHash(secretHash)).toBeNull();
		expect(store.setTelaSecret(userId, hashToken("secret-b"))).toBeNull();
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
		const bob = store.createUser({ username: "bob", passwordHash: "x" });
		const c = store.enqueue({ ownerUserId: bob.id, model: "tela", kind: "video", params: {} });

		expect(store.listJobs().map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs({ model: "tela" }).map((j) => j.id)).toEqual([a.id, b.id, c.id]);
		expect(store.listJobs({ ownerUserId: bob.id }).map((j) => j.id)).toEqual([c.id]);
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
		expect(() => store.reorder(job.id, 0)).toThrow(/only queued jobs/);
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
		const bob = store.createUser({ username: "bob", passwordHash: "x" });
		createOutput(null, { ownerUserId: bob.id, model: "tela" });

		expect(store.listOutputs()).toHaveLength(3);
		expect(store.listOutputs({ model: "tela" })).toHaveLength(3);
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

describe("kv", () => {
	test("stores and overwrites values", () => {
		expect(store.getKv("cursor")).toBeNull();
		store.setKv("cursor", "1");
		store.setKv("cursor", "2");
		expect(store.getKv("cursor")).toBe("2");
	});
});

describe("migrations", () => {
	test("records every migration", () => {
		const raw = databaseHandle(store);
		expect(raw.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
			{ version: 4 },
			{ version: 5 },
			{ version: 6 },
			{ version: 7 },
			{ version: 8 },
			{ version: 9 },
			{ version: 10 },
		]);
	});

	test("drops retired artifacts, legacy, and volumes tables", () => {
		const raw = new Database(":memory:");
		raw.exec(
			"CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
		);
		raw.exec(
			"INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z'), (2, '2026-01-01T00:00:00.000Z'), (3, '2026-01-01T00:00:00.000Z'), (6, '2026-01-01T00:00:00.000Z'), (7, '2026-01-01T00:00:00.000Z'), (8, '2026-01-01T00:00:00.000Z');",
		);
		raw.exec(
			`CREATE TABLE artifacts (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK (kind IN ('models', 'image', 'cases')),
				strategy TEXT NOT NULL CHECK (strategy IN ('massed-persistent', 'control-server', 'registry', 'hf-download')),
				location TEXT NOT NULL,
				size_bytes INTEGER,
				checksum TEXT,
				updated_at TEXT NOT NULL
			);`,
		);
		raw.exec(
			`INSERT INTO artifacts (id, kind, strategy, location, size_bytes, checksum, updated_at) VALUES
				('m1', 'models', 'hf-download', 'hf://tela', 10, NULL, '2026-01-01T00:00:00.000Z'),
				('i1', 'image', 'control-server', 'control://image.tar', 20, 'abc', '2026-01-02T00:00:00.000Z'),
				('c1', 'cases', 'massed-persistent', 'volume://cases', 30, NULL, '2026-01-03T00:00:00.000Z');`,
		);
		raw.exec(
			"CREATE TABLE outputs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, filename TEXT NOT NULL);",
		);
		raw.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, output_id INTEGER);");
		raw.exec("CREATE TABLE instances (uuid TEXT PRIMARY KEY, volume_ids TEXT NOT NULL DEFAULT '[]');");

		migrate(raw);

		expect(raw.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
			{ version: 4 },
			{ version: 5 },
			{ version: 6 },
			{ version: 7 },
			{ version: 8 },
			{ version: 9 },
			{ version: 10 },
		]);
		expect(raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('artifacts', 'artifacts_legacy', 'volumes') ORDER BY name").all()).toEqual([]);
		const instanceColumns = raw.query("PRAGMA table_info(instances)").all().map((row) => {
			if (typeof row !== "object" || row === null || !("name" in row)) return null;
			return row.name;
		});
		expect(instanceColumns).not.toContain("volume_ids");
		migrate(raw);
		expect(raw.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
			{ version: 4 },
			{ version: 5 },
			{ version: 6 },
			{ version: 7 },
			{ version: 8 },
			{ version: 9 },
			{ version: 10 },
		]);
		raw.close();
	});

	test("resolves legacy output duplicates without deleting rows and repoints jobs.output_id", () => {
		const raw = new Database(":memory:");
		raw.exec(
			"CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
		);
		raw.exec(
			"INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z'), (2, '2026-01-01T00:00:00.000Z'), (3, '2026-01-01T00:00:00.000Z'), (4, '2026-01-01T00:00:00.000Z'), (6, '2026-01-01T00:00:00.000Z'), (7, '2026-01-01T00:00:00.000Z'), (8, '2026-01-01T00:00:00.000Z');",
		);
		raw.exec(
			"CREATE TABLE outputs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, filename TEXT NOT NULL);",
		);
		raw.exec(
			`INSERT INTO outputs (job_id, filename) VALUES
				('job-1', 'out.mp4'), ('job-1', 'out.mp4'), ('job-1', 'other.mp4'), (NULL, 'out.mp4'), (NULL, 'out.mp4');`,
		);
		raw.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, output_id INTEGER);");
		raw.exec("CREATE TABLE instances (uuid TEXT PRIMARY KEY, volume_ids TEXT NOT NULL DEFAULT '[]');");
		raw.exec("INSERT INTO jobs (id, output_id) VALUES ('job-1', 1), ('job-2', 4);");

		migrate(raw);

		expect(raw.query("SELECT COUNT(*) AS count FROM outputs").get()).toEqual({ count: 5 });
		expect(
			raw.query("SELECT COUNT(*) AS count FROM outputs WHERE job_id = 'job-1' AND filename = 'out.mp4'").get(),
		).toEqual({ count: 1 });
		expect(
			raw.query("SELECT id FROM outputs WHERE job_id = 'job-1' AND filename = 'out.mp4'").get(),
		).toEqual({ id: 2 });
		expect(raw.query("SELECT output_id FROM jobs WHERE id = 'job-1'").get()).toEqual({
			output_id: 2,
		});
		expect(raw.query("SELECT output_id FROM jobs WHERE id = 'job-2'").get()).toEqual({
			output_id: null,
		});
		expect(() =>
			raw
				.query("INSERT INTO outputs (job_id, filename) VALUES ('job-1', 'out.mp4')")
				.run(),
		).toThrow();
		raw.close();
	});
	test("maps legacy model rows to tela and preserves the original model", () => {
		const legacyModel = "comfy";
		const raw = new Database(":memory:");
		raw.exec(
			"CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
		);
		raw.exec(
			"INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z'), (2, '2026-01-01T00:00:00.000Z'), (3, '2026-01-01T00:00:00.000Z'), (4, '2026-01-01T00:00:00.000Z'), (5, '2026-01-01T00:00:00.000Z');",
		);
		raw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);");
		raw.exec("INSERT INTO users (id, username) VALUES (1, 'alice');");
		raw.exec("CREATE TABLE instances (uuid TEXT PRIMARY KEY, volume_ids TEXT NOT NULL DEFAULT '[]');");
		raw.exec(
			`CREATE TABLE jobs (
				id TEXT PRIMARY KEY,
				owner_user_id INTEGER NOT NULL REFERENCES users(id),
				model TEXT NOT NULL CHECK (model IN ('h3', 'qwen', '${legacyModel}')),
				kind TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
				position INTEGER NOT NULL,
				params TEXT NOT NULL DEFAULT '{}',
				remote_id TEXT,
				output_id INTEGER,
				error TEXT,
				attempt INTEGER NOT NULL DEFAULT 0,
				submitted_at TEXT NOT NULL,
				admitted_at TEXT,
				started_at TEXT,
				finished_at TEXT
			);`,
		);
		raw.exec(
			`CREATE TABLE outputs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				job_id TEXT REFERENCES jobs(id),
				owner_user_id INTEGER NOT NULL REFERENCES users(id),
				model TEXT NOT NULL CHECK (model IN ('h3', 'qwen', '${legacyModel}')),
				filename TEXT NOT NULL,
				mime TEXT NOT NULL,
				size_bytes INTEGER,
				state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
				local_path TEXT,
				persistent_path TEXT,
				created_at TEXT NOT NULL
			);`,
		);
		raw.exec(
			`INSERT INTO jobs (id, owner_user_id, model, kind, status, position, params, remote_id, output_id, error, attempt, submitted_at, admitted_at, started_at, finished_at) VALUES
				('job-h3', 1, 'h3', 'video', 'completed', 0, '{"graph":{"1":{}}}', 'vid-1', 1, NULL, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:03.000Z'),
				('job-qwen', 1, 'qwen', 'image', 'completed', 1, '{"graph":{"2":{}}}', NULL, 2, NULL, 1, '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:02.000Z', '2026-01-01T00:01:03.000Z'),
				('job-legacy', 1, '${legacyModel}', 'workflow', 'queued', 2, '{"graph":{"3":{}}}', NULL, NULL, NULL, 0, '2026-01-01T00:02:00.000Z', NULL, NULL, NULL);`,
		);
		raw.exec(
			`INSERT INTO outputs (id, job_id, owner_user_id, model, filename, mime, size_bytes, state, local_path, persistent_path, created_at) VALUES
				(1, 'job-h3', 1, 'h3', 'out.mp4', 'video/mp4', 10, 'available', '/outputs/out.mp4', NULL, '2026-01-01T00:00:03.000Z'),
				(2, 'job-qwen', 1, 'qwen', 'out.png', 'image/png', 20, 'available', '/outputs/out.png', NULL, '2026-01-01T00:01:03.000Z'),
				(3, 'job-legacy', 1, '${legacyModel}', 'out.json', 'application/json', 30, 'available', '/outputs/out.json', NULL, '2026-01-01T00:02:03.000Z');`,
		);

		migrate(raw);

		expect(raw.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
			{ version: 4 },
			{ version: 5 },
			{ version: 6 },
			{ version: 7 },
			{ version: 8 },
			{ version: 9 },
			{ version: 10 },
		]);
		expect(
			raw.query("SELECT id, model, legacy_model, kind, status, remote_id FROM jobs ORDER BY id").all(),
		).toEqual([
			{
				id: "job-h3",
				model: "tela",
				legacy_model: "h3",
				kind: "video",
				status: "completed",
				remote_id: "vid-1",
			},
			{
				id: "job-legacy",
				model: "tela",
				legacy_model: legacyModel,
				kind: "workflow",
				status: "queued",
				remote_id: null,
			},
			{
				id: "job-qwen",
				model: "tela",
				legacy_model: "qwen",
				kind: "image",
				status: "completed",
				remote_id: null,
			},
		]);
		expect(
			raw.query("SELECT id, model, legacy_model, filename, size_bytes FROM outputs ORDER BY id").all(),
		).toEqual([
			{
				id: 1,
				model: "tela",
				legacy_model: "h3",
				filename: "out.mp4",
				size_bytes: 10,
			},
			{
				id: 2,
				model: "tela",
				legacy_model: "qwen",
				filename: "out.png",
				size_bytes: 20,
			},
			{
				id: 3,
				model: "tela",
				legacy_model: legacyModel,
				filename: "out.json",
				size_bytes: 30,
			},
		]);
		expect(
			raw.query("PRAGMA table_info(outputs)").all().map((row) => {
				if (typeof row !== "object" || row === null || !("name" in row)) return null;
				return row.name;
			}),
		).not.toContain("persistent_path");

		expect(() =>
			raw
				.query(
					"INSERT INTO jobs (id, owner_user_id, model, kind, status, position, params, submitted_at) VALUES ('job-new', 1, 'h3', 'x', 'queued', 3, '{}', '2026-01-01T00:03:00.000Z')",
				)
				.run(),
		).toThrow();
		expect(() =>
			raw
				.query(
					`INSERT INTO outputs (job_id, owner_user_id, model, filename, mime, state, created_at) VALUES ('job-legacy', 1, '${legacyModel}', 'new.png', 'image/png', 'available', '2026-01-01T00:03:00.000Z')`,
				)
				.run(),
		).toThrow();

		migrate(raw);
		expect(raw.query("SELECT COUNT(*) AS count FROM jobs").get()).toEqual({ count: 3 });
		expect(raw.query("SELECT COUNT(*) AS count FROM outputs").get()).toEqual({ count: 3 });
		expect(raw.query("SELECT model, legacy_model FROM jobs WHERE id = 'job-h3'").get()).toEqual({
			model: "tela",
			legacy_model: "h3",
		});
		raw.close();
	});
});

describe("resumability", () => {
	test("queue order and statuses are preserved on one connection", () => {
		const owner = store.createUser({ username: "resume", passwordHash: "h" });
		const a = store.enqueue({ ownerUserId: owner.id, model: "tela", kind: "v", params: {} });
		const b = store.enqueue({ ownerUserId: owner.id, model: "tela", kind: "i", params: {} });
		const c = store.enqueue({ ownerUserId: owner.id, model: "tela", kind: "w", params: {} });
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
