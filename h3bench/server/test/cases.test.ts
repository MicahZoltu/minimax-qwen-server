import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOverrides } from "../src/config.ts";
import { CaseService, validateConditions, type Paths } from "../src/pipeline/cases.ts";
import type { Case, CasesOverrides, Condition, Settings } from "../src/types.ts";
import { makeZip } from "./fixtures.ts";

const REAL_ROOT = join(import.meta.dir, "..", "..");
const REAL_CASES = join(import.meta.dir, "..", "..", "..", "quality-tests");

const roots: string[] = [];

async function tempRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "h3bench-cases-"));
	roots.push(root);
	await mkdir(join(root, "quality-tests"), { recursive: true });
	return root;
}

afterEach(async () => {
	while (roots.length > 0) {
		const root = roots.pop();
		if (root) await rm(root, { recursive: true, force: true });
	}
});

function testPaths(root: string): Paths {
	return {
		root,
		config: join(root, "config"),
		data: join(root, "data"),
		logs: join(root, "logs"),
		secrets: join(root, "secrets"),
		models: join(root, "models"),
		outputs: join(root, "outputs"),
		cases: join(root, "quality-tests"),
		media: join(root, "data", "media"),
		dbPath: join(root, "data", "h3bench.sqlite"),
		manifestPath: join(root, "data", "manifest.json"),
	};
}

function testSettings(mediaMount = "/data/media"): Settings {
	return {
		web: { host: "0.0.0.0", port: 8443, sessionHours: 12 },
		gpus: { h3: "0,1", ngpus: 2 },
		sglang: {
			ports: { fl2va: 30010, ref2va: 30011 },
			image: "h3bench/sglang:h3",
			healthTimeoutSec: 1200,
			requestTimeoutSec: 3600,
			mediaMount,
		},
		benchmark: {
			runsPerCase: 3,
			seed: 1101,
			defaultShortEdge: 768,
			defaultDurationSec: 5.0,
			defaultAspect: "auto",
			vramSampleMs: 500,
		},
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	};
}

async function writeZip(
	dir: string,
	name: string,
	entries: { name: string; data: string | Uint8Array }[],
): Promise<void> {
	await writeFile(join(dir, name), makeZip(entries));
}

function noOverrides(): CasesOverrides {
	return { cases: {} };
}

