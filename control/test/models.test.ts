import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readBoundedBody, type ReadDeadline } from "../src/bounded-body.ts";
import { MAX_MEDIA_BYTES } from "../src/constants.ts";
import { Logger } from "../src/logger.ts";
import type { OutputRecordInput, OutputRecorder, OutputWriter } from "../src/models/support.ts";
import {
	AdapterError,
	MAX_ENGINE_RESPONSE_EXCERPT_CHARS,
	adapterError,
	engineExcerptDeadline,
	isRetryableError,
} from "../src/models/support.ts";
import { TelaAdapter, createTelaHealthProbe, type StagedInputReader } from "../src/models/tela.ts";
import { parseTelaRequest } from "../src/tela-request.ts";
import type { AdapterContext, Job, OutputRef } from "../src/types.ts";
import { defineFetch, requestUrl, requireRecord } from "./fakes.ts";
import { MockTela } from "./mock-tela.ts";

const OUTPUTS_DIR = "/control-test/outputs";
const API_KEY = "tela-secret-key";
const silentLog = new Logger("error", () => {}, null);

// No test waits out the engine refusal excerpt bound: the deadline is measured on a still clock, so it passes only when a test hands the adapter a deadline already due at that instant.
const excerptDeadlineNotDue: () => ReadDeadline = () => engineExcerptDeadline(() => 0);
const excerptDeadlineDue: () => ReadDeadline = () => ({ at: 0, now: () => 0 });

const writtenFiles = new Map<string, Uint8Array>();
const stagedFiles = new Map<string, Uint8Array>();

// The adapter reaches the filesystem only through the leaves it is given, so the test supplies in-memory ones instead of mocking a module.
const stagedInputFiles: StagedInputReader = {
	readFile: async (path) => {
		const bytes = stagedFiles.get(path);
		if (bytes === undefined) {
			throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: "ENOENT" });
		}
		return bytes;
	},
};

const outputWriter: OutputWriter = async (dir, filename, bytes) => {
	const path = join(dir, filename);
	writtenFiles.set(path, bytes);
	return { kind: "written", path };
};

beforeEach(() => {
	writtenFiles.clear();
	stagedFiles.clear();
});

interface Captured {
	method: string;
	url: string;
	body: RequestInit["body"];
	headers: Headers;
}

type Route = [RegExp, (url: string, init: RequestInit | undefined) => Response];

