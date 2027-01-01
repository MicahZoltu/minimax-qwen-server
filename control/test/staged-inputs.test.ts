import { describe, expect, test } from "bun:test";
import { MAX_TELA_MEDIA_TYPE_CHARS } from "../src/constants.ts";
import {
	StagedInputError,
	createStagedInputDiscarder,
	parseStagedInputs,
	pruneUnreferencedStagedInputs,
	resolveStagedInputPath,
	stageInputs,
	type StagedInputRecord,
} from "../src/staged-inputs.ts";
import type { Job, JobStatus } from "../src/types.ts";
import { FakeFileAccess } from "./fakes.ts";

const INPUTS_ROOT = "/tmp/control-test/inputs";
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

// The retention rule is only observable through what the prune keeps, so each case prunes one job's only staged input.
async function pruned(
	job: Job,
): Promise<{ files: FakeFileAccess; saved: Array<Record<string, unknown>> }> {
	const files = new FakeFileAccess();
	files.files.set(`${INPUTS_ROOT}/ref-a`, new Uint8Array([1]));
	const saved: Array<Record<string, unknown>> = [];
	await pruneUnreferencedStagedInputs(
		files,
		INPUTS_ROOT,
		[{ ...job, params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] } }],
		(_jobId, params) => {
			saved.push(params);
		},
	);
	return { files, saved };
}

describe("staged-input retention rule", () => {
	test("keeps the staged inputs of a job that can still run again", async () => {
		for (const status of ["queued", "running", "interrupted"] as const satisfies readonly JobStatus[]) {
			const { files, saved } = await pruned(makeJob({ status }));
			expect(files.files.has(`${INPUTS_ROOT}/ref-a`)).toBe(true);
			expect(saved).toEqual([]);
		}
	});

	test("releases the staged inputs of a job the client deleted while its status can still run", async () => {
		for (const status of ["queued", "running", "interrupted"] as const satisfies readonly JobStatus[]) {
			const { files, saved } = await pruned(makeJob({ status, deletedAt: "2026-01-02T00:00:00.000Z" }));
			expect(files.files.has(`${INPUTS_ROOT}/ref-a`)).toBe(false);
			expect(saved).toEqual([{ request: { prompt: "a fox" } }]);
		}
	});

	test("releases the staged inputs of a permanently finished job", async () => {
		for (const status of ["completed", "cancelled", "failed"] as const satisfies readonly JobStatus[]) {
			const { files, saved } = await pruned(makeJob({ status, attempt: 0 }));
			expect(files.files.has(`${INPUTS_ROOT}/ref-a`)).toBe(false);
			expect(saved).toEqual([{ request: { prompt: "a fox" } }]);
		}
	});
});

