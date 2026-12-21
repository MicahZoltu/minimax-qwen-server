import { beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

const writtenFiles = new Map<string, Uint8Array>();
const stagedFiles = new Map<string, Uint8Array>();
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
	readFile: async (path: string): Promise<Uint8Array> => {
		const bytes = stagedFiles.get(path);
		if (bytes === undefined) throw fileSystemError(`ENOENT: no such file, open '${path}'`, "ENOENT");
		return bytes;
	},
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

import { TelaAdapter, probeTelaHealth } from "../src/models/tela.ts";
import type { OutputRecordInput, OutputRecorder } from "../src/models/support.ts";
import { AdapterError, adapterError, isRetryableError } from "../src/models/support.ts";
import type { AdapterContext, Job, OutputRef } from "../src/types.ts";
import { defineFetch, requestUrl } from "./fakes.ts";
import { MockTela } from "./mock-tela.ts";

const OUTPUTS_DIR = "/control-test/outputs";
const API_KEY = "tela-secret-key";

beforeEach(() => {
	writtenFiles.clear();
	stagedFiles.clear();
	writeFailure = null;
	fileSyncFailure = null;
	directorySyncFailure = null;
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
		...overrides,
	};
}

function makeAdapter(
	fetchImpl: typeof fetch,
	overrides: { apiKey?: () => string | null; sleep?: (ms: number) => Promise<void> } = {},
): TelaAdapter {
	return new TelaAdapter({
		recorder: recorder().recorder,
		baseUrl: "http://x",
		apiKey: overrides.apiKey ?? (() => API_KEY),
		fetch: fetchImpl,
		sleep: overrides.sleep ?? (async () => {}),
	});
}

describe("tela adapter", () => {
	test("submits, polls queued to in_progress to completed, and collects an mp4", async () => {
		const tela = new MockTela({ statuses: ["queued", "in_progress", "completed"], apiKey: API_KEY });
		const rec = recorder();
		const adapter = new TelaAdapter({
			recorder: rec.recorder,
			baseUrl: "http://x",
			apiKey: () => API_KEY,
			fetch: tela.fetch,
			sleep: async () => {},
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

	test("re-encodes staged inputs into data URIs before submitting", async () => {
		stagedFiles.set("/staged/0.png", new Uint8Array([1, 2, 3]));
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch(
			[[/\/v1\/videos$/, () => Response.json({ id: "vid-1", status: "queued" }, { status: 202 })]],
			captured,
		);
		const adapter = makeAdapter(fetchImpl);
		const job = makeJob({
			params: {
				request: { prompt: "x", reference: "tela-staged:0" },
				inputs: [{ index: 0, path: "/staged/0.png", sha256: "abc", bytes: 3, mime: "image/png" }],
			},
		});
		await adapter.submit(job, makeCtx(fetchImpl));
		const post = captured[0];
		if (post === undefined) throw new Error("expected a submit request");
		expect(JSON.parse(String(post.body))).toEqual({
			prompt: "x",
			reference: "data:image/png;base64,AQID",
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
		await expect(adapter.poll(handle)).rejects.toThrow(/unknown tela session/);
	});
});

describe("malformed tela responses", () => {
	test("submit rejects a missing or invalid video id", async () => {
		for (const body of [{}, { id: "bad id!" }, { id: "" }, { id: "a".repeat(65) }]) {
			const fetchImpl = fakeFetch([
				[/\/v1\/videos$/, () => Response.json(body, { status: 202 })],
			]);
			const adapter = makeAdapter(fetchImpl);
			await expect(adapter.submit(makeJob(), makeCtx(fetchImpl))).rejects.toThrow(/video id/);
		}
	});

	test("submit requires a request object", async () => {
		const fetchImpl = fakeFetch([]);
		const adapter = makeAdapter(fetchImpl);
		await expect(
			adapter.submit(makeJob({ params: {} }), makeCtx(fetchImpl)),
		).rejects.toThrow(/missing request/);
	});

	test("submit rejects an unknown staged input and an unreadable staged file", async () => {
		const fetchImpl = fakeFetch([]);
		const adapter = makeAdapter(fetchImpl);
		stagedFiles.set("/staged/0.png", new Uint8Array([1]));
		await expect(
			adapter.submit(
				makeJob({
					params: {
						request: { reference: "tela-staged:1" },
						inputs: [{ index: 0, path: "/staged/0.png", mime: "image/png" }],
					},
				}),
				makeCtx(fetchImpl),
			),
		).rejects.toThrow(/unknown staged input/);
		await expect(
			adapter.submit(
				makeJob({
					params: {
						request: { reference: "tela-staged:0" },
						inputs: [{ index: 0, path: "/missing.png", mime: "image/png" }],
					},
				}),
				makeCtx(fetchImpl),
			),
		).rejects.toThrow(/failed to read staged input/);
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

	test("a missing api key fails before the request", async () => {
		const captured: Captured[] = [];
		const fetchImpl = fakeFetch([], captured);
		const adapter = makeAdapter(fetchImpl, { apiKey: () => null });
		await expect(adapter.submit(makeJob(), makeCtx(fetchImpl))).rejects.toThrow(/api key/);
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
		expect(malformed.message).toContain("malformed JSON");

		await expect(response(JSON.stringify({ status: "paused", progress: 1 }))).rejects.toThrow(
			/unknown status/,
		);
		await expect(response(JSON.stringify({ status: "in_progress", progress: "50" }))).rejects.toThrow(
			/invalid progress/,
		);
		await expect(response(JSON.stringify({ status: "in_progress", progress: null }))).rejects.toThrow(
			/invalid progress/,
		);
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
		expect(loadingError.message).toContain("loading");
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
		const health = await probeTelaHealth({ fetch: fetchImpl, baseUrl: "http://x/", apiKey: API_KEY });
		expect(health).toEqual({ ok: true, abiVersion: 4, residency: { models: 2 } });
		const call = captured[0];
		if (call === undefined) throw new Error("expected a health request");
		expect(call.url).toBe("http://x/health");
		expect(call.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
	});

	test("reports an unreachable engine as an absent reading", async () => {
		const loading = await probeTelaHealth({
			fetch: fakeFetch([[/\/health$/, () => Response.json({ status: "loading" })]]),
			baseUrl: "http://x",
			apiKey: API_KEY,
		});
		expect(loading).toEqual({ ok: false, abiVersion: null, residency: {} });

		const down = await probeTelaHealth({
			fetch: fakeFetch([[/\/health$/, () => new Response("", { status: 503 })]]),
			baseUrl: "http://x",
			apiKey: API_KEY,
		});
		expect(down).toBeNull();

		const unreachable = await probeTelaHealth({
			fetch: fakeFetch([
				[
					/\/health$/,
					() => {
						throw new TypeError("network down");
					},
				],
			]),
			baseUrl: "http://x",
			apiKey: API_KEY,
		});
		expect(unreachable).toBeNull();

		const malformed = await probeTelaHealth({
			fetch: fakeFetch([[/\/health$/, () => new Response("not json")]]),
			baseUrl: "http://x",
			apiKey: API_KEY,
		});
		expect(malformed).toBeNull();
	});

	test("skips the request without an api key", async () => {
		const captured: Captured[] = [];
		const health = await probeTelaHealth({ fetch: fakeFetch([], captured), baseUrl: "http://x", apiKey: null });
		expect(health).toBeNull();
		expect(captured).toHaveLength(0);
	});
});
