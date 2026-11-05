import { beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

const writtenFiles = new Map<string, Uint8Array>();
let writeFailure: Error | null = null;
let fileSyncFailure: Error | null = null;
let directorySyncFailure: Error | null = null;

function fileSystemError(message: string, code: string): Error {
	const error = new Error(message);
	Object.assign(error, { code });
	return error;
}

mock.module("node:fs/promises", () => ({
	mkdir: async (_path: string): Promise<void> => {},
	rename: async (from: string, to: string): Promise<void> => {
		const data = writtenFiles.get(from);
		if (data === undefined) {
			throw fileSystemError(`ENOENT: no such file, rename '${from}'`, "ENOENT");
		}
		writtenFiles.set(to, data);
		writtenFiles.delete(from);
	},
	unlink: async (path: string): Promise<void> => {
		writtenFiles.delete(path);
	},
	open: async (path: string) => ({
		writeFile: async (data: Uint8Array): Promise<void> => {
			if (writeFailure !== null) throw writeFailure;
			writtenFiles.set(path, data);
		},
		sync: async (): Promise<void> => {
			if (path.endsWith(".tmp")) {
				if (fileSyncFailure !== null) throw fileSyncFailure;
				return;
			}
			if (directorySyncFailure !== null) throw directorySyncFailure;
		},
		close: async (): Promise<void> => {},
	}),
}));

import { ComfyAdapter } from "../src/models/comfy.ts";
import { H3Adapter } from "../src/models/h3.ts";
import { QwenAdapter } from "../src/models/qwen.ts";
import type { OutputRecordInput, OutputRecorder } from "../src/models/support.ts";
import { AdapterError, adapterError, isRetryableError } from "../src/models/support.ts";
import type { AdapterContext, Job, OutputRef } from "../src/types.ts";
import { defineFetch, requestUrl, requireRecord, requireString } from "./fakes.ts";

const OUTPUTS_DIR = "/control-test/outputs";

beforeEach(() => {
	writtenFiles.clear();
	writeFailure = null;
	fileSyncFailure = null;
	directorySyncFailure = null;
});

interface Captured {
	method: string;
	url: string;
	body: RequestInit["body"];
}

type Route = [RegExp, (url: string, init: RequestInit | undefined) => Response];

function fakeFetch(routes: Route[], captured: Captured[] = []): typeof fetch {
	return defineFetch(async (input, init) => {
		const url = requestUrl(input);
		captured.push({ method: init?.method ?? "GET", url, body: init?.body });
		for (const [pattern, handler] of routes) {
			if (pattern.test(url)) return handler(url, init);
		}
		return new Response("not found", { status: 404 });
	});
}

function recorder(): { recorder: OutputRecorder; recorded: OutputRecordInput[] } {
	const recorded: OutputRecordInput[] = [];
	let next = 1;
	return {
		recorded,
		recorder: {
			record: (input: OutputRecordInput): OutputRef => {
				recorded.push(input);
				return { id: next++, ...input };
			},
		},
	};
}

function storedBytes(path: string): Uint8Array {
	const bytes = writtenFiles.get(path);
	if (bytes === undefined) throw new Error(`no in-memory file at ${path}`);
	return bytes;
}

function makeCtx(fetchImpl: typeof fetch): AdapterContext {
	return {
		baseUrl: (port) => `http://127.0.0.1:${port}`,
		mediaMount: "/media",
		outputsDir: OUTPUTS_DIR,
		fetch: fetchImpl,
		now: () => "2026-01-01T00:00:00.000Z",
		signal: new AbortController().signal,
		log: () => {},
		progress: () => {},
	};
}

function makeJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "job-1",
		ownerUserId: 7,
		model: "h3",
		kind: "t2va",
		status: "queued",
		position: 0,
		params: { prompt: "hello" },
		remoteId: null,
		outputId: null,
		error: null,
		attempt: 0,
		submittedAt: "2026-01-01T00:00:00.000Z",
		admittedAt: null,
		startedAt: null,
		finishedAt: null,
		...overrides,
	};
}