function fakeFetch(routes: Route[], captured: Captured[] = []): typeof fetch {
	return defineFetch(async (input, init) => {
		const url = requestUrl(input);
		captured.push({
			method: init?.method ?? "GET",
			url,
			body: init?.body,
			headers: new Headers(init?.headers),
		});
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
		outputsDir: OUTPUTS_DIR,
		fetch: fetchImpl,
		now: () => "2026-01-01T00:00:00.000Z",
		signal: new AbortController().signal,
	};
}

function makeJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "job-1",
		ownerUserId: 7,
		model: "tela",
		kind: "t2va",
		status: "queued",
		position: 0,
		params: { request: { prompt: "hello" } },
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

function makeAdapter(
	fetchImpl: typeof fetch,
	overrides: {
		apiKey?: () => string | null;
		sleep?: (ms: number) => Promise<void>;
		logger?: Logger;
		stagedFiles?: StagedInputReader;
		excerptReadDeadline?: () => ReadDeadline;
	} = {},
): TelaAdapter {
	return new TelaAdapter({
		recorder: recorder().recorder,
		baseUrl: () => "http://x",
		apiKey: overrides.apiKey ?? (() => API_KEY),
		fetch: fetchImpl,
		sleep: overrides.sleep ?? (async () => {}),
		inputsDir: "/staged",
		stagedFiles: overrides.stagedFiles ?? stagedInputFiles,
		excerptReadDeadline: overrides.excerptReadDeadline ?? excerptDeadlineNotDue,
		writeOutput: outputWriter,
		logger: overrides.logger ?? silentLog,
	});
}

describe("tela adapter", () => {
	test("submits, polls queued to in_progress to completed, and collects an mp4", async () => {
		const tela = new MockTela({ statuses: ["queued", "in_progress", "completed"], apiKey: API_KEY });
		const rec = recorder();
		const adapter = new TelaAdapter({
			recorder: rec.recorder,
			baseUrl: () => "http://x",
			apiKey: () => API_KEY,
			fetch: tela.fetch,
			sleep: async () => {},
			inputsDir: "/staged",
			stagedFiles: stagedInputFiles,
			excerptReadDeadline: excerptDeadlineNotDue,
			writeOutput: outputWriter,
			logger: silentLog,
		});

		await adapter.preflight();
		const handle = await adapter.submit(makeJob(), makeCtx(tela.fetch));
		expect(handle).toEqual({ jobId: "job-1", model: "tela", remoteId: "video-1" });

		const queued = await adapter.poll(handle);
		expect(queued.status).toBe("queued");
		expect(queued.current).toBe(0);
		const running = await adapter.poll(handle);
		expect(running.status).toBe("running");
		expect(running.current).toBe(50);
		expect(Number.isInteger(running.current)).toBe(true);
		const completed = await adapter.poll(handle);
		expect(completed.status).toBe("completed");
		expect(completed.current).toBe(100);

		const outputs = await adapter.collect(handle);
		expect(outputs).toHaveLength(1);
		expect(rec.recorded).toHaveLength(2);
		const recorded = rec.recorded.at(-1);
		if (recorded === undefined) throw new Error("no output recorded");
		expect(recorded.filename).toBe("job-1.mp4");
		expect(recorded.mime).toBe("video/mp4");
		expect(recorded.state).toBe("available");
		expect(storedBytes(join(OUTPUTS_DIR, "job-1.mp4"))).toEqual(new TextEncoder().encode("mock-mp4"));

		const post = tela.requests.find((entry) => entry.method === "POST");
		expect(post?.path).toBe("/v1/videos");
		expect(post?.authorization).toBe(`Bearer ${API_KEY}`);
		expect(post?.body).toEqual({ prompt: "hello" });
	});

	test("sends the json body as a string with a bearer token", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		await adapter.submit(makeJob(), makeCtx(fetchImpl));
		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(typeof post.body).toBe("string");
		expect(JSON.parse(String(post.body))).toEqual({ prompt: "hello" });
		expect(post.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
		expect(post.headers.get("content-type")).toBe("application/json");
	});

	test("injects staged inputs into the request body as data URIs", async () => {
		stagedFiles.set("/staged/first", new Uint8Array([1, 2, 3]));
		stagedFiles.set("/staged/last", new Uint8Array([4, 5]));
		stagedFiles.set("/staged/ref-a", new Uint8Array([6]));
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: { prompt: "x" },
				inputs: [
					{ index: 0, position: null, ref: "first", mime: "image/png", target: "first_frame", ownerUserId: 7 },
					{ index: 1, position: null, ref: "last", mime: "image/jpeg", target: "last_frame", ownerUserId: 7 },
					{ index: 2, position: 0, ref: "ref-a", mime: "image/png", target: "refs", ownerUserId: 7 },
				],
			},
		});
		await adapter.submit(job, makeCtx(fetchImpl));
		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(JSON.parse(String(post.body))).toEqual({
			prompt: "x",
			first_frame: "data:image/png;base64,AQID",
			last_frame: "data:image/jpeg;base64,BAU=",
			refs: ["data:image/png;base64,Bg=="],
		});
	});

	test("passes the prompt through verbatim alongside a staged input", async () => {
		stagedFiles.set("/staged/single", new Uint8Array([1]));
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: { prompt: "tela-staged:0" },
				inputs: [{ index: 0, position: null, ref: "single", mime: "image/png", target: "first_frame", ownerUserId: 7 }],
			},
		});
		await adapter.submit(job, makeCtx(fetchImpl));
		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(JSON.parse(String(post.body))).toEqual({
			prompt: "tela-staged:0",
			first_frame: "data:image/png;base64,AQ==",
		});
	});

	test("reassembles a mixed refs array byte-identical to the submitted array", async () => {
		const stagedUri = `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`;
		const submittedRefs = ["https://example/x.png", stagedUri, { a: 1 }];
		const parsed = parseTelaRequest({ prompt: "x", refs: submittedRefs });
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		const draft = parsed.inputs[0];
		if (draft === undefined) throw new Error("expected one staged input");
		stagedFiles.set("/staged/ref-a", draft.bytes);
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: parsed.request,
				inputs: [
					{
						index: draft.index,
						position: draft.position,
						ref: "ref-a",
						mime: draft.mime,
						target: draft.target,
						ownerUserId: 7,
					},
				],
			},
		});

		await adapter.submit(job, makeCtx(fetchImpl));

		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		const sent = requireRecord(JSON.parse(String(post.body)), "submit body");
		expect(JSON.stringify(sent.refs)).toBe(JSON.stringify(submittedRefs));
	});

	test("reassembles two staged refs entries before a trailing pass-through value in order", async () => {
		const firstBytes = new Uint8Array([1, 2, 3]);
		const secondBytes = new Uint8Array([4, 5]);
		const firstUri = `data:image/png;base64,${Buffer.from(firstBytes).toString("base64")}`;
		const secondUri = `data:image/png;base64,${Buffer.from(secondBytes).toString("base64")}`;
		const submittedRefs = [firstUri, secondUri, "https://example/trailing.png"];
		const parsed = parseTelaRequest({ prompt: "x", refs: submittedRefs });
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		const [firstDraft, secondDraft] = parsed.inputs;
		if (firstDraft === undefined || secondDraft === undefined) throw new Error("expected two staged inputs");
		stagedFiles.set("/staged/ref-a", firstDraft.bytes);
		stagedFiles.set("/staged/ref-b", secondDraft.bytes);
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: parsed.request,
				inputs: [
					{
						index: firstDraft.index,
						position: firstDraft.position,
						ref: "ref-a",
						mime: firstDraft.mime,
						target: firstDraft.target,
						ownerUserId: 7,
					},
					{
						index: secondDraft.index,
						position: secondDraft.position,
						ref: "ref-b",
						mime: secondDraft.mime,
						target: secondDraft.target,
						ownerUserId: 7,
					},
				],
			},
		});

		await adapter.submit(job, makeCtx(fetchImpl));

		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		const sent = requireRecord(JSON.parse(String(post.body)), "submit body");
		expect(sent.refs).toEqual([firstUri, secondUri, "https://example/trailing.png"]);
	});

	test("reassembles a job row written before positions were recorded", async () => {
		stagedFiles.set("/staged/first", new Uint8Array([1]));
		stagedFiles.set("/staged/ref-a", new Uint8Array([2]));
		stagedFiles.set("/staged/ref-b", new Uint8Array([3]));
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: { prompt: "x" },
				inputs: [
					{ index: 0, ref: "first", mime: "image/png", target: "first_frame", ownerUserId: 7 },
					{ index: 1, ref: "ref-a", mime: "image/png", target: "refs", ownerUserId: 7 },
					{ index: 2, ref: "ref-b", mime: "image/jpeg", target: "refs", ownerUserId: 7 },
				],
			},
		});

		await adapter.submit(job, makeCtx(fetchImpl));

		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(JSON.parse(String(post.body))).toEqual({
			prompt: "x",
			first_frame: "data:image/png;base64,AQ==",
			refs: ["data:image/png;base64,Ag==", "data:image/jpeg;base64,Aw=="],
		});
	});

	test("restores a staged refs value that arrived as a bare data URI string", async () => {
		stagedFiles.set("/staged/only", new Uint8Array([1]));
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: { prompt: "x" },
				inputs: [{ index: 0, position: null, ref: "only", mime: "image/png", target: "refs", ownerUserId: 7 }],
			},
		});

		await adapter.submit(job, makeCtx(fetchImpl));

		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(JSON.parse(String(post.body))).toEqual({
			prompt: "x",
			refs: "data:image/png;base64,AQ==",
		});
	});

	test("clamps progress to an integer between 0 and 100", async () => {
		const responses = [
			{ status: "in_progress", progress: 42.7 },
			{ status: "completed", progress: 150 },
			{ status: "in_progress", progress: -3 },
		];
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-1$/,
				() => Response.json(responses.shift() ?? { status: "completed", progress: 100 }),
			],
		]);
		const adapter = makeAdapter(fetchImpl);
		const handle = adapter.resume(makeJob({ remoteId: "vid-1" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");

		const first = await adapter.poll(handle);
		expect(first.status).toBe("running");
		expect(first.current).toBe(42);
		expect(Number.isInteger(first.current)).toBe(true);

		const second = await adapter.poll(handle);
		expect(second.status).toBe("completed");
		expect(second.current).toBe(100);

		const third = await adapter.poll(handle);
		expect(third.current).toBe(0);
	});

	test("maps a failed render to a failed progress status", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos\/vid-2$/, () => Response.json({ status: "failed", progress: 25, error: { message: "boom" } })],
		]);
		const adapter = makeAdapter(fetchImpl);
		const handle = adapter.resume(makeJob({ remoteId: "vid-2" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");
		expect((await adapter.poll(handle)).status).toBe("failed");
	});

	test("retries a content 409 exactly three times before failing", async () => {
		let contentCalls = 0;
		const sleeps: number[] = [];
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-3\/content$/,
				() => {
					contentCalls += 1;
					return new Response("", { status: 409 });
				},
			],
		]);
		const adapter = makeAdapter(fetchImpl, {
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		const handle = adapter.resume(makeJob({ remoteId: "vid-3" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");

		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(409);
		expect(contentCalls).toBe(4);
		expect(sleeps).toEqual([1500, 1500, 1500]);
	});

	test("collects after a content 409 sequence", async () => {
		let contentCalls = 0;
		const sleeps: number[] = [];
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-4\/content$/,
				() => {
					contentCalls += 1;
					if (contentCalls <= 2) return new Response("", { status: 409 });
					return new Response(new Uint8Array([9, 8]), { headers: { "content-type": "video/mp4" } });
				},
			],
		]);
		const adapter = makeAdapter(fetchImpl, {
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		const handle = adapter.resume(makeJob({ remoteId: "vid-4" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");

		const outputs = await adapter.collect(handle);
		expect(outputs).toHaveLength(1);
		expect(contentCalls).toBe(3);
		expect(sleeps).toEqual([1500, 1500]);
	});

	test("stops a cancelled collect during the content retry delay instead of issuing another request", async () => {
		let contentCalls = 0;
		const controller = new AbortController();
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-7\/content$/,
				() => {
					contentCalls += 1;
					return new Response("", { status: 409 });
				},
			],
		]);
		const adapter = makeAdapter(fetchImpl, {
			sleep: async () => {
				controller.abort();
			},
		});
		const handle = adapter.resume(makeJob({ remoteId: "vid-7" }), {
			...makeCtx(fetchImpl),
			signal: controller.signal,
		});
		if (handle === null) throw new Error("expected a resumed handle");

		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AdapterError);
		expect(contentCalls).toBe(1);
	});

	test("stores only an allowlisted media type with the matching filename extension and falls back to video/mp4 for another engine header", async () => {
		for (const [header, stored, extension] of [
			["video/webm", "video/webm", ".webm"],
			["video/mp4; codecs=avc1", "video/mp4", ".mp4"],
			["text/html", "video/mp4", ".mp4"],
		] as const) {
			const fetchImpl = fakeFetch([
				[
					/\/v1\/videos\/vid-8\/content$/,
					() => new Response(new Uint8Array([9, 8]), { headers: { "content-type": header } }),
				],
			]);
			const rec = recorder();
			const adapter = new TelaAdapter({
				recorder: rec.recorder,
				baseUrl: () => "http://x",
				apiKey: () => API_KEY,
				fetch: fetchImpl,
				sleep: async () => {},
				inputsDir: "/staged",
				stagedFiles: stagedInputFiles,
				excerptReadDeadline: excerptDeadlineNotDue,
				writeOutput: outputWriter,
				logger: silentLog,
			});
			const handle = adapter.resume(makeJob({ remoteId: "vid-8" }), makeCtx(fetchImpl));
			if (handle === null) throw new Error("expected a resumed handle");

			await adapter.collect(handle);

			const recorded = rec.recorded.at(-1);
			expect(recorded?.mime).toBe(stored);
			expect(recorded?.filename).toBe(`job-1${extension}`);
		}
	});

	test("refuses to collect content over the media cap instead of storing it", async () => {
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-6\/content$/,
				() =>
					new Response(new Uint8Array(4), {
						headers: {
							"content-type": "video/mp4",
							"content-length": String(MAX_MEDIA_BYTES + 1),
						},
					}),
			],
		]);
		const rec = recorder();
		const adapter = new TelaAdapter({
			recorder: rec.recorder,
			baseUrl: () => "http://x",
			apiKey: () => API_KEY,
			fetch: fetchImpl,
			sleep: async () => {},
			inputsDir: "/staged",
			stagedFiles: stagedInputFiles,
			excerptReadDeadline: excerptDeadlineNotDue,
			writeOutput: outputWriter,
			logger: silentLog,
		});
		const handle = adapter.resume(makeJob({ remoteId: "vid-6" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");

		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(false);
		expect(error.message).toContain(`${MAX_MEDIA_BYTES / (1024 * 1024)} MiB`);
		expect(rec.recorded).toHaveLength(0);
		expect(writtenFiles.size).toBe(0);
	});

	test("keeps filesystem detail out of the job error when an output write fails", async () => {
		const lines: string[] = [];
		const fetchImpl = fakeFetch([
			[
				/\/v1\/videos\/vid-9\/content$/,
				() => new Response(new Uint8Array([1, 2]), { headers: { "content-type": "video/mp4" } }),
			],
		]);
		const rec = recorder();
		const writeOutput: OutputWriter = async () => ({
			kind: "failed",
			description: "Error: EACCES: permission denied, open '/var/lib/control/outputs/job-1.mp4'",
		});
		const adapter = new TelaAdapter({
			recorder: rec.recorder,
			baseUrl: () => "http://x",
			apiKey: () => API_KEY,
			fetch: fetchImpl,
			sleep: async () => {},
			inputsDir: "/staged",
			stagedFiles: stagedInputFiles,
			excerptReadDeadline: excerptDeadlineNotDue,
			writeOutput,
			logger: new Logger("warn", (line) => lines.push(line), null),
		});
		const handle = adapter.resume(makeJob({ remoteId: "vid-9" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");

		const error: unknown = await adapter.collect(handle).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.message).toContain("job-1.mp4");
		expect(error.message).not.toContain("/var/lib/control");
		expect(lines.some((line) => line.includes("/var/lib/control/outputs/job-1.mp4"))).toBe(true);
		expect(rec.recorded.at(-1)?.state).toBe("lost");
	});

	test("cancel sends DELETE and treats a 409 as accepted", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos\/vid-5$/, () => new Response("", { status: 409 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const handle = adapter.resume(makeJob({ remoteId: "vid-5" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a resumed handle");
		await adapter.cancel(handle);
		const call = captured[0];
		if (call === undefined) throw new Error("expected a cancel request");
		expect(call.method).toBe("DELETE");
		expect(call.url).toBe("http://x/v1/videos/vid-5");
	});

	test("logs when cancel has no session for the job", async () => {
		const warnings: string[] = [];
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch([], captured);
		const adapter = makeAdapter(fetchImpl, {
			logger: new Logger("warn", (line) => warnings.push(line), null),
		});
		await adapter.cancel({ jobId: "missing", model: "tela", remoteId: "vid-x" });
		expect(warnings.join("")).toContain("no session");
		expect(captured).toEqual([]);
	});

	test("logs when cancel lands before submit learns the video id", async () => {
		const warnings: string[] = [];
		const captured: Captured[] = [];
		let resolveSubmit: (res: Response) => void = () => {};
		const submitGate = new Promise<Response>((resolve) => {
			resolveSubmit = resolve;
		});
		const fetchImpl = defineFetch(async (input, init) => {
			const url = requestUrl(input);
			captured.push({
				method: init?.method ?? "GET",
				url,
				body: init?.body,
				headers: new Headers(init?.headers),
			});
			if (url.endsWith("/v1/videos")) return await submitGate;
			return new Response("not found", { status: 404 });
		});
		const adapter = makeAdapter(fetchImpl, {
			logger: new Logger("warn", (line) => warnings.push(line), null),
		});
		const submitted = adapter.submit(makeJob(), makeCtx(fetchImpl));
		for (let i = 0; i < 100 && captured.length === 0; i += 1) await Promise.resolve();
		if (captured.length === 0) throw new Error("expected the submit request to be in flight");

		await adapter.cancel({ jobId: "job-1", model: "tela", remoteId: null });

		expect(warnings.join("")).toContain("no video id");
		expect(captured.some((call) => call.method === "DELETE")).toBe(false);
		resolveSubmit(Response.json({ id: "video-1" }, { status: 202 }));
		await submitted;
	});

	test("resumes an existing remote id and rejects an invalid one", async () => {
		const fetchImpl = fakeFetch([
			[/\/v1\/videos\/p9$/, () => Response.json({ status: "completed", progress: 100 })],
		]);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({ remoteId: "p9" });
		const handle = adapter.resume(job, makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a handle");
		expect(handle).toEqual({ jobId: job.id, model: "tela", remoteId: "p9" });
		expect((await adapter.poll(handle)).status).toBe("completed");
		expect(adapter.resume(makeJob({ remoteId: "../bad" }), makeCtx(fetchImpl))).toBeNull();
	});

	test("releases a session so later polls see an unknown session", async () => {
		const fetchImpl = fakeFetch([]);
		const adapter = makeAdapter(fetchImpl);
		const handle = adapter.resume(makeJob({ remoteId: "p9" }), makeCtx(fetchImpl));
		if (handle === null) throw new Error("expected a handle");
		adapter.release(handle);
		// A poll for a handle the adapter no longer holds is a caller defect rather than a classified engine failure, so the rejection is a plain Error and not an AdapterError a caller would retry or report as the engine's.
		const failure: unknown = await adapter.poll(handle).catch((caught: unknown) => caught);
		expect(failure).toBeInstanceOf(Error);
		expect(failure).not.toBeInstanceOf(AdapterError);
	});
});

describe("malformed tela responses", () => {
	test("submit rejects a missing or invalid video id", async () => {
		for (const body of [{}, { id: "bad id!" }, { id: "" }, { id: "a".repeat(65) }]) {
			const fetchImpl = fakeFetch([
				[/\/v1\/videos$/, () => Response.json(body, { status: 202 })],
			]);
			const adapter = makeAdapter(fetchImpl);
			await expect(adapter.submit(makeJob(), makeCtx(fetchImpl))).rejects.toThrow(AdapterError);
		}
	});

	test("submit requires a request object", async () => {
		const fetchImpl = fakeFetch([]);
		const adapter = makeAdapter(fetchImpl);
		await expect(
			adapter.submit(makeJob({ params: {} }), makeCtx(fetchImpl)),
		).rejects.toThrow(AdapterError);
	});

	test("submit rejects staged references that are not one file name, another owner's references, and unreadable staged files", async () => {
		const fetchImpl = fakeFetch([]);
		const adapter = makeAdapter(fetchImpl);
		stagedFiles.set("/staged/0.png", new Uint8Array([1]));
		for (const ref of ["../0.png", "../../etc/passwd", "nested/0.png", "/etc/passwd"]) {
			await expect(
				adapter.submit(
					makeJob({
						params: {
							request: { prompt: "x" },
							inputs: [{ index: 0, ref, mime: "image/png", target: "first_frame", ownerUserId: 7 }],
						},
					}),
					makeCtx(fetchImpl),
				),
			).rejects.toThrow(AdapterError);
		}
		await expect(
			adapter.submit(
				makeJob({
					params: {
						request: { prompt: "x" },
						inputs: [{ index: 0, ref: "0.png", mime: "image/png", target: "first_frame", ownerUserId: 8 }],
					},
				}),
				makeCtx(fetchImpl),
			),
		).rejects.toThrow(AdapterError);
		const unreadable: unknown = await adapter
			.submit(
				makeJob({
					params: {
						request: { prompt: "x" },
						inputs: [{ index: 0, ref: "missing", mime: "image/png", target: "first_frame", ownerUserId: 7 }],
					},
				}),
				makeCtx(fetchImpl),
			)
			.catch((caught: unknown) => caught);
		expect(unreadable).toBeInstanceOf(AdapterError);
		if (!(unreadable instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(unreadable.message).not.toContain("/staged/missing");
	});

	test("a staged-input reader failure that is not a filesystem error propagates", async () => {
		const fetchImpl = fakeFetch([]);
		const brokenReader: StagedInputReader = {
			readFile: async () => {
				throw new TypeError("the injected reader is broken");
			},
		};
		const adapter = makeAdapter(fetchImpl, { stagedFiles: brokenReader });
		const error: unknown = await adapter
			.submit(
				makeJob({
					params: {
						request: { prompt: "x" },
						inputs: [{ index: 0, ref: "0.png", mime: "image/png", target: "first_frame", ownerUserId: 7 }],
					},
				}),
				makeCtx(fetchImpl),
			)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TypeError);
	});

	test("submit classifies a non-2xx response from its status", async () => {
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response("", { status: 422 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(422);
		expect(error.retryable).toBe(false);
	});

	test("names the engine's words in a submit refusal", async () => {
		const tela = new MockTela({
			apiKey: API_KEY,
			submitResponse: {
				status: 400,
				body: JSON.stringify(
					{ error: { message: "prompt exceeds the engine limit", type: "invalid_request_error" } },
					null,
					2,
				),
			},
		});
		const adapter = makeAdapter(tela.fetch);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(tela.fetch))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(400);
		expect(error.retryable).toBe(false);
		expect(error.message).toContain("prompt exceeds the engine limit");
		expect(error.message).not.toContain("\n");
	});

	test("keeps a submit refusal with an empty body to its status", async () => {
		const tela = new MockTela({ apiKey: API_KEY, submitResponse: { status: 400, body: "" } });
		const adapter = makeAdapter(tela.fetch);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(tela.fetch))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(400);
		expect(error.retryable).toBe(false);
	});

	test("caps a long engine refusal excerpt", async () => {
		const body = `refused: ${"x".repeat(MAX_ENGINE_RESPONSE_EXCERPT_CHARS + 50)}`;
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(body, { status: 400 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.message).toContain(body.slice(0, MAX_ENGINE_RESPONSE_EXCERPT_CHARS));
		expect(error.message).not.toContain(body);
	});

	test("redacts a secret-shaped value from an engine refusal excerpt", async () => {
		const body = JSON.stringify({
			error: { message: "denied", authorization: "Bearer topsecretvalue" },
		});
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(body, { status: 400 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.message).toContain("denied");
		expect(error.message).not.toContain("topsecretvalue");
	});

	// The engine holds the key it was started with, so an engine error can carry it bare with nothing beside it naming it a secret.
	test("scrubs the deployment's own engine api key out of an engine refusal excerpt", async () => {
		const body = `rejected key ${API_KEY} for this request`;
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(body, { status: 400 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.message).toContain("rejected key");
		expect(error.message).not.toContain(API_KEY);
	});

	test("drops an engine refusal excerpt when the body exceeds the bounded read", async () => {
		const body = `excerpt-${"x".repeat(MAX_ENGINE_RESPONSE_EXCERPT_CHARS * 100)}`;
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(body, { status: 400 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		// A truncated excerpt would still carry the body's opening marker, so the marker's absence is what shows the excerpt was dropped rather than capped.
		expect(error.message).not.toContain("excerpt-");
	});

	test("keeps a refusal classified from its status when the body read fails", async () => {
		const broken = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(
					Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" }),
				);
			},
		});
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(broken, { status: 503 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(503);
		expect(error.retryable).toBe(true);
	});

	test("keeps a refusal classified from its status when the body read was aborted", async () => {
		const aborted = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new DOMException("The operation was aborted.", "AbortError"));
			},
		});
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(aborted, { status: 503 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(503);
	});

	test("propagates a programming error from a refusal body read", async () => {
		const broken = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new TypeError("body stream is locked"));
			},
		});
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(broken, { status: 503 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TypeError);
		expect(error instanceof TypeError ? error.message : "").toBe("body stream is locked");
	});

	test("abandons a stalled refusal body instead of holding the request", async () => {
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([123]));
			},
		});
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response(stalled, { status: 400 })]]);
		const adapter = makeAdapter(fetchImpl, { excerptReadDeadline: excerptDeadlineDue });
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(400);
		expect(error.retryable).toBe(false);
	});

	test("a 401 is a fatal AdapterError", async () => {
		const fetchImpl = fakeFetch([[/\/v1\/videos$/, () => new Response("", { status: 401 })]]);
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.status).toBe(401);
		expect(error.retryable).toBe(false);
	});

	test("a missing api key fails before the request as a retryable condition", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch([], captured);
		const adapter = makeAdapter(fetchImpl, { apiKey: () => null });
		const error: unknown = await adapter.submit(makeJob(), makeCtx(fetchImpl)).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
		expect(captured).toHaveLength(0);
	});

	test("poll rejects malformed JSON, unknown status, and invalid progress", async () => {
		const response = async (body: string, status = 200) => {
			const fetchImpl = fakeFetch([
				[/\/v1\/videos\/vid-1$/, () => new Response(body, { status })],
			]);
			const adapter = makeAdapter(fetchImpl);
			const handle = adapter.resume(makeJob({ remoteId: "vid-1" }), makeCtx(fetchImpl));
			if (handle === null) throw new Error("expected a handle");
			return adapter.poll(handle);
		};

		const malformed: unknown = await response("not json").catch((caught: unknown) => caught);
		expect(malformed).toBeInstanceOf(AdapterError);
		if (!(malformed instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(malformed.retryable).toBe(false);

		await expect(response(JSON.stringify({ status: "paused", progress: 1 }))).rejects.toThrow(AdapterError);
		await expect(response(JSON.stringify({ status: "in_progress", progress: "50" }))).rejects.toThrow(AdapterError);
		await expect(response(JSON.stringify({ status: "in_progress", progress: null }))).rejects.toThrow(AdapterError);
		await expect(response(JSON.stringify({ status: "in_progress", progress: 1.5, extra: true }))).resolves.toMatchObject(
			{ status: "running", current: 1 },
		);
	});

	test("preflight refuses a non-ok or failed health response", async () => {
		const loading = fakeFetch([[/\/health$/, () => Response.json({ status: "loading" })]]);
		const loadingError: unknown = await makeAdapter(loading)
			.preflight()
			.catch((caught: unknown) => caught);
		expect(loadingError).toBeInstanceOf(AdapterError);
		if (!(loadingError instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(loadingError.retryable).toBe(true);

		const down = fakeFetch([[/\/health$/, () => new Response("", { status: 500 })]]);
		const downError: unknown = await makeAdapter(down)
			.preflight()
			.catch((caught: unknown) => caught);
		expect(downError).toBeInstanceOf(AdapterError);
		if (!(downError instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(downError.retryable).toBe(true);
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
		const adapter = makeAdapter(fetchImpl);
		const error: unknown = await adapter
			.submit(makeJob(), makeCtx(fetchImpl))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
	});
});

// A body a read can pull in the given chunks, closed once they have all been delivered.
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

describe("bounded response reads", () => {
	test("stops at the limit instead of buffering the whole body", async () => {
		expect(await readBoundedBody(new Response(new Uint8Array(16)), 8)).toEqual({ kind: "too-large" });
		const fits = await readBoundedBody(new Response(new Uint8Array([1, 2, 3])), 8);
		expect(fits).toEqual({ kind: "bytes", bytes: new Uint8Array([1, 2, 3]) });
		let cancelled = false;
		const declared = new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array(2));
					controller.close();
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ headers: { "content-length": "99" } },
		);
		expect(await readBoundedBody(declared, 8)).toEqual({ kind: "too-large" });
		expect(cancelled).toBe(true);
	});

	test("keeps the classified result when cancelling the discarded body rejects", async () => {
		const declared = new Response(
			new ReadableStream<Uint8Array>({
				cancel() {
					return Promise.reject(new Error("stream already errored"));
				},
			}),
			{ headers: { "content-length": "99" } },
		);
		expect(await readBoundedBody(declared, 8)).toEqual({ kind: "too-large" });
		const observed = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(16));
				},
				cancel() {
					return Promise.reject(new Error("connection reset"));
				},
			}),
		);
		expect(await readBoundedBody(observed, 8)).toEqual({ kind: "too-large" });
	});

	test("reads a body that declares its own length into the one buffer it is reported in", async () => {
		const declared = new Response(streamOf([new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5])]), {
			headers: { "content-length": "5" },
		});

		expect(await readBoundedBody(declared, 8)).toEqual({ kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4, 5]) });
	});

	test("reports the bytes that arrive under a short, long, or fractional declared length, and refuses a body over the bound", async () => {
		const shorter = new Response(streamOf([new Uint8Array([1, 2])]), { headers: { "content-length": "6" } });
		expect(await readBoundedBody(shorter, 8)).toEqual({ kind: "bytes", bytes: new Uint8Array([1, 2]) });

		// The body outgrows the buffer its declared length sized, so the bytes that already arrived move into chunks and the read finishes the way a body with no usable declared length does.
		const longer = new Response(streamOf([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5, 6])]), {
			headers: { "content-length": "2" },
		});
		expect(await readBoundedBody(longer, 8)).toEqual({ kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4, 5, 6]) });

		// A declaration that is no whole number of bytes sizes no buffer, so the body collects as chunks and the observed total still bounds it.
		const fractional = new Response(streamOf([new Uint8Array([1, 2, 3])]), { headers: { "content-length": "1.5" } });
		expect(await readBoundedBody(fractional, 8)).toEqual({ kind: "bytes", bytes: new Uint8Array([1, 2, 3]) });

		const outgrown = new Response(
			streamOf([new Uint8Array(4), new Uint8Array(4), new Uint8Array(4)]),
			{ headers: { "content-length": "4" } },
		);
		expect(await readBoundedBody(outgrown, 8)).toEqual({ kind: "too-large" });
	});

	test("reads a body whose declared length exceeds the initial allocation ceiling", async () => {
		const declaredEmpty = new Response(streamOf([]), { headers: { "content-length": String(8 * 1024 * 1024) } });
		expect(await readBoundedBody(declaredEmpty, 8 * 1024 * 1024)).toEqual({
			kind: "bytes",
			bytes: new Uint8Array(),
		});

		const chunk = new Uint8Array(1024 * 1024).fill(7);
		const overCeiling = new Response(streamOf([chunk, chunk]), {
			headers: { "content-length": String(2 * chunk.byteLength) },
		});
		const result = await readBoundedBody(overCeiling, 8 * 1024 * 1024);
		expect(result.kind).toBe("bytes");
		if (result.kind !== "bytes") throw new Error("expected bytes");
		expect(result.bytes.byteLength).toBe(2 * chunk.byteLength);
		expect(result.bytes[0]).toBe(7);
		expect(result.bytes[result.bytes.byteLength - 1]).toBe(7);
	});
});

