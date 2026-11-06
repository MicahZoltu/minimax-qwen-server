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
		model: "comfy",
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

	test("comfy poll and collect surface a failed history entry without outputs", async () => {
		const fetchImpl = fakeFetch([
			[/\/prompt$/, () => Response.json({ prompt_id: "pf" })],
			[
				/\/history\/pf$/,
				() => Response.json({ pf: { status: { completed: false, status_str: "error" } } }),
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
		expect((await adapter.poll(handle)).status).toBe("failed");

		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.message).toContain("reported error");
		expect(error.message).not.toContain("outputs");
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

	test("comfy preflight failures are typed and classified", async () => {
		const fetchImpl = fakeFetch([[/\/system_stats$/, () => new Response("", { status: 500 })]]);
		const adapter = new ComfyAdapter({
			recorder: recorder().recorder,
			baseUrl: "http://x",
			fetch: fetchImpl,
		});
		const error: unknown = await adapter.preflight().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
	});

	test("request failures surface as a retryable AdapterError", async () => {
		const fetchImpl = fakeFetch([
			[
				/\/prompt$/,
				() => {
					throw new TypeError("network down");
				},
			],
		]);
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
