import { describe, expect, test } from "bun:test";
import {
	CONTENT_FIRST_BYTE_TIMEOUT_MS,
	createContentProxy,
	type ContentProxy,
	type ContentProxyOutcome,
} from "../src/content-proxy.ts";
import { defineFetch, requestUrl } from "./fakes.ts";
import { MockTela } from "./mock-tela.ts";

const API_KEY = "engine-api-key";
const VIDEO_BYTES = new TextEncoder().encode("video-bytes");
const CALLER = 1;
const OTHER_CALLER = 2;

interface CapturedRequest {
	url: string;
	method: string | undefined;
	headers: Headers;
	redirect: boolean;
	signal: AbortSignal | undefined;
}

function makeProxy(
	fetchImpl: typeof fetch,
	limits: { maxStreamBytes?: number; maxConcurrentStreams?: number; firstByteTimeoutMs?: number; apiKey?: () => string | null } = {},
): ContentProxy {
	return createContentProxy({
		fetch: fetchImpl,
		baseUrl: () => "http://engine.test/",
		apiKey: limits.apiKey ?? (() => API_KEY),
		maxStreamBytes: limits.maxStreamBytes ?? 1024,
		maxConcurrentStreams: limits.maxConcurrentStreams ?? 4,
		firstByteTimeoutMs: limits.firstByteTimeoutMs ?? CONTENT_FIRST_BYTE_TIMEOUT_MS,
	});
}

function proxyRequest(
	videoId: string,
	signal: AbortSignal = new AbortController().signal,
	callerId: number = CALLER,
) {
	return { callerId, videoId, filename: "video.mp4", mime: "video/mp4", signal };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		chunks.push(chunk.value);
	}
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

function gatedStream(first: Uint8Array): {
	stream: ReadableStream<Uint8Array>;
	finish: (more: Uint8Array) => void;
	cancelled: () => boolean;
} {
	let cancelled = false;
	let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controllerRef = controller;
			controller.enqueue(first);
		},
		cancel() {
			cancelled = true;
		},
	});
	return {
		stream,
		finish(more) {
			controllerRef?.enqueue(more);
			controllerRef?.close();
		},
		cancelled: () => cancelled,
	};
}

function contentOf(outcome: ContentProxyOutcome): { stream: ReadableStream<Uint8Array>; headers: Record<string, string> } {
	if (outcome.kind !== "content") throw new Error(`expected content, got ${outcome.kind}`);
	return outcome;
}

function reasonOf(outcome: ContentProxyOutcome): string {
	if (outcome.kind === "content" || outcome.kind === "busy" || outcome.kind === "too-large") {
		throw new Error(`expected a refusal with a reason, got ${outcome.kind}`);
	}
	return outcome.reason;
}

