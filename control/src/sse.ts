import type { Output, OutputView, SseEvent } from "./types.ts";

export type SseEventView = (event: SseEvent) => SseEvent | null;

// The one builder of an output's API view: it names the output by its id, filename, size, state, and owner and never by its engine video id, so the REST routes and every producer of an output event build the view here rather than shaping one by hand.
export function outputView(output: Output, owner: string): OutputView {
	return {
		id: output.id,
		jobId: output.jobId,
		ownerUserId: output.ownerUserId,
		owner,
		model: output.model,
		filename: output.filename,
		mime: output.mime,
		sizeBytes: output.sizeBytes,
		state: output.state,
		createdAt: output.createdAt,
	};
}

interface BufferedEvent {
	id: number;
	event: SseEvent;
}

interface Subscriber {
	controller: ReadableStreamDefaultController<Uint8Array>;
	view: SseEventView;
	// Re-checked on every write, because ending a session closes the event stream: a stream opened before a logout, an expiry, a password reset, or the account being disabled must stop receiving events the moment that authorization ends.
	authorized: () => boolean;
}

export interface SseStreamOptions {
	// The events this subscriber may see; the identity view delivers every event.
	view?: SseEventView;
	// Whether the subscriber is still authorized to receive anything at all.
	authorized: () => boolean;
}

export const RING_SIZE = 500;
export const DEFAULT_HEARTBEAT_MS = 15_000;

export const SSE_HEADERS: Record<string, string> = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-cache, no-transform",
	connection: "keep-alive",
	"x-accel-buffering": "no",
};

const encoder = new TextEncoder();

function encodeFrame(id: number, event: SseEvent): string {
	return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseLastEventId(header: string | null): number {
	if (header === null) return 0;
	const value = Number(header);
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

const passThrough: SseEventView = (event) => event;

export class SseHub {
	private nextId = 1;
	private readonly buffer: BufferedEvent[] = [];
	private readonly subscribers = new Set<Subscriber>();
	private readonly heartbeatMs: number;
	private readonly ringSize: number;
	private heartbeat: ReturnType<typeof setInterval> | null = null;

	constructor(heartbeatMs: number = DEFAULT_HEARTBEAT_MS, ringSize: number = RING_SIZE) {
		this.heartbeatMs = heartbeatMs;
		this.ringSize = ringSize;
	}

	get subscriberCount(): number {
		return this.subscribers.size;
	}

	get bufferedCount(): number {
		return this.buffer.length;
	}

	emit(event: SseEvent): number {
		const id = this.nextId++;
		this.buffer.push({ id, event });
		if (this.buffer.length > this.ringSize) {
			this.buffer.splice(0, this.buffer.length - this.ringSize);
		}
		for (const subscriber of [...this.subscribers]) {
			const visible = subscriber.view(event);
			if (visible !== null) {
				this.deliver(subscriber, encoder.encode(encodeFrame(id, visible)));
			}
		}
		return id;
	}

	stream(req: Request, options: SseStreamOptions): Response {
		const view = options.view ?? passThrough;
		const lastEventId = parseLastEventId(req.headers.get("last-event-id"));
		let subscriber: Subscriber | null = null;
		const stream = new ReadableStream<Uint8Array>({
			start: (next) => {
				subscriber = { controller: next, view, authorized: options.authorized };
				this.subscribers.add(subscriber);
				next.enqueue(encoder.encode(": connected\n\n"));
				for (const entry of this.buffer) {
					if (entry.id <= lastEventId) continue;
					const visible = view(entry.event);
					if (visible !== null) {
						next.enqueue(encoder.encode(encodeFrame(entry.id, visible)));
					}
				}
				this.startHeartbeat();
			},
			cancel: () => {
				if (subscriber !== null) this.remove(subscriber);
				subscriber = null;
			},
		});
		req.signal.addEventListener("abort", () => {
			if (subscriber !== null) {
				this.remove(subscriber);
				subscriber = null;
			}
		});
		return new Response(stream, { headers: SSE_HEADERS });
	}

	private write(chunk: Uint8Array): void {
		for (const subscriber of [...this.subscribers]) this.deliver(subscriber, chunk);
	}

	// Every write asks the subscriber's own authorization first: a session that ended stops receiving the shared instance's events and has its stream closed, on the next event or on the next heartbeat, because the hub remains the only bridge between the shared events and a page whose cookie no longer authenticates.
	private deliver(subscriber: Subscriber, chunk: Uint8Array): void {
		if (!subscriber.authorized()) {
			this.closeSubscriber(subscriber);
			return;
		}
		this.writeTo(subscriber, chunk);
	}

	private closeSubscriber(subscriber: Subscriber): void {
		this.remove(subscriber);
		// A controller reports a stream that is already closed or cancelled only by throwing, and the subscriber is gone either way.
		try {
			subscriber.controller.close();
		} catch {}
	}

	private writeTo(subscriber: Subscriber, chunk: Uint8Array): void {
		// A subscriber's controller throws only once its stream is closed or cancelled, so this boundary drops the dead subscriber rather than letting one closed stream abort delivery to the rest.
		try {
			subscriber.controller.enqueue(chunk);
		} catch {
			this.remove(subscriber);
		}
	}

	private remove(subscriber: Subscriber): void {
		this.subscribers.delete(subscriber);
		if (this.subscribers.size === 0) this.stopHeartbeat();
	}

	private startHeartbeat(): void {
		if (this.heartbeat !== null) return;
		this.heartbeat = setInterval(() => {
			this.write(encoder.encode(": ping\n\n"));
		}, this.heartbeatMs);
	}

	private stopHeartbeat(): void {
		if (this.heartbeat === null) return;
		clearInterval(this.heartbeat);
		this.heartbeat = null;
	}
}