describe("h3 adapter (asynchronous)", () => {
	test("submit, poll, and collect map the wire protocol", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[
				[/\/health$/, () => new Response("ok")],
				[
					/\/v1\/videos$/,
					(_url, init) => {
						expect(init?.method).toBe("POST");
						return Response.json({ id: "vid-1" });
					},
				],
				[
					/\/v1\/videos\/vid-1\/content$/,
					() =>
						new Response(new Uint8Array([1, 2, 3, 4]), {
							headers: { "content-type": "video/mp4" },
						}),
				],
				[/\/v1\/videos\/vid-1$/, () => Response.json({ status: "completed" })],
			],
			captured,
		);
		const rec = recorder();
		const adapter = new H3Adapter({
			recorder: rec.recorder,
			baseUrl: "http://127.0.0.1:30010",
			fetch: fetchImpl,
		});
		await adapter.preflight();
		const ctx = makeCtx(fetchImpl);
		const job = makeJob({ params: { prompt: "hello", priority: 5, tag: "note" } });
		const handle = await adapter.submit(job, ctx);
		expect(handle).toEqual({ jobId: job.id, model: "h3", remoteId: "vid-1" });

		const progress = await adapter.poll(handle);
		expect(progress.status).toBe("completed");

		const outputs = await adapter.collect(handle);
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.mime).toBe("video/mp4");
		expect(outputs[0]?.ownerUserId).toBe(7);
		expect(rec.recorded[0]?.filename).toBe("job-1.mp4");
		expect(storedBytes(join(OUTPUTS_DIR, "job-1.mp4")).length).toBe(4);

		const submitCapture = captured[1];
		if (submitCapture === undefined) throw new Error("no submit captured");
		const submitBody = requireRecord(JSON.parse(String(submitCapture.body)), "submit body");
		expect(requireString(submitBody.prompt, "prompt")).toBe("hello");
		expect(submitBody.priority).toBeUndefined();
		expect(submitBody.tag).toBeUndefined();
	});

	test("poll reports running for non-terminal status", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-2" })],
			[/\/v1\/videos\/vid-2$/, () => Response.json({ status: "in_progress" })],
		]);
		const rec = recorder();
		const adapter = new H3Adapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		expect((await adapter.poll(handle)).status).toBe("running");
	});

	test("preflight rejects when health is not ok", async () => {
		const fetchImpl = fakeFetch([[/\/health$/, () => new Response("bad", { status: 503 })]]);
		const adapter = new H3Adapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		await expect(adapter.preflight()).rejects.toThrow();
	});

	test("collect releases the session", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-3" })],
			[/\/v1\/videos\/vid-3\/content$/, () => new Response(new Uint8Array([1]))],
		]);
		const adapter = new H3Adapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		await adapter.collect(handle);
		await expect(adapter.poll(handle)).rejects.toThrow();
	});

	test("marks the output lost and fails collect when the atomic write fails", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-4" })],
			[/\/v1\/videos\/vid-4\/content$/, () => new Response(new Uint8Array([1, 2]))],
		]);
		writeFailure = fileSystemError("disk full", "ENOSPC");
		const rec = recorder();
		const adapter = new H3Adapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		expect(rec.recorded.map((entry) => entry.state)).toEqual(["copying", "lost"]);
		expect(rec.recorded.every((entry) => entry.persistentPath === null)).toBe(true);
	});

	test("propagates a non-filesystem error instead of mislabeling it as a write failure", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-5" })],
			[/\/v1\/videos\/vid-5\/content$/, () => new Response(new Uint8Array([1]))],
		]);
		writeFailure = new TypeError("programming bug");
		const rec = recorder();
		const adapter = new H3Adapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TypeError);
		expect(rec.recorded.map((entry) => entry.state)).toEqual(["copying"]);
	});

	test("marks the output lost when the directory fsync fails", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-6" })],
			[/\/v1\/videos\/vid-6\/content$/, () => new Response(new Uint8Array([1]))],
		]);
		directorySyncFailure = fileSystemError("directory sync unsupported", "EINVAL");
		const rec = recorder();
		const adapter = new H3Adapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		expect(rec.recorded.map((entry) => entry.state)).toEqual(["copying", "lost"]);
	});

	test("marks the output lost when the explicit temp-file fsync fails", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-7" })],
			[/\/v1\/videos\/vid-7\/content$/, () => new Response(new Uint8Array([1]))],
		]);
		fileSyncFailure = fileSystemError("file sync failed", "EIO");
		const rec = recorder();
		const adapter = new H3Adapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		expect(rec.recorded.map((entry) => entry.state)).toEqual(["copying", "lost"]);
	});

	test("resumes an existing remote handle", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos\/vid-9$/, () => Response.json({ status: "completed" })],
		]);
		const adapter = new H3Adapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		const job = makeJob({ remoteId: "vid-9" });
		const handle = adapter.resume(job, makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a handle");
		expect(handle).toEqual({ jobId: job.id, model: "h3", remoteId: "vid-9" });
		expect((await adapter.poll(handle)).status).toBe("completed");
	});

	test("cannot resume without a remote handle", () => {
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fakeFetch([]),
		});
		expect(adapter.resume(makeJob(), makeCtx(fakeFetch([])))).toBeNull();
	});

	test("reads the base URL from its provider on every call", async () => {
		const captured: Captured[] = [];
		let origin = "http://a";
		const fetchImpl = fakeFetch([[/\/health$/, () => new Response("ok")]], captured);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: () => origin,
			fetch: fetchImpl,
		});
		await adapter.preflight();
		origin = "http://b";
		await adapter.preflight();
		expect(captured.map((entry) => entry.url)).toEqual(["http://a/health", "http://b/health"]);
	});
});