describe("CaseService.scan", () => {
	test("infers fl2va keyframes for start/end images", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Baby Dragon Sigh.zip", [
			{ name: "Baby Dragon Sigh Prompt.txt", data: "Image 1 defines the dragon. Use the starting and ending frame to build the sequence." },
			{ name: "Start.png", data: "start-bytes" },
			{ name: "End.png", data: "end-bytes" },
		]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases.find((entry) => entry.id === "baby_dragon_sigh");

		expect(manifest.cases).toHaveLength(1);
		expect(c).toBeDefined();
		expect(c!.partition).toBe("fl2va");
		expect(c!.task).toBe("fl2va");
		expect(c!.zip).toBe("Baby Dragon Sigh.zip");
		expect(c!.label).toBe("Baby Dragon Sigh");
		expect(c!.conditions).toEqual([
			{ type: "image", uri: "file:///data/media/baby_dragon_sigh/Start.png", role: "keyframe", frameIndex: 0 },
			{ type: "image", uri: "file:///data/media/baby_dragon_sigh/End.png", role: "keyframe", frameIndex: -1 },
		]);
	});

	test("applies defaults to a non-overridden case", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A gelatinous blob stretches upward." }]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases[0]!;

		expect(c.partition).toBe("fl2va");
		expect(c.task).toBe("t2va");
		expect(c.conditions).toEqual([]);
		expect(c.durationSeconds).toBe(5.0);
		expect(c.aspectRatio).toBe("auto");
		expect(c.shortEdge).toBe(768);
		expect(c.numInferenceSteps).toBeNull();
		expect(c.notes).toBe("");
	});

	test("matches a zero-padded file from an unpadded tag in order", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Raven_03.zip", [
			{ name: "Raven_prompt.txt", data: "First <Picture 1> rises, then <Picture 2> forms the raven." },
			{ name: "Picture 01.png", data: "p1" },
			{ name: "Picture 02.png", data: "p2" },
		]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases[0]!;

		expect(c.partition).toBe("ref2va");
		expect(c.task).toBe("ref2va");
		expect(c.conditions).toEqual([
			{ type: "image", uri: "file:///data/media/raven_03/Picture 01.png", role: "reference", tag: "<Picture 1>" },
			{ type: "image", uri: "file:///data/media/raven_03/Picture 02.png", role: "reference", tag: "<Picture 2>" },
		]);
	});

	test("orders six reference images by prompt tag", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		const prompt = "<Picture 1> then <Picture 2> then <Picture 3> then <Picture 4> then <Picture 5> then <Picture 6>.";
		await writeZip(paths.cases, "JellyFish_02.zip", [
			{ name: "Jellyfish_prompt.txt", data: prompt },
			...Array.from({ length: 6 }, (_, index) => ({ name: `Picture ${index + 1}.png`, data: `p${index + 1}` })),
		]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases[0]!;

		expect(c.partition).toBe("ref2va");
		expect(c.task).toBe("ref2va");
		expect(c.conditions).toHaveLength(6);
		expect(c.conditions.map((condition) => condition.role)).toEqual(Array.from({ length: 6 }, () => "reference"));
		expect(c.conditions.map((condition) => condition.uri)).toEqual(
			Array.from({ length: 6 }, (_, index) => `file:///data/media/jellyfish_02/Picture ${index + 1}.png`),
		);
		expect(c.conditions.map((condition) => condition.tag)).toEqual(
			Array.from({ length: 6 }, (_, index) => `<Picture ${index + 1}>`),
		);
	});

	test("infers a video reference from a tag", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Capybara_01.zip", [
			{ name: "Capybara_prompt.txt", data: "Match the action in <Video 1> from a locked-off camera." },
			{ name: "Video 01.mp4", data: "v" },
		]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases[0]!;

		expect(c.partition).toBe("ref2va");
		expect(c.task).toBe("ref2va");
		expect(c.conditions).toEqual([
			{ type: "video", uri: "file:///data/media/capybara_01/Video 01.mp4", role: "reference", tag: "<Video 1>" },
		]);
	});

	test("uses a single image as a reference condition", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Drone_Seemab_05.zip", [
			{ name: "Drone_Seemab_prompt.txt", data: "The woman in <Picture 1> sleeps." },
			{ name: "Picture 1.png", data: "p1" },
		]);

		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();
		const c = manifest.cases[0]!;

		expect(c.conditions).toEqual([
			{ type: "image", uri: "file:///data/media/drone_seemab_05/Picture 1.png", role: "reference" },
		]);
	});

	test("applies overrides last and makes them authoritative", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Porcupine_09.zip", [
			{ name: "Porcupine_prompt.txt", data: "<Picture 1> through <Picture 7> tell a story." },
			...Array.from({ length: 7 }, (_, index) => ({ name: `Picture ${index + 1}.png`, data: `p${index + 1}` })),
		]);
		const overrides: CasesOverrides = {
			cases: {
				porcupine_09: {
					partition: "fl2va",
					task: "fl2va",
					durationSeconds: 5.0,
					aspectRatio: "auto",
					shortEdge: 512,
					numInferenceSteps: 8,
					notes: "first/last used, middle dropped",
					conditions: [
						{ type: "image", file: "Picture 1.png", role: "keyframe", frameIndex: 0 },
						{ type: "image", file: "Picture 7.png", role: "keyframe", frameIndex: -1 },
					],
				},
			},
		};

		const manifest = await new CaseService(paths, testSettings(), overrides).scan();
		const c = manifest.cases[0]!;

		expect(c.partition).toBe("fl2va");
		expect(c.task).toBe("fl2va");
		expect(c.durationSeconds).toBe(5.0);
		expect(c.aspectRatio).toBe("auto");
		expect(c.shortEdge).toBe(512);
		expect(c.numInferenceSteps).toBe(8);
		expect(c.notes).toBe("first/last used, middle dropped");
		expect(c.conditions).toEqual([
			{ type: "image", uri: "file:///data/media/porcupine_09/Picture 1.png", role: "keyframe", frameIndex: 0 },
			{ type: "image", uri: "file:///data/media/porcupine_09/Picture 7.png", role: "keyframe", frameIndex: -1 },
		]);
	});

	test("copies startTimeSeconds from an override condition", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Capybara_01.zip", [
			{ name: "Capybara_prompt.txt", data: "Match <Video 1>." },
			{ name: "Video 01.mp4", data: "v" },
		]);
		const overrides: CasesOverrides = {
			cases: {
				capybara_01: {
					conditions: [{ type: "video", file: "Video 01.mp4", role: "reference", startTimeSeconds: 0 }],
				},
			},
		};

		const manifest = await new CaseService(paths, testSettings(), overrides).scan();
		expect(manifest.cases[0]!.conditions).toEqual([
			{ type: "video", uri: "file:///data/media/capybara_01/Video 01.mp4", role: "reference", startTimeSeconds: 0 },
		]);
	});

	test("isolates a case with a bad override instead of aborting the scan", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Raven_03.zip", [
			{ name: "Raven_prompt.txt", data: "<Picture 1>." },
			{ name: "Picture 01.png", data: "p1" },
			{ name: "Picture 02.png", data: "p2" },
		]);
		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A blob." }]);
		const overrides: CasesOverrides = {
			cases: { raven_03: { conditions: [{ type: "image", file: "Missing.png", role: "reference" }] } },
		};
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const manifest = await new CaseService(paths, testSettings(), overrides).scan();

			expect(manifest.cases.map((entry) => entry.id)).toEqual(["blob_01"]);
			expect(errors).toHaveBeenCalledTimes(1);
			expect(String(errors.mock.calls[0]![0])).toMatch(/Missing\.png/);
			expect(existsSync(paths.manifestPath)).toBe(true);
		} finally {
			errors.mockRestore();
		}
	});

	test("removes a stale file from a media dir on rescan", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Blob_01.zip", [
			{ name: "Prompt.txt", data: "A blob." },
			{ name: "Picture 1.png", data: "p1" },
		]);
		await new CaseService(paths, testSettings(), noOverrides()).scan();
		await writeFile(join(paths.media, "blob_01", "Stale.png"), "stale");

		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A blob." }]);
		const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();

		expect(manifest.cases[0]!.media).toEqual([]);
		expect(existsSync(join(paths.media, "blob_01", "Stale.png"))).toBe(false);
		expect(existsSync(join(paths.media, "blob_01", "Picture 1.png"))).toBe(false);
	});

	test("skips a corrupt zip and still builds and writes the good cases", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A blob." }]);
		await writeFile(join(paths.cases, "Broken_02.zip"), new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]));
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const manifest = await new CaseService(paths, testSettings(), noOverrides()).scan();

			expect(manifest.cases.map((entry) => entry.id)).toEqual(["blob_01"]);
			expect(errors).toHaveBeenCalled();
			expect(existsSync(paths.manifestPath)).toBe(true);
			const leftovers = (await readdir(paths.media)).filter((name) => name.startsWith(".tmp-"));
			expect(leftovers).toEqual([]);
		} finally {
			errors.mockRestore();
		}
	});

	test("sweeps stale temp dirs on scan", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await mkdir(join(paths.media, ".tmp-blob_01-deadbeef"), { recursive: true });
		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A blob." }]);

		await new CaseService(paths, testSettings(), noOverrides()).scan();

		expect(existsSync(join(paths.media, ".tmp-blob_01-deadbeef"))).toBe(false);
	});

	test("returns an empty manifest only when the file is absent", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		const service = new CaseService(paths, testSettings(), noOverrides());

		expect(service.manifest().cases).toEqual([]);
	});

	test("throws on a corrupt manifest instead of treating it as absent", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await mkdir(join(root, "data"), { recursive: true });
		await writeFile(paths.manifestPath, "{ not json");

		expect(() => new CaseService(paths, testSettings(), noOverrides()).manifest()).toThrow(/corrupt manifest/);
	});

	test("writes the manifest to disk and reloads it", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		await writeZip(paths.cases, "Blob_01.zip", [{ name: "Prompt.txt", data: "A blob." }]);

		await new CaseService(paths, testSettings(), noOverrides()).scan();
		const reloaded = new CaseService(paths, testSettings(), noOverrides()).manifest();

		expect(reloaded.cases).toHaveLength(1);
		expect(reloaded.cases[0]!.id).toBe("blob_01");
	});

	test("mediaRelPath joins the case id and basename", async () => {
		const root = await tempRoot();
		const service = new CaseService(testPaths(root), testSettings(), noOverrides());
		expect(service.mediaRelPath("jellyfish_02", "Picture 1.png")).toBe("jellyfish_02/Picture 1.png");
	});
});

