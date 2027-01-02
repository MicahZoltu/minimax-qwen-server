import { describe, expect, test } from "bun:test";
import { MAX_STAGED_INPUT_BYTES, MAX_TELA_MEDIA_TYPE_CHARS } from "../src/constants.ts";
import {
	StagedInputError,
	createStagedInputBytes,
	createStagedInputDiscarder,
	parseStagedInputs,
	stageInputs,
	type StagedInputBytes,
	type StagedInputRecord,
} from "../src/staged-inputs.ts";
import type { Job, JobStatus } from "../src/types.ts";

const OWNER_ID = 7;

function makeJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "job-1",
		ownerUserId: OWNER_ID,
		model: "tela",
		kind: "video",
		status: "queued",
		position: 0,
		params: {},
		remoteId: null,
		outputId: null,
		error: null,
		attempt: 0,
		submittedAt: "2026-01-01T00:00:00.000Z",
		admittedAt: null,
		startedAt: null,
		finishedAt: null,
		deletedAt: null,
		...overrides,
	};
}

function record(ref: string, overrides: Partial<StagedInputRecord> = {}): StagedInputRecord {
	return { index: 0, position: null, ref, mime: "image/png", target: "first_frame", ownerUserId: OWNER_ID, ...overrides };
}

// The reference a job names is the whole of what the bytes are keyed by, so a case places its bytes under the reference the job carries.
function bytesHolding(ref: string, bytes: Uint8Array = new Uint8Array([1])): StagedInputBytes {
	const held = createStagedInputBytes();
	held.store(ref, bytes);
	return held;
}

describe("staged-input retention rule", () => {
	test("releases the staged inputs of a job that is permanently finished or deleted", () => {
		for (const status of ["completed", "cancelled", "failed"] as const satisfies readonly JobStatus[]) {
			const bytes = bytesHolding("ref-a");
			const saved: Array<Record<string, unknown>> = [];
			const discard = createStagedInputDiscarder(bytes, {
				updateJob: (_jobId, patch) => {
					saved.push(patch.params);
				},
			});

			discard(makeJob({ status, params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] } }));

			expect(bytes.read("ref-a")).toBeNull();
			expect(saved).toEqual([{ request: { prompt: "a fox" } }]);
		}
	});

	test("releases the staged inputs of a job the client deleted while its status can still run", () => {
		for (const status of ["queued", "running", "interrupted"] as const satisfies readonly JobStatus[]) {
			const bytes = bytesHolding("ref-a");
			const saved: Array<Record<string, unknown>> = [];
			const discard = createStagedInputDiscarder(bytes, {
				updateJob: (_jobId, patch) => {
					saved.push(patch.params);
				},
			});

			discard(
				makeJob({
					status,
					deletedAt: "2026-01-02T00:00:00.000Z",
					params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] },
				}),
			);

			expect(bytes.read("ref-a")).toBeNull();
			expect(saved).toEqual([{ request: { prompt: "a fox" } }]);
		}
	});

	test("keeps the staged inputs of a job that can still run again", () => {
		for (const status of ["queued", "running", "interrupted"] as const satisfies readonly JobStatus[]) {
			const bytes = bytesHolding("ref-a");
			const saved: Array<Record<string, unknown>> = [];
			const discard = createStagedInputDiscarder(bytes, {
				updateJob: (_jobId, patch) => {
					saved.push(patch.params);
				},
			});

			discard(makeJob({ status, params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] } }));

			expect(bytes.read("ref-a")).not.toBeNull();
			expect(saved).toEqual([]);
		}
	});
});