describe("h3 duration bounds", () => {
	test("clamps both duration shapes to the server's 4-15 s range", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-d" })]],
			captured,
		);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const job = makeJob({
			params: {
				prompt: "hello",
				seconds: 362 / 24,
				target: { short_edge: 768, aspect_ratio: "auto", duration_seconds: 2 },
			},
		});
		await adapter.submit(job, makeCtx(fetchImpl));

		const submitCapture = captured[0];
		if (submitCapture === undefined) throw new Error("no submit captured");
		const body = requireRecord(JSON.parse(String(submitCapture.body)), "submit body");
		expect(body.seconds).toBe(15);
		const target = requireRecord(body.target, "target");
		expect(target.duration_seconds).toBe(4);
		expect(target.short_edge).toBe(768);
		expect(target.aspect_ratio).toBe("auto");
	});

	test("clamps either duration shape when it is the only one supplied", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-d" })]],
			captured,
		);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await adapter.submit(makeJob({ params: { prompt: "top", seconds: 20 } }), makeCtx(fetchImpl));
		await adapter.submit(
			makeJob({ id: "job-2", params: { prompt: "nested", target: { duration_seconds: 1 } } }),
			makeCtx(fetchImpl),
		);

		const topCapture = captured[0];
		const nestedCapture = captured[1];
		if (topCapture === undefined || nestedCapture === undefined) throw new Error("missing submit");
		const top = requireRecord(JSON.parse(String(topCapture.body)), "top body");
		expect(top.seconds).toBe(15);
		expect(top.target).toBeUndefined();
		const nested = requireRecord(JSON.parse(String(nestedCapture.body)), "nested body");
		expect(nested.seconds).toBeUndefined();
		expect(requireRecord(nested.target, "nested target").duration_seconds).toBe(4);
	});

	test("leaves an in-range duration unchanged", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-d" })]],
			captured,
		);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await adapter.submit(
			makeJob({ params: { prompt: "p", seconds: 5, target: { duration_seconds: 5 } } }),
			makeCtx(fetchImpl),
		);
		const submitCapture = captured[0];
		if (submitCapture === undefined) throw new Error("no submit captured");
		const body = requireRecord(JSON.parse(String(submitCapture.body)), "submit body");
		expect(body.seconds).toBe(5);
		expect(requireRecord(body.target, "target").duration_seconds).toBe(5);
	});

	test("clamps negative and zero durations up to the minimum", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-d" })]],
			captured,
		);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await adapter.submit(
			makeJob({ params: { prompt: "negative", seconds: -5 } }),
			makeCtx(fetchImpl),
		);
		await adapter.submit(
			makeJob({ id: "job-2", params: { prompt: "zero", target: { duration_seconds: 0 } } }),
			makeCtx(fetchImpl),
		);

		const negativeCapture = captured[0];
		const zeroCapture = captured[1];
		if (negativeCapture === undefined || zeroCapture === undefined) throw new Error("missing submit");
		const negative = requireRecord(JSON.parse(String(negativeCapture.body)), "negative body");
		expect(negative.seconds).toBe(4);
		const zero = requireRecord(JSON.parse(String(zeroCapture.body)), "zero body");
		expect(requireRecord(zero.target, "zero target").duration_seconds).toBe(4);
	});

	test("rejects non-finite and string durations instead of forwarding them", async () => {
		const invalid: Array<{ description: string; params: Record<string, unknown> }> = [
			{ description: "NaN seconds", params: { seconds: Number.NaN } },
			{ description: "Infinity seconds", params: { seconds: Number.POSITIVE_INFINITY } },
			{ description: "string seconds", params: { seconds: "5" } },
			{ description: "NaN target duration", params: { target: { duration_seconds: Number.NaN } } },
			{
				description: "Infinity target duration",
				params: { target: { duration_seconds: Number.NEGATIVE_INFINITY } },
			},
			{
				description: "string target duration",
				params: { target: { duration_seconds: "5" } },
			},
		];
		for (const entry of invalid) {
			const captured: Captured[] = [];
			const fetchImpl = fakeFetch(
				[[/\/v1\/videos$/, () => Response.json({ id: "vid-d" })]],
				captured,
			);
			const adapter = new H3Adapter({
				recorder: recorder().recorder,
				baseUrl: "http://x",
				fetch: fetchImpl,
			});
			const error: unknown = await adapter
				.submit(makeJob({ params: { prompt: entry.description, ...entry.params } }), makeCtx(fetchImpl))
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AdapterError);
			if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
			expect(error.message).toContain("finite number");
			expect(captured).toHaveLength(0);
		}
	});
});

