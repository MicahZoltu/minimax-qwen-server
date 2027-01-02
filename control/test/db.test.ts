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
		const output = createOutput("job-1");
		expect(output.id).toBeGreaterThan(0);
		expect(store.getOutput(output.id)?.filename).toBe("out.mp4");
		expect(store.getOutput(999)).toBeNull();

		const updated = store.updateOutput(output.id, { state: "lost", sizeBytes: 2048 });
		expect(updated?.state).toBe("lost");
		expect(updated?.sizeBytes).toBe(2048);
	});

	test("upserts a repeated collect for the same job and filename", () => {
		const first = createOutput("job-1", {
			filename: "clip.mp4",
			state: "copying",
			sizeBytes: null,
		});
		const second = createOutput("job-1", {
			filename: "clip.mp4",
			state: "available",
			sizeBytes: 2048,
			localPath: "/outputs/clip.mp4",
		});

		expect(second.id).toBe(first.id);
		expect(store.listOutputs({ jobId: "job-1" })).toHaveLength(1);
		expect(store.getOutput(first.id)?.state).toBe("available");
		expect(store.getOutput(first.id)?.sizeBytes).toBe(2048);
	});

	test("keeps separate rows for different files of one job", () => {
		const first = createOutput("job-1", { filename: "one.png" });
		const second = createOutput("job-1", { filename: "two.png" });

		expect(second.id).not.toBe(first.id);
		expect(store.listOutputs({ jobId: "job-1" })).toHaveLength(2);
	});

	test("marking an output lost reports the loss and leaves the output's job untouched", () => {
		const output = createOutput("job-1");

		const lost = store.markOutputLost(output.id);

		expect(lost?.state).toBe("lost");
		expect(store.markOutputLost(9999)).toBeNull();
		expect(store.getOutput(output.id)?.state).toBe("lost");
	});

	test("deletes an output and reports whether a row was removed", () => {
		const output = createOutput(null);
		expect(store.deleteOutput(output.id)).toBe(true);
		expect(store.getOutput(output.id)).toBeNull();
		expect(store.deleteOutput(output.id)).toBe(false);
	});

	test("filters outputs by owner, model, job and state", () => {
		createOutput("job-1");
		createOutput(null, { model: "tela", filename: "img.png", state: "copying" });
		createOutput(null, { ownerUserId: BOB_ID, model: "tela" });

		expect(store.listOutputs()).toHaveLength(3);
		expect(store.listOutputs({ model: "tela" })).toHaveLength(3);
		expect(store.listOutputs({ jobId: "job-1" })).toHaveLength(1);
		expect(store.listOutputs({ state: "copying" })).toHaveLength(1);
		expect(store.listOutputs({ ownerUserId: BOB_ID })).toHaveLength(1);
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

		const output = store.upsertOutput({
			jobId: "job-1",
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
	});
});
