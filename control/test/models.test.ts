import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

const writtenFiles = new Map<string, Uint8Array>();
mock.module("node:fs/promises", () => ({
	mkdir: async (_path: string): Promise<void> => {},
	writeFile: async (path: string, data: Uint8Array): Promise<void> => {
		writtenFiles.set(path, data);
	},
}));

import { ComfyAdapter } from "../src/models/comfy.ts";
import { H3Adapter } from "../src/models/h3.ts";
import { QwenAdapter } from "../src/models/qwen.ts";
import type { OutputRecordInput, OutputRecorder } from "../src/models/support.ts";
import { AdapterError, adapterError, isRetryableError } from "../src/models/support.ts";
import type { AdapterContext, Job, OutputRef } from "../src/types.ts";
import { defineFetch, requestUrl, requireRecord, requireString } from "./fakes.ts";

const OUTPUTS_DIR = "/control-test/outputs";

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
		expect(rec.recorded[0]?.filename).toBe("job-1-out.png");
		expect(storedBytes(join(OUTPUTS_DIR, "job-1-out.png")).length).toBe(3);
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

	test("comfy collect ignores malformed output descriptors", async () => {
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
		expect(await adapter.collect(handle)).toHaveLength(0);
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
