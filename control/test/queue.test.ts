import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import type { NewJob } from "../src/types.ts";

let dir: string;
let db: Store;
let store: DbQueueStore;
let alice: number;
let bob: number;

function submit(overrides: Partial<NewJob> = {}): string {
	return store.enqueue({
		ownerUserId: alice,
		model: "h3",
		kind: "t2va",
		params: { prompt: "x" },
		...overrides,
	}).id;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-queue-"));
	db = Store.open(join(dir, "test.sqlite"));
	alice = db.createUser({ username: "alice", passwordHash: "h" }).id;
	bob = db.createUser({ username: "bob", passwordHash: "h" }).id;
	store = new DbQueueStore(db);
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("queue ordering", () => {
	test("enqueue preserves submission order and next returns the head", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		const c = submit({ kind: "c" });
		expect(store.list().map((job) => job.id)).toEqual([a, b, c]);
		expect(store.next()?.id).toBe(a);
		expect(store.list().map((job) => job.position)).toEqual([0, 1, 2]);
	});

	test("reorder moves a job and rewrites neighbours densely", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		const c = submit({ kind: "c" });
		store.reorder(c, 0);
		expect(store.list().map((job) => job.id)).toEqual([c, a, b]);
		expect(store.list().map((job) => job.position)).toEqual([0, 1, 2]);
		store.reorder(c, 2);
		expect(store.list().map((job) => job.id)).toEqual([a, b, c]);
	});

	test("reorder clamps past the end and rejects non-queued jobs", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		store.reorder(a, 99);
		expect(store.list().map((job) => job.id)).toEqual([b, a]);
		db.updateJob(a, { status: "running" });
		expect(() => store.reorder(a, 0)).toThrow();
	});
});

describe("queue lifecycle", () => {
	test("cancel removes a queued job from next and depth", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		expect(store.cancel(a)).toBe(true);
		expect(store.depth()).toBe(1);
		expect(store.next()?.id).toBe(b);
		expect(store.get(a)?.status).toBe("cancelled");
	});

	test("cancel refuses a running job", () => {
		const a = submit({ kind: "a" });
		store.setStatus(a, "running");
		expect(store.cancel(a)).toBe(false);
		expect(store.get(a)?.status).toBe("running");
	});

	test("setStatus applies a patch", () => {
		const a = submit({ kind: "a" });
		store.setStatus(a, "running", { remoteId: "remote-1", startedAt: "2026-01-01T00:00:00.000Z" });
		const job = store.get(a);
		expect(job?.status).toBe("running");
		expect(job?.remoteId).toBe("remote-1");
		expect(job?.startedAt).toBe("2026-01-01T00:00:00.000Z");
	});

	test("claimNext atomically claims the head in position order", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		const claimed = store.claimNext();
		expect(claimed?.id).toBe(a);
		expect(store.get(a)?.status).toBe("running");
		expect(store.get(a)?.admittedAt).not.toBeNull();
		expect(store.next()?.id).toBe(b);
		expect(store.claimNext()?.id).toBe(b);
		expect(store.claimNext()).toBeNull();
	});

	test("resolves usernames and falls back for unknown ids", () => {
		expect(store.username(alice)).toBe("alice");
		expect(store.username(999)).toBe("user-999");
	});
});

describe("per-user tagging and filters", () => {
	test("tag is persisted in params and attribution is owner id", () => {
		const id = submit({ ownerUserId: bob, tag: "for review" });
		const job = store.get(id);
		expect(job?.ownerUserId).toBe(bob);
		expect(job?.params.tag).toBe("for review");
	});

	test("priority is a params annotation and does not affect order", () => {
		const a = submit({ kind: "a", priority: 5 });
		const b = submit({ kind: "b", priority: 99 });
		expect(store.get(a)?.params.priority).toBe(5);
		expect(store.next()?.id).toBe(a);
		expect(store.next()?.id).not.toBe(b);
	});

	test("list filters by owner, model, and status", () => {
		const a = submit({ ownerUserId: alice, model: "h3" });
		const b = submit({ ownerUserId: bob, model: "qwen" });
		expect(store.list({ ownerUserId: bob }).map((job) => job.id)).toEqual([b]);
		expect(store.list({ model: "h3" }).map((job) => job.id)).toEqual([a]);
		store.setStatus(a, "running");
		expect(store.list({ status: "queued" }).map((job) => job.id)).toEqual([b]);
		expect(store.list({ status: "running" }).map((job) => job.id)).toEqual([a]);
	});
});