describe("staged-input references", () => {
	test("confines a reference to the inputs directory", () => {
		expect(resolveStagedInputPath(INPUTS_ROOT, record("ref-a"))).toBe(`${INPUTS_ROOT}/ref-a`);
		for (const ref of ["../escape", "../../etc/passwd", "nested/../../escape"]) {
			expect(resolveStagedInputPath(INPUTS_ROOT, record(ref))).toBeNull();
		}
	});

	test("refuses a nested or absolute reference instead of resolving it", () => {
		for (const ref of ["nested/ref", "/etc/passwd", "nested/../../escape"]) {
			expect(resolveStagedInputPath(INPUTS_ROOT, record(ref))).toBeNull();
			expect(() => parseStagedInputs([record(ref)], OWNER_ID)).toThrow(/not a single file name/);
		}
	});

	test("refuses a reference staged for another owner", () => {
		const inputs = [record("ref-a", { ownerUserId: OWNER_ID + 1 })];
		expect(() => parseStagedInputs(inputs, OWNER_ID)).toThrow(StagedInputError);
		expect(() => parseStagedInputs(inputs, OWNER_ID)).toThrow(/another owner/);
	});

	test("refuses a duplicate reference, a duplicate single-image target, and a repeated index", () => {
		expect(() => parseStagedInputs([record("ref-a"), record("ref-a", { index: 1 })], OWNER_ID)).toThrow(
			/duplicate ref/,
		);
		expect(() => parseStagedInputs([record("ref-a"), record("ref-b", { index: 1 })], OWNER_ID)).toThrow(
			/duplicate target/,
		);
		expect(() =>
			parseStagedInputs([record("ref-a"), record("ref-b", { target: "refs" })], OWNER_ID),
		).toThrow(/duplicate index/);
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
			expect(() => parseStagedInputs([badRow], OWNER_ID)).toThrow(/params\.inputs\[0\]\.position is invalid/);
		}
	});

	test("refuses a position on a single-value target", () => {
		for (const target of ["first_frame", "last_frame"] as const) {
			expect(() => parseStagedInputs([record("frame", { target, position: 0 })], OWNER_ID)).toThrow(
				/tela params\.inputs has a position on single-value target/,
			);
		}
	});

	test("refuses a stored mime over the media-type cap or carrying a control character", () => {
		const fits = "a".repeat(MAX_TELA_MEDIA_TYPE_CHARS);
		expect(parseStagedInputs([record("ref-a", { mime: fits })], OWNER_ID)[0]?.mime).toBe(fits);
		const overLong = "a".repeat(MAX_TELA_MEDIA_TYPE_CHARS + 1);
		expect(() => parseStagedInputs([record("ref-a", { mime: overLong })], OWNER_ID)).toThrow(
			/mime is too long/,
		);
		for (const mime of ["image/png\u0000", "image/png\r\n", "image/png\u009f"]) {
			expect(() => parseStagedInputs([record("ref-a", { mime })], OWNER_ID)).toThrow(StagedInputError);
			expect(() => parseStagedInputs([record("ref-a", { mime })], OWNER_ID)).toThrow(
				/mime carries a control character/,
			);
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
		).toThrow(/mixes a null position with a numbered one for refs/);
		expect(() =>
			parseStagedInputs(
				[
					{ index: 0, ref: "ref-a", mime: "image/png", target: "refs", ownerUserId: OWNER_ID },
					record("ref-b", { index: 1, target: "refs", position: null }),
				],
				OWNER_ID,
			),
		).toThrow(/mixes a null position with a numbered one for refs/);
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
		).toThrow(/tela params\.inputs has duplicate position 2 for refs/);
		expect(() =>
			parseStagedInputs(
				[
					record("ref-a", { target: "refs", position: null }),
					record("ref-b", { index: 1, target: "refs", position: null }),
				],
				OWNER_ID,
			),
		).toThrow(/tela params\.inputs has duplicate position null for refs/);
	});
});