describe("content proxy", () => {
	test("targets the encoded engine content path with the engine key and no client header", async () => {
		const captured: CapturedRequest[] = [];
		const fetchImpl = defineFetch(async (input, init) => {
			captured.push({
				url: requestUrl(input),
				method: init?.method,
				headers: new Headers(init?.headers),
				redirect: init?.redirect === "manual",
				signal: init?.signal ?? undefined,
			});
			return new Response(VIDEO_BYTES, { headers: { "content-type": "video/mp4" } });
		});

		const outcome = await makeProxy(fetchImpl).proxy(proxyRequest("vid:1"));

		const content = contentOf(outcome);
		expect(await readAll(content.stream)).toEqual(VIDEO_BYTES);
		expect(captured).toHaveLength(1);
		const call = captured[0];
		if (call === undefined) throw new Error("expected an upstream request");
		expect(call.url).toBe("http://engine.test/v1/videos/vid%3A1/content");
		expect(call.method).toBe("GET");
		expect(call.redirect).toBe(true);
		expect([...call.headers.keys()]).toEqual(["authorization"]);
		expect(call.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
		expect(call.signal?.aborted).toBe(false);
	});

	test("refuses a video id that would leave its path segment without calling the engine", async () => {
		const captured: string[] = [];
		const fetchImpl = defineFetch(async (input) => {
			captured.push(requestUrl(input));
			return new Response(VIDEO_BYTES);
		});
		const proxy = makeProxy(fetchImpl);

		for (const videoId of ["..", ".", "../other", "a/b", ""]) {
			const outcome = await proxy.proxy(proxyRequest(videoId));
			expect(outcome.kind).toBe("gone");
		}
		expect(captured).toEqual([]);
	});

	// The filename reaches a Content-Disposition header, so a value that could end the disposition or add a header of its own is a defect in the control plane's naming of its outputs rather than something to relay.
	test("refuses a filename that could break out of the disposition header", async () => {
		let upstreamCalls = 0;
		const proxy = makeProxy(
			defineFetch(async () => {
				upstreamCalls += 1;
				return new Response(VIDEO_BYTES);
			}),
		);

		for (const filename of ['vid-1.mp4"; x=y', "vid-1.mp4\r\nx-injected: 1", "vid 1.mp4", ""]) {
			await expect(
				proxy.proxy({ callerId: CALLER, videoId: "vid-1", filename, mime: "video/mp4", signal: new AbortController().signal }),
			).rejects.toThrow(/single safe path segment/);
		}
		expect(upstreamCalls).toBe(0);
	});

	test("sets its own download headers and relays none the engine chose", async () => {
		const fetchImpl = defineFetch(async () =>
			new Response(VIDEO_BYTES, {
				headers: {
					"content-type": "text/html",
					"set-cookie": "session=engine-secret",
					location: "https://elsewhere.test/",
					"content-encoding": "gzip",
					"x-engine-detail": "leak",
				},
			}),
		);

		const content = contentOf(await makeProxy(fetchImpl).proxy(proxyRequest("vid-1")));

		expect(content.headers).toEqual({
			"content-type": "video/mp4",
			"content-disposition": 'attachment; filename="video.mp4"',
			"x-content-type-options": "nosniff",
			"cache-control": "private, max-age=0",
			// A buffering reverse proxy holds a stream it is not told to pass on, so the download headers ask it not to, the way the event stream's own headers do.
			"x-accel-buffering": "no",
		});
		expect(await readAll(content.stream)).toEqual(VIDEO_BYTES);
	});

	test("reports a video that is gone apart from the control plane's own conditions", async () => {
		const missing = makeProxy(defineFetch(async () => new Response("", { status: 404 })));
		const missingOutcome = await missing.proxy(proxyRequest("vid-1"));
		expect(missingOutcome.kind).toBe("gone");
		expect(reasonOf(missingOutcome)).toContain("no longer");

		const unready = makeProxy(defineFetch(async () => new Response("", { status: 409 })));
		expect((await unready.proxy(proxyRequest("vid-1"))).kind).toBe("gone");

		const failed = makeProxy(defineFetch(async () => new Response("boom", { status: 500 })));
		const failedOutcome = await failed.proxy(proxyRequest("vid-1"));
		expect(failedOutcome.kind).toBe("unreachable");
		expect(reasonOf(failedOutcome)).toContain("500");

		const unreachable = makeProxy(
			defineFetch(async () => {
				throw new TypeError("connection refused");
			}),
		);
		const unreachableOutcome = await unreachable.proxy(proxyRequest("vid-1"));
		expect(unreachableOutcome.kind).toBe("unreachable");
		expect(reasonOf(unreachableOutcome)).toContain("connection refused");

		const keyless = makeProxy(defineFetch(async () => new Response(VIDEO_BYTES)), { apiKey: () => null });
		const keylessOutcome = await keyless.proxy(proxyRequest("vid-1"));
		expect(keylessOutcome.kind).toBe("no-engine-key");
		expect(reasonOf(keylessOutcome)).toContain("engine API key");
	});

	// A programming error must fail fast rather than be reported as an engine that could not be reached, and it must still give its stream slot back on the way out.
	test("propagates a defect from the engine client and still frees the slot it held", async () => {
		let calls = 0;
		const proxy = makeProxy(
			defineFetch(async () => {
				calls += 1;
				if (calls === 1) throw new RangeError("the client is broken");
				return new Response(VIDEO_BYTES);
			}),
			{ maxConcurrentStreams: 1 },
		);

		await expect(proxy.proxy(proxyRequest("vid-1"))).rejects.toBeInstanceOf(RangeError);
		expect(await readAll(contentOf(await proxy.proxy(proxyRequest("vid-2"))).stream)).toEqual(VIDEO_BYTES);
	});

	test("answers an empty engine response as gone rather than as an empty video", async () => {
		const outcome = await makeProxy(defineFetch(async () => new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		})))).proxy(proxyRequest("vid-1"));

		expect(outcome.kind).toBe("gone");
	});

	// An engine that accepts the connection and then never answers would hold its slot and the caller's request open indefinitely, so the wait for the first byte is bounded and the slot is released.
	test("gives up on an engine that never answers and frees the slot it held", async () => {
		let upstreamSignal: AbortSignal | undefined;
		let calls = 0;
		const fetchImpl = defineFetch(async (_input, init) => {
			calls += 1;
			upstreamSignal = init?.signal ?? undefined;
			if (calls === 1) {
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				});
			}
			return new Response(VIDEO_BYTES);
		});
		const proxy = makeProxy(fetchImpl, { maxConcurrentStreams: 1, firstByteTimeoutMs: 5 });

		const outcome = await proxy.proxy(proxyRequest("vid-1"));

		expect(outcome.kind).toBe("unreachable");
		expect(reasonOf(outcome)).toContain("5 ms");
		expect(upstreamSignal?.aborted).toBe(true);
		expect(await readAll(contentOf(await proxy.proxy(proxyRequest("vid-2"))).stream)).toEqual(VIDEO_BYTES);
	});

	test("streams the first bytes before the engine finishes sending them", async () => {
		const gated = gatedStream(new TextEncoder().encode("first-"));
		const proxy = makeProxy(defineFetch(async () => new Response(gated.stream)));

		const content = contentOf(await proxy.proxy(proxyRequest("vid-1")));
		const reader = content.stream.getReader();
		const first = await reader.read();
		expect(first.done).toBe(false);
		expect(new TextDecoder().decode(first.value)).toBe("first-");

		gated.finish(new TextEncoder().encode("second"));
		const second = await reader.read();
		expect(second.done).toBe(false);
		expect(new TextDecoder().decode(second.value)).toBe("second");
		expect((await reader.read()).done).toBe(true);
	});

	test("refuses an engine response that declares more bytes than the stream cap", async () => {
		let cancelled = false;
		const fetchImpl = defineFetch(async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(4));
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "content-length": "100" } },
			),
		);
		const outcome = await makeProxy(fetchImpl, { maxStreamBytes: 10 }).proxy(proxyRequest("vid-1"));

		expect(outcome).toEqual({ kind: "too-large", limitBytes: 10 });
		expect(cancelled).toBe(true);
	});

	test("cuts a stream that grows past the cap, cancelling the upstream read", async () => {
		let cancelled = false;
		let upstreamSignal: AbortSignal | undefined;
		const fetchImpl = defineFetch(async (_input, init) => {
			upstreamSignal = init?.signal ?? undefined;
			return new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(6));
					},
					cancel() {
						cancelled = true;
					},
				}),
			);
		});
		const content = contentOf(
			await makeProxy(fetchImpl, { maxStreamBytes: 10 }).proxy(proxyRequest("vid-1")),
		);
		const reader = content.stream.getReader();
		const first = await reader.read();
		expect(first.done).toBe(false);
		await expect(reader.read()).rejects.toThrow(/exceeds/);
		expect(cancelled).toBe(true);
		expect(upstreamSignal?.aborted).toBe(true);
	});

	test("refuses a stream when every stream slot is held and frees one when a stream cancels", async () => {
		const gated = gatedStream(new TextEncoder().encode("held"));
		let calls = 0;
		const fetchImpl = defineFetch(async () => {
			calls += 1;
			if (calls === 1) return new Response(gated.stream);
			return new Response(VIDEO_BYTES);
		});
		const proxy = makeProxy(fetchImpl, { maxConcurrentStreams: 1 });

		const first = contentOf(await proxy.proxy(proxyRequest("vid-1")));
		expect((await proxy.proxy(proxyRequest("vid-2", undefined, OTHER_CALLER))).kind).toBe("busy");

		await first.stream.cancel();
		const third = contentOf(await proxy.proxy(proxyRequest("vid-3", undefined, OTHER_CALLER)));
		expect(await readAll(third.stream)).toEqual(VIDEO_BYTES);
		expect(gated.cancelled()).toBe(true);
	});

	// A caller holds at most one of the stream slots, so its slow reads can never answer every other caller's download with the busy outcome.
	test("gives each caller its own share of the stream slots", async () => {
		const gated = gatedStream(new TextEncoder().encode("held"));
		let calls = 0;
		const fetchImpl = defineFetch(async () => {
			calls += 1;
			if (calls === 1) return new Response(gated.stream);
			return new Response(VIDEO_BYTES);
		});
		const proxy = makeProxy(fetchImpl, { maxConcurrentStreams: 4 });

		expect(contentOf(await proxy.proxy(proxyRequest("vid-1", undefined, CALLER))).headers).toBeDefined();
		expect((await proxy.proxy(proxyRequest("vid-2", undefined, CALLER))).kind).toBe("busy");
		const other = contentOf(await proxy.proxy(proxyRequest("vid-3", undefined, OTHER_CALLER)));
		expect(await readAll(other.stream)).toEqual(VIDEO_BYTES);
	});

	test("cancels the upstream request when the client cancels the response stream", async () => {
		const gated = gatedStream(new TextEncoder().encode("held"));
		let upstreamSignal: AbortSignal | undefined;
		const fetchImpl = defineFetch(async (_input, init) => {
			upstreamSignal = init?.signal ?? undefined;
			return new Response(gated.stream);
		});
		const content = contentOf(await makeProxy(fetchImpl).proxy(proxyRequest("vid-1")));

		await content.stream.cancel();

		expect(upstreamSignal?.aborted).toBe(true);
		expect(gated.cancelled()).toBe(true);
	});

	test("aborts an upstream read that has not delivered its first byte when the client cancels", async () => {
		let upstreamSignal: AbortSignal | undefined;
		let cancelled = false;
		let reading = false;
		const fetchImpl = defineFetch(async (_input, init) => {
			upstreamSignal = init?.signal ?? undefined;
			return new Response(
				new ReadableStream<Uint8Array>({
					pull() {
						reading = true;
					},
					cancel() {
						cancelled = true;
					},
				}),
			);
		});
		const client = new AbortController();
		const pending = makeProxy(fetchImpl).proxy(proxyRequest("vid-1", client.signal));
		for (let i = 0; i < 20 && !reading; i += 1) await Promise.resolve();
		if (!reading) throw new Error("expected the upstream read to be in flight");

		client.abort();
		const outcome = await pending;

		expect(outcome.kind).toBe("aborted");
		expect(upstreamSignal?.aborted).toBe(true);
		expect(cancelled).toBe(true);
	});

	test("refuses a request the client already stopped before asking the engine", async () => {
		let upstreamCalls = 0;
		const proxy = makeProxy(
			defineFetch(async () => {
				upstreamCalls += 1;
				return new Response(VIDEO_BYTES);
			}),
		);
		const client = new AbortController();
		client.abort();

		const outcome = await proxy.proxy(proxyRequest("vid-1", client.signal));

		expect(outcome.kind).toBe("aborted");
		expect(upstreamCalls).toBe(0);
	});

	test("relays a MockTela video and reports its conflicts as gone", async () => {
		const tela = new MockTela({ apiKey: API_KEY, contentConflictCount: 1 });
		const submit = await tela.fetch("http://engine.test/v1/videos", {
			method: "POST",
			headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
			body: JSON.stringify({ prompt: "x" }),
		});
		expect(submit.status).toBe(202);
		const proxy = makeProxy(tela.fetch);

		const conflict = await proxy.proxy(proxyRequest("video-1"));
		expect(conflict.kind).toBe("gone");

		const content = contentOf(await proxy.proxy(proxyRequest("video-1")));
		expect(new TextDecoder().decode(await readAll(content.stream))).toBe("mock-mp4");
	});

	test("aborts the upstream request and errors the stream when the client request signal aborts", async () => {
		const gated = gatedStream(new TextEncoder().encode("held"));
		let upstreamSignal: AbortSignal | undefined;
		const fetchImpl = defineFetch(async (_input, init) => {
			upstreamSignal = init?.signal ?? undefined;
			return new Response(gated.stream);
		});
		const client = new AbortController();
		const content = contentOf(await makeProxy(fetchImpl).proxy(proxyRequest("vid-1", client.signal)));

		client.abort();

		expect(upstreamSignal?.aborted).toBe(true);
		await expect(content.stream.getReader().read()).rejects.toThrow();
	});
});