describe("qwen adapter (synchronous)", () => {
	test("submit decodes inline base64 and collect writes it", async () => {
		const payload = btoa("hello-image");
		const fetchImpl = fakeFetch([
			[/\/health$/, () => new Response("ok")],
			[/\/v1\/images\/generations$/, () => Response.json({ data: [{ b64_json: payload }] })],
		]);
		const rec = recorder();
		const adapter = new QwenAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const ctx = makeCtx(fetchImpl);
		const job = makeJob({ model: "qwen", kind: "t2i" });
		const handle = await adapter.submit(job, ctx);
		expect(handle.remoteId).toBeNull();
		expect((await adapter.poll(handle)).status).toBe("completed");
		const outputs = await adapter.collect(handle);
		expect(outputs[0]?.mime).toBe("image/png");
		expect(new TextDecoder().decode(storedBytes(join(OUTPUTS_DIR, "job-1.png")))).toBe("hello-image");
	});

	test("cancel aborts and releases the session", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/images\/generations$/, () => Response.json({ data: [{ b64_json: btoa("x") }] })],
		]);
		const adapter = new QwenAdapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(makeJob({ model: "qwen" }), makeCtx(fetchImpl));
		await adapter.cancel(handle);
		await expect(adapter.poll(handle)).rejects.toThrow();
	});

	test("cannot resume a synchronous request", () => {
		const adapter = new QwenAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fakeFetch([]),
		});
		expect(adapter.resume(makeJob({ model: "qwen", remoteId: null }), makeCtx(fakeFetch([])))).toBeNull();
	});
});

