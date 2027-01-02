import { discardBody } from "./bounded-body.ts";
import { errorMessage } from "./logger.ts";
import { isUsableVideoId } from "./models/tela.ts";
import { redactText } from "./redaction.ts";
import { Semaphore } from "./semaphore.ts";

// An engine that accepts the connection and then never answers would hold its stream slot and the caller's response open indefinitely, so the connect and first-byte wait is bounded here while the transfer that follows is bounded by the size cap instead, because a slow client is not the engine's fault.
export const CONTENT_FIRST_BYTE_TIMEOUT_MS = 15_000;

// A reader returning the next chunk or null at end of stream keeps the stream type out of this module's own declarations, which the runtime types do not export under a name.
interface ChunkSource {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

interface ChunkReader extends ChunkSource {
	cancel(): Promise<void>;
}

async function readStreamChunk(reader: ChunkSource): Promise<Uint8Array | null> {
	const chunk = await reader.read();
	if (chunk.done) return null;
	return chunk.value ?? new Uint8Array();
}

// The filename reaches a Content-Disposition header, so a value carrying a quote, a semicolon, or a line break could end the disposition or add a header of its own; outputs are named from a generated job id, so a value this rule refuses is a defect in the control plane rather than something a client sent.
const USABLE_FILENAME = /^[A-Za-z0-9._-]{1,128}$/;

function requireUsableFilename(filename: string): string {
	if (!USABLE_FILENAME.test(filename)) {
		throw new Error("the video filename must be a single safe path segment");
	}
	return filename;
}

// The browser receives the control plane's own answer carrying the engine's bytes, so the header set is fixed here instead of relayed from the engine; `x-accel-buffering: no` asks a buffering reverse proxy to pass the stream on as it arrives, the way the event stream's own headers do.
function contentDownloadHeaders(filename: string, mime: string): Record<string, string> {
	return {
		"content-type": mime,
		"content-disposition": `attachment; filename="${filename}"`,
		"x-content-type-options": "nosniff",
		"cache-control": "private, max-age=0",
		"x-accel-buffering": "no",
	};
}

// The engine client reports an unreachable engine, an interrupted fetch, and a reset stream only by rejecting: an AbortError or TimeoutError for an interruption, a TypeError for a connection that could not be made, and an Error carrying the errno code a reset connection arrives with. Any other exception is a programming error and propagates rather than reading as an engine fault.
function isTransportFailure(error: unknown): boolean {
	if (error instanceof DOMException) return error.name === "AbortError" || error.name === "TimeoutError";
	if (error instanceof TypeError) return true;
	return error instanceof Error && "code" in error && typeof error.code === "string";
}

// One engine video for a caller the HTTP layer has already authorized.
// Precondition: the caller has authenticated the requester and established that this requester may have this video. The proxy authorizes nobody and knows nothing of ownership, so no caller that was refused upstream reaches the engine through it.
export interface ContentProxyRequest {
	// The identity the stream slots are shared out by, so one caller's slow reads cannot hold every slot.
	callerId: number;
	videoId: string;
	filename: string;
	mime: string;
	// The client's own abort signal: the upstream request and read are abandoned as soon as it fires.
	signal: AbortSignal;
}

// What a content request came to.
// Only "gone" says anything about the media itself. Every other refusal names the control plane's own condition, so a caller answering it keeps the client's own media verdict honest instead of reporting a video that no reading from the engine ever called missing.
export type ContentProxyOutcome =
	// The engine's bytes, already announced to the browser under the control plane's own headers.
	| { kind: "content"; stream: ReadableStream<Uint8Array>; headers: Record<string, string> }
	// The media is not there: the engine holds no such video, holds it not ready, or returned no bytes for it, or the id names no usable engine segment.
	| { kind: "gone"; reason: string }
	// This control plane holds no engine API key, so it cannot ask the engine anything.
	| { kind: "no-engine-key"; reason: string }
	// The engine could not be reached, did not answer within the first-byte deadline, or answered the request with a failure of its own.
	| { kind: "unreachable"; reason: string }
	// The client stopped the request before there was an answer to give it.
	| { kind: "aborted"; reason: string }
	| { kind: "too-large"; limitBytes: number }
	| { kind: "busy" };

// One engine video's bytes relayed to an authorized caller.
// Guarantees:
// - The answer is the control plane's own: the header set is fixed (the output's content type, an `attachment` disposition carrying the filename, `nosniff`, `private, max-age=0` cache control, and `x-accel-buffering: no`), no header the engine chose reaches the client, and no header the client sent travels upstream.
// - The video id addresses one segment of one engine path: it is validated against the engine's own id rule before the URL is built and encoded into that segment, so it can neither escape the segment nor alter the request.
// - The bytes are streamed, never buffered: one chunk is held at a time, and the upstream request and read are abandoned as soon as the client cancels or the request signal aborts.
// - A stream is capped at maxStreamBytes, and a caller holds at most one slot of the maxConcurrentStreams slots, so neither a runaway engine response nor one caller's slow reads exhaust the control plane.
// - The connect and first-byte wait is bounded by firstByteTimeoutMs, so an engine that accepts and never answers neither pins a slot nor goes unreported; the transfer after the first byte is bounded by the size cap alone.
// Failure: every outcome other than "content" is a returned value. Only a filename that is not a single safe segment is thrown on, because it is a defect in the control plane's own naming of its outputs rather than a condition of the request.
export interface ContentProxy {
	proxy(request: ContentProxyRequest): Promise<ContentProxyOutcome>;
}

export interface ContentProxyOptions {
	fetch: typeof fetch;
	baseUrl: () => string;
	apiKey: () => string | null;
	maxStreamBytes: number;
	maxConcurrentStreams: number;
	firstByteTimeoutMs: number;
}

// The stream slots are shared out per caller as well as in total, so one caller can hold at most one of them however slowly it reads and the other callers' downloads are never answered with the busy outcome on its account.
interface StreamSlots {
	acquire(callerId: number): boolean;
	release(callerId: number): void;
}

function createStreamSlots(maxConcurrentStreams: number): StreamSlots {
	const slots = new Semaphore(maxConcurrentStreams);
	const streaming = new Set<number>();
	return {
		acquire(callerId) {
			if (streaming.has(callerId)) return false;
			if (!slots.tryAcquire()) return false;
			streaming.add(callerId);
			return true;
		},
		release(callerId) {
			streaming.delete(callerId);
			slots.release();
		},
	};
}

const clientStopped = (): ContentProxyOutcome => ({ kind: "aborted", reason: "the client stopped the request" });

// The streaming phase: the first chunk is already in hand, so the response is handed back as a stream that enqueues it, pulls the rest as the browser asks for it, and ends the same way in every direction — closing on the engine's last byte, erroring when the cap is passed or the engine stops, and releasing its slot exactly once.
interface StreamPhase {
	reader: ChunkReader;
	first: Uint8Array;
	upstream: AbortController;
	signal: AbortSignal;
	maxStreamBytes: number;
	release: () => void;
}

function streamVideo(phase: StreamPhase): ReadableStream<Uint8Array> {
	let finished = false;
	let failure: Error | DOMException | null = null;
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let pending: Uint8Array | null = phase.first;
	let total = phase.first.byteLength;

	function stopUpstream(): void {
		phase.upstream.abort();
		void discardBody(() => phase.reader.cancel());
	}

	function finish(): void {
		if (finished) return;
		finished = true;
		phase.signal.removeEventListener("abort", abortStream);
		phase.release();
	}

	function fail(reason: Error | DOMException): void {
		if (finished) return;
		stopUpstream();
		finish();
		// A client that aborts before this stream's controller exists is answered by erroring the stream as soon as it does, so the browser is never handed a 200 that stops short.
		if (controller === null) failure = reason;
		else controller.error(reason);
	}

	function abortStream(): void {
		fail(new DOMException("The operation was aborted.", "AbortError"));
	}

	phase.signal.addEventListener("abort", abortStream, { once: true });
	return new ReadableStream<Uint8Array>({
		start(next) {
			controller = next;
			if (failure !== null) next.error(failure);
		},
		async pull(next) {
			if (pending !== null) {
				const chunk = pending;
				pending = null;
				next.enqueue(chunk);
				return;
			}
			let chunk: Uint8Array | null;
			try {
				chunk = await readStreamChunk(phase.reader);
			} catch (error) {
				fail(error instanceof Error ? error : new Error("the video stream failed"));
				return;
			}
			if (finished) return;
			if (chunk === null) {
				finish();
				next.close();
				return;
			}
			total += chunk.byteLength;
			if (total > phase.maxStreamBytes) {
				fail(new Error(`the video exceeds ${phase.maxStreamBytes} bytes`));
				return;
			}
			next.enqueue(chunk);
		},
		cancel() {
			stopUpstream();
			finish();
		},
	});
}

export function createContentProxy(options: ContentProxyOptions): ContentProxy {
	const slots = createStreamSlots(options.maxConcurrentStreams);

	return {
		async proxy(request: ContentProxyRequest): Promise<ContentProxyOutcome> {
			const filename = requireUsableFilename(request.filename);
			if (!isUsableVideoId(request.videoId)) {
				return { kind: "gone", reason: "the output has no usable video id" };
			}
			const apiKey = options.apiKey();
			if (apiKey === null || apiKey.length === 0) {
				return { kind: "no-engine-key", reason: "the control plane holds no engine API key to serve the video with" };
			}
			if (request.signal.aborted) return clientStopped();
			if (!slots.acquire(request.callerId)) return { kind: "busy" };

			const upstream = new AbortController();
			// The deadline signal bounds the connect and the wait for the first byte; it is disarmed once that byte arrives, so the transfer that follows is bounded by the size cap alone.
			const deadline = new AbortController();
			let expired = false;
			const deadlineTimer = setTimeout(() => {
				expired = true;
				deadline.abort();
			}, options.firstByteTimeoutMs);
			let reader: ChunkReader | null = null;
			let released = false;
			// While the request is opening, a client that leaves aborts the upstream request and cancels a read in flight; once the response streams, the stream's own handler answers the abort.
			const clientAbort = (): void => {
				upstream.abort();
				const active = reader;
				if (active !== null) void discardBody(() => active.cancel());
			};
			const release = (): void => {
				if (released) return;
				released = true;
				request.signal.removeEventListener("abort", clientAbort);
				clearTimeout(deadlineTimer);
				slots.release(request.callerId);
			};
			request.signal.addEventListener("abort", clientAbort, { once: true });

			// The engine client rejects an unreachable engine, an interrupted fetch, and a reset stream, so this classifies exactly those and names what the request met; a client that left and a deadline that ran out each read as their own reason.
			const didNotAnswer = (): ContentProxyOutcome => ({
				kind: "unreachable",
				reason: `the engine did not answer within ${options.firstByteTimeoutMs} ms`,
			});
			const unreachable = (error: unknown, detail: string): ContentProxyOutcome => {
				if (!isTransportFailure(error)) throw error;
				if (request.signal.aborted) return clientStopped();
				if (expired) return didNotAnswer();
				return { kind: "unreachable", reason: `${detail}: ${redactText(errorMessage(error))}` };
			};
			// Every refusal releases the slot before it is answered, and there is one place that does it; the outcome is built after the release, so a classification that turns out to be a programming defect releases the slot on its way out.
			const failed = (build: () => ContentProxyOutcome): ContentProxyOutcome => {
				release();
				return build();
			};

			const url = `${options.baseUrl().replace(/\/+$/, "")}/v1/videos/${encodeURIComponent(request.videoId)}/content`;
			let response: Response;
			try {
				response = await options.fetch(url, {
					method: "GET",
					headers: { authorization: `Bearer ${apiKey}` },
					redirect: "manual",
					signal: AbortSignal.any([upstream.signal, deadline.signal]),
				});
			} catch (error) {
				return failed(() => unreachable(error, "the engine could not be reached"));
			}
			if (response.status === 404 || response.status === 409) {
				await discardBody(() => response.body?.cancel());
				return failed(() => ({
					kind: "gone",
					reason: response.status === 404 ? "the video is no longer on the instance" : "the video is not ready on the instance",
				}));
			}
			if (!response.ok) {
				await discardBody(() => response.body?.cancel());
				return failed(() => ({ kind: "unreachable", reason: `the engine answered ${response.status} for the video` }));
			}
			const declared = response.headers.get("content-length");
			if (declared !== null) {
				const declaredBytes = Number(declared);
				if (Number.isFinite(declaredBytes) && declaredBytes > options.maxStreamBytes) {
					await discardBody(() => response.body?.cancel());
					return failed(() => ({ kind: "too-large", limitBytes: options.maxStreamBytes }));
				}
			}
			if (response.body === null) return failed(() => ({ kind: "gone", reason: "the engine returned no video content" }));

			const chunkReader = response.body.getReader();
			reader = chunkReader;
			let first: Uint8Array | null;
			try {
				first = await readStreamChunk(chunkReader);
			} catch (error) {
				return failed(() => unreachable(error, "the engine stopped sending the video"));
			}
			if (first === null) {
				if (request.signal.aborted) return failed(clientStopped);
				if (expired) return failed(didNotAnswer);
				return failed(() => ({ kind: "gone", reason: "the engine returned no video content" }));
			}
			// The first byte is in, so the deadline is done and the size cap is the transfer's only bound.
			clearTimeout(deadlineTimer);
			// A refusal this late still has an upstream read and a slot to give up before it is answered.
			const abandon = async (build: () => ContentProxyOutcome): Promise<ContentProxyOutcome> => {
				upstream.abort();
				await discardBody(() => chunkReader.cancel());
				return failed(build);
			};
			if (first.byteLength > options.maxStreamBytes) {
				return await abandon(() => ({ kind: "too-large", limitBytes: options.maxStreamBytes }));
			}
			if (request.signal.aborted) return await abandon(clientStopped);

			// The response now carries the bytes, so the client's abort belongs to the stream rather than to the open request.
			request.signal.removeEventListener("abort", clientAbort);
			return {
				kind: "content",
				stream: streamVideo({
					reader: chunkReader,
					first,
					upstream,
					signal: request.signal,
					maxStreamBytes: options.maxStreamBytes,
					release,
				}),
				headers: contentDownloadHeaders(filename, request.mime),
			};
		},
	};
}