describe("validateConditions", () => {
	function conditionCase(conditions: Condition[], partition: "fl2va" | "ref2va" = "ref2va"): Case {
		return {
			id: "test_case",
			label: "Test Case",
			zip: "Test_Case.zip",
			partition,
			task: partition === "ref2va" ? "ref2va" : "fl2va",
			promptFile: "Prompt.txt",
			promptText: "prompt",
			durationSeconds: 5,
			aspectRatio: "auto",
			shortEdge: 768,
			numInferenceSteps: null,
			media: [],
			conditions,
			notes: "",
		};
	}

	test("accepts the three FL2VA keyframe signatures", () => {
		for (const frames of [[0], [-1], [0, -1]]) {
			const conditions: Condition[] = frames.map((frameIndex) => ({
				type: "image",
				uri: "file:///a.png",
				role: "keyframe",
				frameIndex,
			}));
			expect(() => validateConditions(conditionCase(conditions, "fl2va"))).not.toThrow();
		}
	});

	test("accepts a video reference with startTimeSeconds", () => {
		const conditions: Condition[] = [
			{ type: "video", uri: "file:///v.mp4", role: "reference", startTimeSeconds: 0 },
		];
		expect(() => validateConditions(conditionCase(conditions))).not.toThrow();
	});

	test("accepts a ref2va keyframe only alongside a reference", () => {
		const conditions: Condition[] = [
			{ type: "image", uri: "file:///a.png", role: "keyframe", frameIndex: 0 },
			{ type: "image", uri: "file:///b.png", role: "reference" },
		];
		expect(() => validateConditions(conditionCase(conditions))).not.toThrow();
	});

	test("rejects a disallowed condition key", () => {
		const conditions = [{ type: "image", uri: "file:///a.png", role: "reference", extra: true }] as unknown as Condition[];
		expect(() => validateConditions(conditionCase(conditions))).toThrow(/disallowed key "extra"/);
	});

	test("rejects an unknown condition type", () => {
		const conditions = [{ type: "text", uri: "file:///a.png", role: "reference" }] as unknown as Condition[];
		expect(() => validateConditions(conditionCase(conditions))).toThrow(/type "text" is not allowed/);
	});

	test("rejects an unknown condition role", () => {
		const conditions = [{ type: "image", uri: "file:///a.png", role: "anchor" }] as unknown as Condition[];
		expect(() => validateConditions(conditionCase(conditions))).toThrow(/role "anchor" is not allowed/);
	});

	test("rejects a keyframe without a frameIndex", () => {
		const conditions: Condition[] = [{ type: "image", uri: "file:///a.png", role: "keyframe" }];
		expect(() => validateConditions(conditionCase(conditions, "fl2va"))).toThrow(/requires a frameIndex/);
	});

	test("rejects a non-integer frameIndex", () => {
		const conditions: Condition[] = [{ type: "image", uri: "file:///a.png", role: "keyframe", frameIndex: 1.5 }];
		expect(() => validateConditions(conditionCase(conditions, "fl2va"))).toThrow(/must be an integer/);
	});

	test("rejects duplicate frameIndex values", () => {
		const conditions: Condition[] = [
			{ type: "image", uri: "file:///a.png", role: "keyframe", frameIndex: 0 },
			{ type: "image", uri: "file:///b.png", role: "reference", frameIndex: 0 },
		];
		expect(() => validateConditions(conditionCase(conditions))).toThrow(/duplicate frameIndex 0/);
	});

	test("rejects a keyframe signature that is not FL2VA", () => {
		const conditions: Condition[] = [{ type: "image", uri: "file:///a.png", role: "keyframe", frameIndex: 5 }];
		expect(() => validateConditions(conditionCase(conditions, "fl2va"))).toThrow(/not an FL2VA signature/);
	});

	test("rejects startTimeSeconds on an image reference", () => {
		const conditions: Condition[] = [
			{ type: "image", uri: "file:///a.png", role: "reference", startTimeSeconds: 0 },
		];
		expect(() => validateConditions(conditionCase(conditions))).toThrow(/only allowed on video/);
	});

	test("rejects startTimeSeconds on a keyframe", () => {
		const conditions: Condition[] = [
			{ type: "video", uri: "file:///v.mp4", role: "keyframe", frameIndex: 0, startTimeSeconds: 0 },
		];
		expect(() => validateConditions(conditionCase(conditions, "fl2va"))).toThrow(/only allowed on video/);
	});

	test("rejects ref2va without any reference", () => {
		expect(() => validateConditions(conditionCase([], "ref2va"))).toThrow(/requires at least one reference/);
	});

	test.skipIf(!existsSync(REAL_CASES))("accepts all 13 real overrides", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		paths.cases = REAL_CASES;
		const manifest = await new CaseService(paths, testSettings(), loadOverrides(REAL_ROOT)).scan();

		expect(manifest.cases).toHaveLength(13);
		for (const entry of manifest.cases) {
			expect(() => validateConditions(entry)).not.toThrow();
		}
	});
});