describe("staged-input references", () => {
	test("refuses a reference staged for another owner", () => {
		const inputs = [record("ref-a", { ownerUserId: OWNER_ID + 1 })];
		expect(() => parseStagedInputs(inputs, OWNER_ID)).toThrow(StagedInputError);
	});

	test("refuses a duplicate reference, a duplicate single-image target, and a repeated index", () => {
		// The repeated reference carries a different target, so only the duplicate-ref rule can refuse it; the duplicate-target refusal has no probe that reaches it alone, because two rows on one single-value target also collide in the duplicate-position check.
		expect(() => parseStagedInputs([record("ref-a"), record("ref-a", { index: 1, target: "last_frame" })], OWNER_ID)).toThrow(StagedInputError);
		expect(() => parseStagedInputs([record("ref-a"), record("ref-b", { index: 1 })], OWNER_ID)).toThrow(StagedInputError);
		expect(() =>
			parseStagedInputs([record("ref-a"), record("ref-b", { target: "refs" })], OWNER_ID),
		).toThrow(StagedInputError);
	});

	test("normalizes an absent position to its rank in a list target and to null in a single-value target, and refuses an invalid position", () => {
		const parsed = parseStagedInputs(
			[
				{ index: 5, ref: "ref-a", mime: "image/png", target: "refs", ownerUserId: OWNER_ID },
				{ index: 2, ref: "ref-b", mime: "image/png", target: "refs", ownerUserId: OWNER_ID },
				record("frame-a", { index: 7, target: "first_frame", position: null }),
				{ index: 6, ref: "frame-b", mime: "image/png", target: "last_frame", ownerUserId: OWNER_ID },
			],
			OWNER_ID,
		);

		expect(parsed.map((entry) => entry.position)).toEqual([1, 0, null, null]);

		expect(
			parseStagedInputs([record("ref-a", { target: "refs", position: null })], OWNER_ID).map(
				(entry) => entry.position,
			),
		).toEqual([null]);

		for (const position of [-1, 1.5, "0"]) {
			const badRow = { index: 0, ref: "ref-a", mime: "image/png", target: "first_frame", ownerUserId: OWNER_ID, position };
			expect(() => parseStagedInputs([badRow], OWNER_ID)).toThrow(StagedInputError);
		}
	});

	test("refuses a position on a single-value target", () => {
		for (const target of ["first_frame", "last_frame"] as const) {
			expect(() => parseStagedInputs([record("frame", { target, position: 0 })], OWNER_ID)).toThrow(StagedInputError);
		}
	});

	test("refuses a stored mime over the media-type cap or carrying a control character", () => {
		const fits = "a".repeat(MAX_TELA_MEDIA_TYPE_CHARS);
		expect(parseStagedInputs([record("ref-a", { mime: fits })], OWNER_ID)[0]?.mime).toBe(fits);
		const overLong = "a".repeat(MAX_TELA_MEDIA_TYPE_CHARS + 1);
		expect(() => parseStagedInputs([record("ref-a", { mime: overLong })], OWNER_ID)).toThrow(StagedInputError);
		for (const mime of ["image/png\u0000", "image/png\r\n", "image/png\u009f"]) {
			expect(() => parseStagedInputs([record("ref-a", { mime })], OWNER_ID)).toThrow(StagedInputError);
		}
	});

	test("refuses a refs group that mixes a null position with a numbered one", () => {
		expect(() =>
			parseStagedInputs(
				[
					record("ref-a", { target: "refs", position: 0 }),
					record("ref-b", { index: 1, target: "refs", position: null }),
				],
				OWNER_ID,
			),
		).toThrow(StagedInputError);
		expect(() =>
			parseStagedInputs(
				[
					{ index: 0, ref: "ref-a", mime: "image/png", target: "refs", ownerUserId: OWNER_ID },
					record("ref-b", { index: 1, target: "refs", position: null }),
				],
				OWNER_ID,
			),
		).toThrow(StagedInputError);
	});

	test("refuses a duplicate position within one target", () => {
		expect(() =>
			parseStagedInputs(
				[
					record("ref-a", { target: "refs", position: 2 }),
					record("ref-b", { index: 1, target: "refs", position: 2 }),
				],
				OWNER_ID,
			),
		).toThrow(StagedInputError);
		expect(() =>
			parseStagedInputs(
				[
					record("ref-a", { target: "refs", position: null }),
					record("ref-b", { index: 1, target: "refs", position: null }),
				],
				OWNER_ID,
			),
		).toThrow(StagedInputError);
	});
});