describe("adapter error classification", () => {
	test("marks 5xx and 429 retryable and 4xx terminal", () => {
		expect(adapterError("x", 503).retryable).toBe(true);
		expect(adapterError("x", 429).retryable).toBe(true);
		expect(adapterError("x", 408).retryable).toBe(true);
		expect(adapterError("x", 422).retryable).toBe(false);
		expect(adapterError("x", 401).retryable).toBe(false);
		expect(adapterError("x", 400).retryable).toBe(false);
	});

	test("treats unknown errors as retryable and typed errors by their flag", () => {
		expect(isRetryableError(new Error("network"))).toBe(true);
		expect(isRetryableError(new AdapterError("terminal"))).toBe(false);
		expect(isRetryableError(new AdapterError("retry", { retryable: true }))).toBe(true);
	});
});

describe("tela health probe", () => {
	test("reads status, abi_version, and residency from the engine", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[
				[
					/\/health$/,
					() =>
						Response.json({
							status: "ok",
							abi_version: 4,
							residency: { models: 2 },
							extra: true,
						}),
				],
			],
			captured,
		);
		const health = await createTelaHealthProbe({
			fetch: fetchImpl,
			baseUrl: () => "http://x/",
			apiKey: () => API_KEY,
			clock: () => 1_000,
		}).health();
		expect(health).toEqual({ ok: true, abiVersion: 4, residency: { models: 2 } });
		const call = captured[0];
		if (call === undefined) throw new Error("expected a health request");
		expect(call.url).toBe("http://x/health");
		expect(call.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
	});

	test("reports a loading engine as not ok and maps an unreachable or malformed probe to null", async () => {
		const probe = (fetchImpl: typeof fetch) =>
			createTelaHealthProbe({
				fetch: fetchImpl,
				baseUrl: () => "http://x",
				apiKey: () => API_KEY,
				clock: () => 1_000,
			}).health();

		const loading = await probe(fakeFetch([[/\/health$/, () => Response.json({ status: "loading" })]]));
		expect(loading).toEqual({ ok: false, abiVersion: null, residency: {} });

		const down = fakeFetch([[/\/health$/, () => new Response("", { status: 503 })]]);
		await expect(probe(down)).resolves.toBeNull();
		const downError: unknown = await makeAdapter(down)
			.preflight()
			.catch((caught: unknown) => caught);
		expect(downError).toBeInstanceOf(AdapterError);

		const unreachable = fakeFetch([
			[
				/\/health$/,
				() => {
					throw new TypeError("network down");
				},
			],
		]);
		await expect(probe(unreachable)).resolves.toBeNull();
		const unreachableError: unknown = await makeAdapter(unreachable)
			.preflight()
			.catch((caught: unknown) => caught);
		expect(unreachableError).toBeInstanceOf(AdapterError);
		if (!(unreachableError instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(unreachableError.retryable).toBe(true);

		const malformed = fakeFetch([[/\/health$/, () => new Response("not json")]]);
		await expect(probe(malformed)).resolves.toBeNull();
		const malformedError: unknown = await makeAdapter(malformed)
			.preflight()
			.catch((caught: unknown) => caught);
		expect(malformedError).toBeInstanceOf(AdapterError);
	});

	test("rejects a probe without an api key before requesting as a retryable condition", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch([], captured);
		const probe = createTelaHealthProbe({
			fetch: fetchImpl,
			baseUrl: () => "http://x",
			apiKey: () => null,
			clock: () => 1_000,
		});
		await expect(probe.health()).resolves.toBeNull();

		const error: unknown = await makeAdapter(fetchImpl, { apiKey: () => null })
			.preflight()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AdapterError);
		if (!(error instanceof AdapterError)) throw new Error("expected an AdapterError");
		expect(error.retryable).toBe(true);
		expect(captured).toHaveLength(0);
	});

	test("caches the probe briefly and maps a typed failure to null for the façade", async () => {
		let now = 1_000;
		let calls = 0;
		const fetchImpl = fakeFetch([
			[
				/\/health$/,
				() => {
					calls += 1;
					return Response.json({ status: "ok", abi_version: 1 });
				},
			],
		]);
		const probe = createTelaHealthProbe({
			fetch: fetchImpl,
			baseUrl: () => "http://x",
			apiKey: () => API_KEY,
			clock: () => now,
			cacheTtlMs: 100,
		});
		await expect(probe.health()).resolves.toEqual({ ok: true, abiVersion: 1, residency: {} });
		await probe.health();
		expect(calls).toBe(1);
		now += 101;
		await probe.health();
		expect(calls).toBe(2);

		const failing = createTelaHealthProbe({
			fetch: fakeFetch([[/\/health$/, () => new Response("", { status: 503 })]]),
			baseUrl: () => "http://x",
			apiKey: () => API_KEY,
			clock: () => now,
		});
		await expect(failing.health()).resolves.toBeNull();
	});
});