describe("CaseService.uploadZips", () => {
	test("saves valid zips", async () => {
		const root = await tempRoot();
		const paths = testPaths(root);
		const service = new CaseService(paths, testSettings(), noOverrides());
		const zip = makeZip([{ name: "Prompt.txt", data: "hi" }]);

		const saved = await service.uploadZips([{ name: "My Case.zip", bytes: zip }]);

		expect(saved).toEqual(["My Case.zip"]);
	});

	test("rejects bytes that are not a zip", async () => {
		const root = await tempRoot();
		const service = new CaseService(testPaths(root), testSettings(), noOverrides());
		await expect(
			service.uploadZips([{ name: "bad.zip", bytes: new Uint8Array([1, 2, 3, 4]) }]),
		).rejects.toThrow(/not a zip/);
	});

	test("rejects traversal and absolute names", async () => {
		const root = await tempRoot();
		const service = new CaseService(testPaths(root), testSettings(), noOverrides());
		const zip = makeZip([{ name: "Prompt.txt", data: "hi" }]);

		await expect(service.uploadZips([{ name: "../evil.zip", bytes: zip }])).rejects.toThrow(/unsafe/);
		await expect(service.uploadZips([{ name: "/abs/evil.zip", bytes: zip }])).rejects.toThrow(/unsafe/);
		await expect(service.uploadZips([{ name: "nested/evil.zip", bytes: zip }])).rejects.toThrow(/unsafe/);
	});
});