describe("staging and releasing bytes", () => {
	test("holds one entry per draft under an issued reference", () => {
		const bytes = createStagedInputBytes();
		const result = stageInputs(
			bytes,
			OWNER_ID,
			[
				{ index: 0, position: null, target: "first_frame", mime: "image/png", bytes: new Uint8Array([1, 2]) },
				{ index: 1, position: 0, target: "refs", mime: "image/jpeg", bytes: new Uint8Array([3]) },
			],
			[],
		);

		if (result.kind !== "staged") throw new Error("expected staged inputs");
		expect(result.inputs).toHaveLength(2);
		expect(result.inputs.map((entry) => entry.position)).toEqual([null, 0]);
		const refs = result.inputs.map((entry) => entry.ref);
		expect(new Set(refs).size).toBe(2);
		for (const entry of result.inputs) {
			expect(entry.ownerUserId).toBe(OWNER_ID);
			expect(bytes.sizeOf(entry.ref)).toBeGreaterThan(0);
		}
	});

	test("refuses a submission that would push one user past the byte cap and holds nothing it refused", () => {
		const bytes = createStagedInputBytes();
		const holder = makeJob({
			params: { inputs: [record("held")] },
			status: "queued",
		});
		const sizeOfHeld = MAX_STAGED_INPUT_BYTES;
		const sized: StagedInputBytes = { ...bytes, sizeOf: (ref) => (ref === "held" ? sizeOfHeld : bytes.sizeOf(ref)) };

		const result = stageInputs(
			sized,
			OWNER_ID,
			[{ index: 0, position: null, target: "first_frame", mime: "image/png", bytes: new Uint8Array([1]) }],
			[holder],
		);

		if (result.kind !== "over-cap") throw new Error(`expected an over-cap refusal, got ${result.kind}`);
		expect(result.description).toContain("MiB");
	});

	test("counts only the bytes the submitting user's still-runnable jobs name", () => {
		const held = MAX_STAGED_INPUT_BYTES;
		const sized: StagedInputBytes = { ...createStagedInputBytes(), sizeOf: (ref) => (ref === "held" ? held : null) };
		const draft = [{ index: 0, position: null, target: "first_frame" as const, mime: "image/png", bytes: new Uint8Array([1]) }];

		const otherOwner = stageInputs(
			sized,
			OWNER_ID + 1,
			draft,
			[makeJob({ params: { inputs: [record("held")] } })],
		);
		expect(otherOwner.kind).toBe("staged");

		const released = stageInputs(
			sized,
			OWNER_ID,
			draft,
			[makeJob({ status: "completed", params: { inputs: [record("held")] } })],
		);
		expect(released.kind).toBe("staged");
	});

	test("releases the bytes and clears the references that named them together", () => {
		const bytes = createStagedInputBytes();
		const staged = [record("ref-a"), record("ref-b", { index: 1, target: "refs" })];
		bytes.store("ref-a", new Uint8Array([1]));
		bytes.store("ref-b", new Uint8Array([2]));
		const job = makeJob({
			status: "completed",
			params: { request: { prompt: "a fox" }, inputs: staged },
		});
		const saved: Array<{ jobId: string; params: Record<string, unknown> }> = [];
		const discard = createStagedInputDiscarder(bytes, {
			updateJob: (jobId, patch) => {
				saved.push({ jobId, params: patch.params });
			},
		});

		discard(job);

		expect(bytes.read("ref-a")).toBeNull();
		expect(bytes.read("ref-b")).toBeNull();
		expect(saved).toHaveLength(1);
		expect(saved[0]?.jobId).toBe(job.id);
		expect(saved[0]?.params).toEqual({ request: { prompt: "a fox" } });
	});
});