describe("staging and releasing files", () => {
	test("writes one file per draft under the inputs directory", async () => {
		const files = new FakeFileAccess();
		const result = await stageInputs(
			files,
			INPUTS_ROOT,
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
			expect(files.files.has(`${INPUTS_ROOT}/${entry.ref}`)).toBe(true);
		}
	});

	// The filesystem's own reason names the directory the control plane keeps its inputs in, so the caller's message is fixed and the reason rides alongside for the log line that reports the failure.
	test("removes what it already wrote when a later write fails and keeps the filesystem's reason out of the caller's message", async () => {
		const files = new FakeFileAccess();
		files.writeFailure = `EACCES: permission denied, open '${INPUTS_ROOT}/ref'`;
		files.writesUntilFailure = 1;
		const result = await stageInputs(
			files,
			INPUTS_ROOT,
			OWNER_ID,
			[
				{ index: 0, position: null, target: "first_frame", mime: "image/png", bytes: new Uint8Array([1]) },
				{ index: 1, position: 0, target: "refs", mime: "image/png", bytes: new Uint8Array([2]) },
			],
			[],
		);

		if (result.kind !== "failed") throw new Error(`expected a failed stage, got ${result.kind}`);
		expect(result.description).not.toContain(INPUTS_ROOT);
		expect(result.description).not.toContain("EACCES");
		expect(result.detail).toBe(`EACCES: permission denied, open '${INPUTS_ROOT}/ref'`);
		expect(files.files.size).toBe(0);
	});

	// A rollback that cannot remove what it already wrote leaves those files under the inputs root, so the refusal names that instead of telling the caller nothing was stored, and the rollback's own failure rides the detail the log line reads.
	test("reports a rollback that could not remove the files it already wrote", async () => {
		const files = new FakeFileAccess();
		files.writeFailure = `EACCES: permission denied, open '${INPUTS_ROOT}/ref'`;
		files.writesUntilFailure = 1;
		files.removeFailure = "device busy";
		const result = await stageInputs(
			files,
			INPUTS_ROOT,
			OWNER_ID,
			[
				{ index: 0, position: null, target: "first_frame", mime: "image/png", bytes: new Uint8Array([1]) },
				{ index: 1, position: 0, target: "refs", mime: "image/png", bytes: new Uint8Array([2]) },
			],
			[],
		);

		if (result.kind !== "failed") throw new Error(`expected a failed stage, got ${result.kind}`);
		expect(result.description).toBe("something this request may have left under the inputs root could not be removed");
		expect(result.description).not.toContain("device busy");
		expect(result.detail).toContain(`EACCES: permission denied, open '${INPUTS_ROOT}/ref'`);
		expect(result.detail).toContain("device busy");
		expect(files.files.size).toBe(1);
	});

	// A write that fails after the file is open leaves a partial file under the inputs root, so the draft whose write failed is part of the rollback and the caller is still told nothing was stored.
	test("removes the partial file a failed write left behind, not only the drafts staged before it", async () => {
		const files = new FakeFileAccess();
		files.writeFailure = `ENOSPC: no space left on device, write '${INPUTS_ROOT}/ref'`;
		files.writesUntilFailure = 1;
		files.partialWriteBytes = 1;
		const result = await stageInputs(
			files,
			INPUTS_ROOT,
			OWNER_ID,
			[
				{ index: 0, position: null, target: "first_frame", mime: "image/png", bytes: new Uint8Array([1]) },
				{ index: 1, position: 0, target: "refs", mime: "image/png", bytes: new Uint8Array([2, 3]) },
			],
			[],
		);

		if (result.kind !== "failed") throw new Error(`expected a failed stage, got ${result.kind}`);
		expect(result.description).toBe("nothing was stored");
		expect(result.detail).toBe(`ENOSPC: no space left on device, write '${INPUTS_ROOT}/ref'`);
		expect(files.removedTrees).toHaveLength(2);
		expect(files.files.size).toBe(0);
	});

	test("releases the files and clears the references that named them together", async () => {
		const files = new FakeFileAccess();
		const staged = [record("ref-a"), record("ref-b", { index: 1, target: "refs" })];
		files.files.set(`${INPUTS_ROOT}/ref-a`, new Uint8Array([1]));
		files.files.set(`${INPUTS_ROOT}/ref-b`, new Uint8Array([2]));
		const job = makeJob({
			status: "completed",
			params: { request: { prompt: "a fox" }, inputs: staged },
		});
		const saved: Array<{ jobId: string; params: Record<string, unknown> }> = [];
		const discard = createStagedInputDiscarder(files, INPUTS_ROOT, {
			updateJob: (jobId, patch) => {
				saved.push({ jobId, params: patch.params });
			},
		});

		const result = await discard(job);

		expect(result).toEqual({ kind: "discarded" });
		expect(files.files.size).toBe(0);
		expect(saved).toHaveLength(1);
		expect(saved[0]?.jobId).toBe(job.id);
		expect(saved[0]?.params).toEqual({ request: { prompt: "a fox" } });
	});

	test("clears the references even when removing a file fails, so the job cannot name a removed file", async () => {
		const files = new FakeFileAccess();
		files.files.set(`${INPUTS_ROOT}/ref-a`, new Uint8Array([1]));
		files.removeFailure = "device busy";
		const job = makeJob({ status: "failed", params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] } });
		const saved: Array<Record<string, unknown>> = [];
		const discard = createStagedInputDiscarder(files, INPUTS_ROOT, {
			updateJob: (_jobId, patch) => {
				saved.push(patch.params);
			},
		});

		const result = await discard(job);

		expect(result).toEqual({ kind: "failed", description: "device busy" });
		expect(saved).toEqual([{ request: { prompt: "a fox" } }]);
	});

	test("prunes an unreferenced file and clears the reference of the released job that named it", async () => {
		const files = new FakeFileAccess();
		files.files.set(`${INPUTS_ROOT}/released`, new Uint8Array([1]));
		files.files.set(`${INPUTS_ROOT}/live`, new Uint8Array([2]));
		files.files.set(`${INPUTS_ROOT}/orphan`, new Uint8Array([3]));
		const released = makeJob({
			id: "job-released",
			status: "cancelled",
			params: { request: { prompt: "x" }, inputs: [record("released")] },
		});
		const live = makeJob({
			id: "job-live",
			status: "interrupted",
			params: { request: { prompt: "y" }, inputs: [record("live")] },
		});
		const saved: Array<{ jobId: string; params: Record<string, unknown> }> = [];

		const result = await pruneUnreferencedStagedInputs(files, INPUTS_ROOT, [released, live], (jobId, params) => {
			saved.push({ jobId, params });
		});

		expect(result).toEqual({ kind: "discarded" });
		expect(files.files.has(`${INPUTS_ROOT}/released`)).toBe(false);
		expect(files.files.has(`${INPUTS_ROOT}/orphan`)).toBe(false);
		expect(files.files.has(`${INPUTS_ROOT}/live`)).toBe(true);
		expect(saved).toEqual([{ jobId: "job-released", params: { request: { prompt: "x" } } }]);
	});

	// A deployment that has staged nothing has no inputs directory yet, and the listing reports an absent root as its own errno rather than as an empty directory, so the prune reads that errno as nothing staged.
	test("prunes nothing when the inputs directory is not there yet", async () => {
		const files = new FakeFileAccess();

		const result = await pruneUnreferencedStagedInputs(files, INPUTS_ROOT, [], () => {});

		expect(result).toEqual({ kind: "discarded" });
	});

	// A root this process may not list is not a deployment that has staged nothing: the listing's errno is what tells the two apart, and the prune reports that one as a failure instead of throwing it into the boot that called it.
	test("reports a root it may not list as a failed prune", async () => {
		const files = new FakeFileAccess();
		files.listFiles = (root: string) => {
			throw Object.assign(new Error(`EACCES: permission denied, scandir '${root}'`), { code: "EACCES" });
		};

		const result = await pruneUnreferencedStagedInputs(files, INPUTS_ROOT, [], () => {});

		if (result.kind !== "failed") throw new Error(`expected a failed prune, got ${result.kind}`);
		expect(result.description).toContain(`the staged inputs directory ${INPUTS_ROOT} could not be listed`);
		expect(result.description).toContain("EACCES");
	});

	test("leaves a nested entry alone instead of removing the directory that holds it", async () => {
		const files = new FakeFileAccess();
		files.files.set(`${INPUTS_ROOT}/nested/file`, new Uint8Array([1]));

		const result = await pruneUnreferencedStagedInputs(files, INPUTS_ROOT, [], () => {});

		expect(result).toEqual({ kind: "discarded" });
		expect(files.removedTrees).toEqual([]);
		expect(files.files.has(`${INPUTS_ROOT}/nested/file`)).toBe(true);
	});

	test("leaves a runnable job's files and params alone", async () => {
		const files = new FakeFileAccess();
		files.files.set(`${INPUTS_ROOT}/ref-a`, new Uint8Array([1]));
		const job = makeJob({ status: "queued", params: { request: { prompt: "a fox" }, inputs: [record("ref-a")] } });
		const saved: Array<Record<string, unknown>> = [];
		const discard = createStagedInputDiscarder(files, INPUTS_ROOT, {
			updateJob: (_jobId, patch) => {
				saved.push(patch.params);
			},
		});

		const result = await discard(job);

		expect(result).toEqual({ kind: "discarded" });
		expect(files.files.has(`${INPUTS_ROOT}/ref-a`)).toBe(true);
		expect(saved).toEqual([]);
	});
});
