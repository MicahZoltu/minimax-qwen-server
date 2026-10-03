import type { SseEvent } from "./types.ts";

interface BufferedEvent {
	id: number;
	event: SseEvent;
}

const RING_SIZE = 500;
const DEFAULT_HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();

function encodeFrame(id: number, event: SseEvent): string {
	return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseLastEventId(header: string | null): number {
	if (header === null) return 0;
	const value = Number(header);
	return Number.isFinite(value) && value >= 0 ? value : 0;
}

export class SseHub {
	private nextId = 1;
	private readonly buffer: BufferedEvent[] = [];
	private readonly subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
	private readonly heartbeatMs: number;

	constructor(heartbeatMs: number = DEFAULT_HEARTBEAT_MS) {
		this.heartbeatMs = heartbeatMs;
	}

	emit(event: SseEvent): void {
		const id = this.nextId++;
		this.buffer.push({ id, event });
		if (this.buffer.length > RING_SIZE) this.buffer.splice(0, this.buffer.length - RING_SIZE);
		const chunk = encoder.encode(encodeFrame(id, event));
		for (const controller of [...this.subscribers]) {
			try {
				controller.enqueue(chunk);
			} catch {
				this.subscribers.delete(controller);
			}
		}
	}

	stream(req: Request): Response {
		const lastEventId = parseLastEventId(req.headers.get("last-event-id"));
		const hub = this;
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		let heartbeat: ReturnType<typeof setInterval> | null = null;
		const stopHeartbeat = () => {
			if (heartbeat !== null) {
				clearInterval(heartbeat);
				heartbeat = null;
			}
		};
		const stream = new ReadableStream<Uint8Array>({
			start(next) {
				controller = next;
				hub.subscribers.add(next);
				next.enqueue(encoder.encode(": connected\n\n"));
				for (const entry of hub.buffer) {
					if (entry.id > lastEventId) next.enqueue(encoder.encode(encodeFrame(entry.id, entry.event)));
				}
				heartbeat = setInterval(() => {
					try {
						next.enqueue(encoder.encode(": ping\n\n"));
					} catch {
						stopHeartbeat();
						hub.subscribers.delete(next);
					}
				}, hub.heartbeatMs);
			},
			cancel() {
				stopHeartbeat();
				if (controller !== null) hub.subscribers.delete(controller);
			},
		});
		const remove = () => {
			stopHeartbeat();
			if (controller !== null) {
				hub.subscribers.delete(controller);
				try {
					controller.close();
				} catch {
					controller = null;
				}
			}
		};
		req.signal.addEventListener("abort", remove);
		return new Response(stream, {
			headers: {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			},
		});
	}
}
