import { discardBody } from "./bounded-body.ts";
import { Semaphore } from "./semaphore.ts";

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

// A reader returning the next chunk or null at end of stream keeps the stream type out of this module's own declarations, which the runtime types do not export under a name.
interface ChunkSource {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

async function readStreamChunk(reader: ChunkSource): Promise<Uint8Array | null> {
	const chunk = await reader.read();
	if (chunk.done) return null;
	return chunk.value ?? new Uint8Array();
}

// A video id is one segment of one engine path, so a value the pattern admits and URL encoding keeps literal — "." or ".." — is refused as well.
function isUsableVideoId(videoId: string): boolean {
	if (!VIDEO_ID_PATTERN.test(videoId)) return false;
	return videoId !== "." && videoId !== "..";
}

// The browser receives the control plane's own answer carrying the engine's bytes, so the header set is fixed here instead of relayed from the engine.
function contentDownloadHeaders(filename: string, mime: string): Record<string, string> {
	return {
		"content-type": mime,
		"content-disposition": `attachment; filename="${filename}"`,
		"x-content-type-options": "nosniff",
		"cache-control": "private, max-age=0",
	};
}

export interface ContentProxyRequest {
	videoId: string;
	filename: string;
	mime: string;
	signal: AbortSignal;
}

export type ContentProxyOutcome =
	| { kind: "content"; stream: ReadableStream<Uint8Array>; headers: Record<string, string> }
	| { kind: "unavailable"; reason: string }
	| { kind: "too-large"; limitBytes: number }
	| { kind: "busy" }
	| { kind: "upstream-failed"; reason: string };

export interface ContentProxy {
	proxy(request: ContentProxyRequest): Promise<ContentProxyOutcome>;
}

export interface ContentProxyOptions {
	fetch: typeof fetch;
	baseUrl: () => string;
	apiKey: () => string | null;
	maxStreamBytes: number;
	maxConcurrentStreams: number;
}

export function createContentProxy(options: ContentProxyOptions): ContentProxy {
	const slots = new Semaphore(options.maxConcurrentStreams);

	return {
		async proxy(request: ContentProxyRequest): Promise<ContentProxyOutcome> {
			if (!isUsableVideoId(request.videoId)) {
				return { kind: "unavailable", reason: "the output has no usable video id" };
			}
			const apiKey = options.apiKey();
			if (apiKey === null || apiKey.length === 0) {
				return { kind: "unavailable", reason: "the engine API key is not available" };
			}
			if (request.signal.aborted) {
				return { kind: "unavailable", reason: "the client stopped the request" };
			}
			if (!slots.tryAcquire()) return { kind: "busy" };
			const upstream = new AbortController();
			let onClientAbort = (): void => {
				upstream.abort();
			};
			const clientAbortHandler = (): void => {
				onClientAbort();
			};
			request.signal.addEventListener("abort", clientAbortHandler, { once: true });
			let released = false;
			const release = (): void => {
				if (released) return;
				released = true;
				request.signal.removeEventListener("abort", clientAbortHandler);
				slots.release();
			};
			const url = `${options.baseUrl().replace(/\/+$/, "")}/v1/videos/${encodeURIComponent(request.videoId)}/content`;
			let response: Response;
			try {
				response = await options.fetch(url, {
					method: "GET",
					headers: { authorization: `Bearer ${apiKey}` },
					redirect: "manual",
					signal: upstream.signal,
				});
			} catch {
				release();
				if (request.signal.aborted) return { kind: "unavailable", reason: "the client stopped the request" };
				return { kind: "unavailable", reason: "the engine could not be reached" };
			}
			if (response.status === 404 || response.status === 409) {
				await discardBody(() => response.body?.cancel());
				release();
				return {
					kind: "unavailable",
					reason: response.status === 404 ? "the video is no longer on the instance" : "the video is not ready on the instance",
				};
			}
			if (!response.ok) {
				await discardBody(() => response.body?.cancel());
				release();
				return { kind: "upstream-failed", reason: `the engine answered ${response.status} for the video` };
			}
			const declared = response.headers.get("content-length");
			if (declared !== null) {
				const declaredBytes = Number(declared);
				if (Number.isFinite(declaredBytes) && declaredBytes > options.maxStreamBytes) {
					await discardBody(() => response.body?.cancel());
					release();
					return { kind: "too-large", limitBytes: options.maxStreamBytes };
				}
			}
			if (response.body === null) {
				release();
				return { kind: "unavailable", reason: "the engine returned no video content" };
			}
			const reader = response.body.getReader();
			onClientAbort = (): void => {
				upstream.abort();
				void discardBody(() => reader.cancel());
			};
			let first: Uint8Array | null;
			try {
				first = await readStreamChunk(reader);
			} catch {
				release();
				if (request.signal.aborted) return { kind: "unavailable", reason: "the client stopped the request" };
				return { kind: "unavailable", reason: "the engine stopped sending the video" };
			}
			if (first === null) {
				release();
				if (request.signal.aborted) return { kind: "unavailable", reason: "the client stopped the request" };
				return { kind: "unavailable", reason: "the engine returned no video content" };
			}
			let total = first.byteLength;
			if (total > options.maxStreamBytes) {
				upstream.abort();
				await discardBody(() => reader.cancel());
				release();
				return { kind: "too-large", limitBytes: options.maxStreamBytes };
			}
			if (request.signal.aborted) {
				upstream.abort();
				await discardBody(() => reader.cancel());
				release();
				return { kind: "unavailable", reason: "the client stopped the request" };
			}
			let pending: Uint8Array | null = first;
			let finished = false;
			let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
			const stopUpstream = (): void => {
				upstream.abort();
				void discardBody(() => reader.cancel());
			};
			const finish = (): void => {
				if (finished) return;
				finished = true;
				release();
			};
			const fail = (reason: Error | DOMException): void => {
				if (finished) return;
				stopUpstream();
				finish();
				streamController?.error(reason);
			};
			onClientAbort = (): void => {
				fail(new DOMException("The operation was aborted.", "AbortError"));
			};
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					streamController = controller;
				},
				async pull(controller) {
					if (pending !== null) {
						const chunk = pending;
						pending = null;
						controller.enqueue(chunk);
						return;
					}
					let next: Uint8Array | null;
					try {
						next = await readStreamChunk(reader);
					} catch (error) {
						fail(error instanceof Error ? error : new Error("the video stream failed"));
						return;
					}
					if (finished) return;
					if (next === null) {
						finish();
						controller.close();
						return;
					}
					total += next.byteLength;
					if (total > options.maxStreamBytes) {
						fail(new Error(`the video exceeds ${options.maxStreamBytes} bytes`));
						return;
					}
					controller.enqueue(next);
				},
				cancel() {
					stopUpstream();
					finish();
				},
			});
			return { kind: "content", stream, headers: contentDownloadHeaders(request.filename, request.mime) };
		},
	};
}