describe("comfy adapter (workflow)", () => {
	test("submit, poll via history, and collect view outputs", async () => {
		const fetchImpl = fakeFetch([
			[/\/system_stats$/, () => new Response("{}")],
			[/\/prompt$/, () => Response.json({ prompt_id: "p1" })],
			[
				/\/history\/p1$/,
				() =>
					Response.json({
						p1: {
							outputs: { "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] } },
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[
				/\/view\?/,
				() => new Response(new Uint8Array([9, 8, 7]), { headers: { "content-type": "image/png" } }),
			],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		await adapter.preflight();
		const ctx = makeCtx(fetchImpl);
		const job = makeJob({ model: "comfy", kind: "workflow-1", params: { graph: { "1": {} } } });
		const handle = await adapter.submit(job, ctx);
		expect(handle.remoteId).toBe("p1");
		expect((await adapter.poll(handle)).status).toBe("completed");
		const outputs = await adapter.collect(handle);
		expect(outputs).toHaveLength(1);
		const recorded = rec.recorded[0];
		if (recorded === undefined) throw new Error("no output recorded");
		expect(recorded.filename).toMatch(/^[0-9a-f_]+$/);
		expect(storedBytes(join(OUTPUTS_DIR, recorded.filename)).length).toBe(3);
	});

	test("keeps same-named files from different subfolders and types distinct", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-collision" })],
			[
				/\/history\/p-collision$/,
				() =>
					Response.json({
						"p-collision": {
							outputs: {
								"9": {
									images: [
										{ filename: "out.png", subfolder: "first", type: "output" },
										{ filename: "out.png", subfolder: "second", type: "output" },
										{ filename: "out.png", subfolder: "second", type: "temp" },
									],
								},
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[/\/view\?/, () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } })],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		const outputs = await adapter.collect(handle);

		expect(outputs).toHaveLength(3);
		expect(new Set(rec.recorded.map((entry) => entry.filename)).size).toBe(3);
	});

	test("ignores animated, text, and 3d metadata while collecting real image outputs", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-meta" })],
			[
				/\/history\/p-meta$/,
				() =>
					Response.json({
						"p-meta": {
							outputs: {
								"9": {
									images: [{ filename: "frame.png", subfolder: "", type: "output" }],
									animated: [true],
									text: ["preview caption"],
									"3d": [{ camera: "perspective", fov: 45 }],
									camera_info: [{ matrix: [1, 0, 0] }],
								},
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[/\/view\?/, () => new Response(new Uint8Array([4]), { headers: { "content-type": "image/png" } })],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		const outputs = await adapter.collect(handle);

		expect(outputs).toHaveLength(1);
		expect(rec.recorded.filter((entry) => entry.state === "available")).toHaveLength(1);
		expect(rec.recorded.find((entry) => entry.state === "available")?.mime).toBe("image/png");
	});

	test("collects a file descriptor under an unexpected key based on its filename content", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-unknown-file" })],
			[
				/\/history\/p-unknown-file$/,
				() =>
					Response.json({
						"p-unknown-file": {
							outputs: {
								"9": { pointclouds: [{ filename: "cloud.ply", subfolder: "d", type: "output" }] },
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[/\/view\?/, () => new Response(new Uint8Array([5]), { headers: { "content-type": "application/octet-stream" } })],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		const outputs = await adapter.collect(handle);

		expect(outputs).toHaveLength(1);
		expect(rec.recorded[0]?.filename.length).toBeGreaterThan(0);
	});

	test("keeps slash and underscore subfolder encodings distinct", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-slash" })],
			[
				/\/history\/p-slash$/,
				() =>
					Response.json({
						"p-slash": {
							outputs: {
								"9": {
									images: [
										{ filename: "same.png", subfolder: "a/b", type: "output" },
										{ filename: "same.png", subfolder: "a_2Fb", type: "output" },
									],
								},
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[/\/view\?/, () => new Response(new Uint8Array([6]), { headers: { "content-type": "image/png" } })],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		const outputs = await adapter.collect(handle);

		expect(outputs).toHaveLength(2);
		expect(new Set(rec.recorded.map((entry) => entry.filename)).size).toBe(2);
	});

	test("bounds a very long descriptor filename without colliding or failing", async () => {
		const longName = `${"a".repeat(300)}.png`;
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-long" })],
			[
				/\/history\/p-long$/,
				() =>
					Response.json({
						"p-long": {
							outputs: {
								"9": {
									images: [{ filename: longName, subfolder: "long", type: "output" }],
								},
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
			[/\/view\?/, () => new Response(new Uint8Array([7]), { headers: { "content-type": "image/png" } })],
		]);
		const rec = recorder();
		const adapter = new ComfyAdapter({ recorder: rec.recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		const outputs = await adapter.collect(handle);

		expect(outputs).toHaveLength(1);
		const recorded = rec.recorded[0];
		if (recorded === undefined) throw new Error("no output recorded");
		expect(recorded.filename).toMatch(/^[0-9a-f]{64}$/);
		expect(recorded.filename.length).toBeLessThanOrEqual(180);
		const worstCaseTemporaryName = `.${recorded.filename}.${process.pid}.999999.tmp`;
		expect(worstCaseTemporaryName.length).toBeLessThan(255);
	});

	test("fails collect when ComfyUI reports no outputs", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-empty" })],
			[
				/\/history\/p-empty$/,
				() =>
					Response.json({
						"p-empty": { outputs: {}, status: { completed: true, status_str: "success" } },
					}),
			],
		]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);

		await expect(adapter.collect(handle)).rejects.toThrow(/produced no outputs/);
	});

	test("poll reports running until the prompt appears in history", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p2" })],
			[/\/history\/p2$/, () => Response.json({})],
		]);
		const adapter = new ComfyAdapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);
		expect((await adapter.poll(handle)).status).toBe("running");
	});

	test("submit requires a graph", async () => {
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fakeFetch([]),
		});
		await expect(
			adapter.submit(makeJob({ model: "comfy", params: {} }), makeCtx(fakeFetch([]))),
		).rejects.toThrow();
	});

	test("resumes an existing prompt id", async () => {
		const fetchImpl = fakeFetch([
			[
				/\/history\/p9$/,
				() => Response.json({ p9: { outputs: {}, status: { completed: true, status_str: "success" } } }),
			],
		]);
		const adapter = new ComfyAdapter({ recorder: recorder().recorder, baseUrl: "http://x", fetch: fetchImpl });
		const job = makeJob({ model: "comfy", remoteId: "p9" });
		const handle = adapter.resume(job, makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a handle");
		expect(handle).toEqual({ jobId: job.id, model: "comfy", remoteId: "p9" });
		expect((await adapter.poll(handle)).status).toBe("completed");
	});
});

describe("malformed adapter responses", () => {
	test("h3 submit rejects when the id is missing", async () => {
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => Response.json({ notId: true })]]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await expect(adapter.submit(makeJob(), makeCtx(fetchImpl))).rejects.toThrow("missing id");
	});

	test("h3 poll treats a non-object body as running", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => Response.json({ id: "vid-x" })],
			[/\/v1\/videos\/vid-x$/, () => Response.json([1, 2, 3])],
		]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(makeJob(), makeCtx(fetchImpl));
		expect((await adapter.poll(handle)).status).toBe("running");
	});

	test("qwen submit rejects when data[0].b64_json is missing", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/images\/generations$/, () => Response.json({ data: [{}] })],
		]);
		const adapter = new QwenAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await expect(adapter.submit(makeJob({ model: "qwen" }), makeCtx(fetchImpl))).rejects.toThrow(
			"b64_json",
		);
	});

	test("comfy submit rejects when prompt_id is missing", async () => {
		const fetchImpl = fakeFetch([[/\/prompt$/, () => Response.json({})]]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		await expect(
			adapter.submit(makeJob({ model: "comfy", params: { graph: {} } }), makeCtx(fetchImpl)),
		).rejects.toThrow("prompt_id");
	});

	test("comfy collect rejects a malformed output descriptor instead of silently skipping it", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p3" })],
			[
				/\/history\/p3$/,
				() => Response.json({ p3: { outputs: { "9": { images: [{ filename: 5 }] } } } }),
			],
		]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);
		await expect(adapter.collect(handle)).rejects.toThrow(/images/);
	});

	test("comfy collect rejects a mixed descriptor list containing a malformed entry", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p-unknown" })],
			[
				/\/history\/p-unknown$/,
				() =>
					Response.json({
						"p-unknown": {
							outputs: {
								"9": {
									pointclouds: [
										{ filename: "cloud.ply" },
										{ filename: 7 },
									],
								},
							},
							status: { completed: true, status_str: "success" },
						},
					}),
			],
		]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);
		await expect(adapter.collect(handle)).rejects.toThrow(/pointclouds/);
	});

	test("comfy poll treats a non-object history entry as still running", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p4" })],
			[/\/history\/p4$/, () => Response.json({ p4: "nope" })],
		]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);
		expect((await adapter.poll(handle)).status).toBe("running");
	});

	test("h3 submit turns malformed JSON into a terminal AdapterError", async () => {
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos$/,
				() =>
					new Response("{not json", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			],
		]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(false);
		expect(error.message).toContain("malformed JSON");
	});

	test("h3 submit classifies a response body read failure as retryable", async () => {
		class BodyReadFailureResponse extends Response {
			override json = async (): Promise<unknown> => {
				throw new TypeError("connection reset");
			};
		}
		const fetchImpl = fakeFetch([
			[/\/v1\/videos$/, () => new BodyReadFailureResponse("ignored")],
		]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
		expect(error.message).toContain("response read failed");
	});

	test("h3 submit classifies a non-2xx response from its status", async () => {
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response("", { status: 503 })]]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(503);
		expect(error.retryable).toBe(true);
	});

	test("qwen submit turns malformed JSON into a terminal AdapterError", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/images\/generations$/, () => new Response("not json", { status: 200 })],
		]);
		const adapter = new QwenAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob({ model: "qwen" }), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(false);
		expect(error.message).toContain("malformed JSON");
	});

	test("comfy submit classifies a non-2xx response from its status", async () => {
		const fetchImpl = fakeFetch([[/\/prompt$/, () => new Response("", { status: 422 })]]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob({ model: "comfy", params: { graph: {} } }), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(422);
		expect(error.retryable).toBe(false);
	});

	test("comfy history turns malformed JSON into a terminal AdapterError", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "p5" })],
			[/\/history\/p5$/, () => new Response("not json", { status: 200 })],
		]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const handle = await adapter.submit(
			makeJob({ model: "comfy", params: { graph: {} } }),
			makeCtx(fetchImpl),
		);
		const error: unknown = await adapter.poll(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(false);
		expect(error.message).toContain("malformed JSON");
	});

	test("preflight failures are typed and classified for every adapter", async () => {
		const h3Fetch = fakeFetch([[/\/health$/, () => new Response("", { status: 503 })]]);
		const h3 = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: h3Fetch,
		});
		const h3Error: unknown = await h3.preflight().catch((caught: unknown) => caught);
		expect(h3Error).toBeInstanceOf(AdapterError);
		if (!(h3Error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(h3Error.retryable).toBe(true);

		const qwenFetch = fakeFetch([[/\/health$/, () => new Response("", { status: 401 })]]);
		const qwen = new QwenAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: qwenFetch,
		});
		const qwenError: unknown = await qwen.preflight().catch((caught: unknown) => caught);
		expect(qwenError).toBeInstanceOf(AdapterError);
		if (!(qwenError instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(qwenError.retryable).toBe(false);

		const comfyFetch = fakeFetch([[/\/system_stats$/, () => new Response("", { status: 500 })]]);
		const comfy = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: comfyFetch,
		});
		const comfyError: unknown = await comfy.preflight().catch((caught: unknown) => caught);
		expect(comfyError).toBeInstanceOf(AdapterError);
		if (!(comfyError instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(comfyError.retryable).toBe(true);
	});

	test("request failures surface as a retryable AdapterError", async () => {
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos$/,
				() => {
					throw new TypeError("network down");
				},
			],
		]);
		const adapter = new H3Adapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
	});
});

describe("adapter error classification", () => {
	test("marks 5xx and 429 retryable and 4xx terminal", () => {
		expect(adapterError("x", 503).retryable).toBe(true);
		expect(adapterError("x", 429).retryable).toBe(true);
		expect(adapterError("x", 408).retryable).toBe(true);
		expect(adapterError("x", 422).retryable).toBe(false);
		expect(adapterError("x", 400).retryable).toBe(false);
	});

	test("treats unknown errors as retryable and typed errors by their flag", () => {
		expect(isRetryableError(new Error("network"))).toBe(true);
		expect(isRetryableError(new AdapterError("terminal"))).toBe(false);
		expect(isRetryableError(new AdapterError("retry", { retryable: true }))).toBe(true);
	});
});
