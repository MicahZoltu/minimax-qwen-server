import type { SseEvent } from "./types.ts";

interface BufferedEvent {
	id: number;
	event: SseEvent;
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

export function encodeFrame(id: number, event: SseEvent): string {
	return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function parseLastEventId(header: string | null): number {
	if (header === null) return 0;
	const value = Number(header);
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

export class SseHub {
	private nextId = 1;
	private readonly buffer: BufferedEvent[] = [];
	private readonly subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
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
		this.write(encoder.encode(encodeFrame(id, event)));
		return id;
	}

	stream(req: Request): Response {
		const lastEventId = parseLastEventId(req.headers.get("last-event-id"));
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		const stream = new ReadableStream<Uint8Array>({
			start: (next) => {
				controller = next;
				this.subscribers.add(next);
				next.enqueue(encoder.encode(": connected\n\n"));
				for (const entry of this.buffer) {
					if (entry.id > lastEventId) {
						next.enqueue(encoder.encode(encodeFrame(entry.id, entry.event)));
					}
				}
				this.startHeartbeat();
			},
			cancel: () => {
				if (controller !== null) this.remove(controller);
				controller = null;
			},
		});
		req.signal.addEventListener("abort", () => {
			if (controller !== null) {
				this.remove(controller);
				controller = null;
			}
		});
		return new Response(stream, { headers: SSE_HEADERS });
	}

	private write(chunk: Uint8Array): void {
		for (const controller of [...this.subscribers]) {
			// A subscriber's controller throws only once its stream is closed or cancelled, so this boundary drops the dead subscriber rather than letting one closed stream abort delivery to the rest.
			try {
				controller.enqueue(chunk);
			} catch {
				this.remove(controller);
			}
		}
	}

	private remove(controller: ReadableStreamDefaultController<Uint8Array>): void {
		this.subscribers.delete(controller);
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
