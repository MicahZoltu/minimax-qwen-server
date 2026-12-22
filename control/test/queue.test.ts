import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import type { Job, NewJob } from "../src/types.ts";

let db: Store;
let store: DbQueueStore;
let alice: number;
let bob: number;

function submit(overrides: Partial<NewJob> = {}): string {
	return store.enqueue({
		ownerUserId: alice,
		model: "tela",
		kind: "t2va",
		params: { prompt: "x" },
		...overrides,
	}).id;
}

beforeEach(() => {
	db = Store.open(":memory:");
	alice = db.createUser({ username: "alice", passwordHash: "h" }).id;
	bob = db.createUser({ username: "bob", passwordHash: "h" }).id;
	store = new DbQueueStore(db);
});

afterEach(() => {
	db.close();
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

	test("offers neither the next job nor a claim for a job the client deleted", () => {
		const a = submit({ kind: "a" });
		const b = submit({ kind: "b" });
		db.updateJob(a, { deletedAt: "2026-01-02T00:00:00.000Z" });

		expect(store.next()?.id).toBe(b);
		expect(store.claimNext()?.id).toBe(b);

		db.updateJob(b, { deletedAt: "2026-01-02T00:00:00.000Z" });
		expect(store.next()).toBeNull();
		expect(store.claimNext()).toBeNull();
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
		db.moveJob(a, "running");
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
		const a = submit({ ownerUserId: alice, model: "tela" });
		const b = submit({ ownerUserId: bob, model: "tela" });
		expect(store.list({ ownerUserId: bob }).map((job) => job.id)).toEqual([b]);
		expect(store.list({ model: "tela" }).map((job) => job.id)).toEqual([a, b]);
		store.setStatus(a, "running");
		expect(store.list({ status: "queued" }).map((job) => job.id)).toEqual([b]);
		expect(store.list({ status: "running" }).map((job) => job.id)).toEqual([a]);
	});
});

// Mulberry32 is a tiny deterministic PRNG: a fixed seed makes a failing rapid-move sequence reproducible on rerun.
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

// The move targets deliberately span the head, the tail, an interior slot, and a past-the-end value so clamping is exercised too.
function chooseTargetPosition(random: () => number, queuedCount: number): number {
	const bucket = Math.floor(random() * 4);
	if (bucket === 0) return 0;
	if (bucket === 1) return queuedCount - 1;
	if (bucket === 2) return Math.floor(random() * queuedCount);
	return queuedCount + 50;
}

// A dense sequence has no duplicate positions and no gaps: the query already returns position-ascending rows, so uniqueness plus a contiguous span proves density.
function assertDensePositions(queued: Job[]): void {
	const positions = queued.map((job) => job.position);
	expect(new Set(positions).size).toBe(positions.length);
	if (positions.length === 0) return;
	expect(Math.max(...positions) - Math.min(...positions) + 1).toBe(positions.length);
}

// Mirrors the store's reorder rule so the model moves exactly when the store does: drop the id, insert it at the target clamped to the remaining length, and report the index it landed at so the caller can check it directly.
function reorderModel(model: string[], id: string, position: number): number {
	const rest = model.filter((entry) => entry !== id);
	const target = Math.min(position, rest.length);
	rest.splice(target, 0, id);
	model.splice(0, model.length, ...rest);
	return target;
}

describe("queue ordering under rapid moves", () => {
	test("reorder keeps the queued order in step with a modelled remove-and-insert", () => {
		const random = seededRandom(0x5eed);
		const jobCount = 64;
		const moveCount = 256;

		const model: string[] = [];
		for (let index = 0; index < jobCount; index += 1) {
			const ownerUserId = index % 2 === 0 ? alice : bob;
			model.push(submit({ ownerUserId, kind: `job-${index}` }));
		}
		expect(store.depth()).toBe(jobCount);
		expect(store.list({ status: "queued" }).map((job) => job.id)).toEqual(model);

		// This loop never awaits, so no other writer can slip between a rewrite and its invariant check; that serialization is exactly what the store's synchronous contract promises.
		for (let iteration = 0; iteration < moveCount; iteration += 1) {
			const id = model[Math.floor(random() * model.length)];
			if (id === undefined) throw new Error("unreachable: model is non-empty");
			const position = chooseTargetPosition(random, store.depth());
			const expectedIndex = reorderModel(model, id, position);
			store.reorder(id, position);

			const queued = store.list({ status: "queued" });
			expect(queued.map((job) => job.id)).toEqual(model);
			expect(queued[expectedIndex]?.id).toBe(id);
			assertDensePositions(queued);
			expect(queued.length).toBe(jobCount);
		}

		const running = store.claimNext();
		if (running === null) throw new Error("expected a queued job to claim");
		const runningPosition = running.position;

		// The claimed job leaves the queue, so the model must drop it before the next moves; a no-op reorder then desynchronises the two and fails the equality below.
		model.splice(model.indexOf(running.id), 1);
		expect(store.list({ status: "queued" }).map((job) => job.id)).toEqual(model);

		for (let iteration = 0; iteration < moveCount; iteration += 1) {
			const id = model[Math.floor(random() * model.length)];
			if (id === undefined) throw new Error("unreachable: model is non-empty");
			const position = chooseTargetPosition(random, store.depth());
			const expectedIndex = reorderModel(model, id, position);
			store.reorder(id, position);

			const claimed = store.get(running.id);
			expect(claimed?.status).toBe("running");
			expect(claimed?.position).toBe(runningPosition);

			const queued = store.list({ status: "queued" });
			expect(queued.map((job) => job.id)).toEqual(model);
			expect(queued[expectedIndex]?.id).toBe(id);
			assertDensePositions(queued);
			expect(queued.length).toBe(jobCount - 1);
		}

		expect(store.list().length).toBe(jobCount);
	});
});
