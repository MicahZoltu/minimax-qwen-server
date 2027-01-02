import { describe, expect, test } from "bun:test";
import { DEFAULT_HEARTBEAT_MS, SseHub, type SseEventView } from "../src/sse.ts";
import type { SseEvent } from "../src/types.ts";

function reminder(minutesRemaining: number): SseEvent {
	return {
		type: "watchdog.reminder",
		minutesRemaining,
		deadline: "2026-01-01T00:00:00.000Z",
	};
}

function request(path: string, headers: Record<string, string> = {}): Request {
	return new Request(`https://localhost${path}`, { headers });
}

// Every subscriber the hub serves is authorized by whoever authenticated the request, so the tests that are about delivery authorize theirs and the ones about an ended session withdraw it.
const allow = (): boolean => true;

function bodyOf(res: Response): ReadableStream<Uint8Array> {
	if (res.body === null) throw new Error("expected a response body");
	return res.body;
}

interface ChunkReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

async function readChunks(reader: ChunkReader, count: number): Promise<string> {
	const decoder = new TextDecoder();
	let out = "";
	for (let i = 0; i < count; i += 1) {
		const { value, done } = await reader.read();
		if (done || value === undefined) break;
		out += decoder.decode(value, { stream: true });
	}
	return out;
}

interface Frame {
	id: number;
	event: string;
	data: unknown;
}

function frames(text: string): Frame[] {
	const out: Frame[] = [];
	for (const block of text.split("\n\n")) {
		if (block.length === 0 || block.startsWith(":")) continue;
		let id = -1;
		let event = "";
		let data = "";
		for (const line of block.split("\n")) {
			if (line.startsWith("id: ")) id = Number(line.slice(4));
			else if (line.startsWith("event: ")) event = line.slice(7);
			else if (line.startsWith("data: ")) data = line.slice(6);
		}
		if (event.length === 0) continue;
		out.push({ id, event, data: JSON.parse(data) });
	}
	return out;
}

describe("SseHub", () => {
	test("encodes id, event and data in each frame", async () => {
		const hub = new SseHub();
		const id = hub.emit(reminder(5));
		const reader = bodyOf(hub.stream(request("/api/events"), { authorized: allow })).getReader();
		try {
			const parsed = frames(await readChunks(reader, 2));
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.id).toBe(id);
			expect(parsed[0]?.event).toBe("watchdog.reminder");
			expect(parsed[0]?.data).toEqual(reminder(5));
		} finally {
			await reader.cancel();
		}
	});

	test("treats a malformed Last-Event-ID as zero and replays from the start", async () => {
		const hub = new SseHub();
		hub.emit(reminder(5));
		hub.emit(reminder(4));
		for (const header of ["abc", "-1", "3.5"]) {
			const reader = bodyOf(
				hub.stream(request("/api/events", { "last-event-id": header }), { authorized: allow }),
			).getReader();
			try {
				const parsed = frames(await readChunks(reader, 3));
				expect(parsed.map((frame) => frame.id)).toEqual([1, 2]);
			} finally {
				await reader.cancel();
			}
		}
	});

	test("assigns monotonically increasing event ids", () => {
		const hub = new SseHub();
		expect(hub.emit(reminder(5))).toBe(1);
		expect(hub.emit(reminder(4))).toBe(2);
		expect(hub.bufferedCount).toBe(2);
	});

	test("replays buffered events after Last-Event-ID", async () => {
		const hub = new SseHub();
		hub.emit(reminder(5));
		hub.emit(reminder(4));
		hub.emit(reminder(3));

		const res = hub.stream(request("/api/events", { "last-event-id": "1" }), { authorized: allow });
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const reader = bodyOf(res).getReader();
		try {
			const text = await readChunks(reader, 3);
			const parsed = frames(text);
			expect(parsed.map((frame) => frame.id)).toEqual([2, 3]);
			expect(parsed[0]?.event).toBe("watchdog.reminder");
			expect(parsed[1]?.data).toMatchObject({ minutesRemaining: 3 });
		} finally {
			await reader.cancel();
		}
	});

	test("bounds replay to the ring size", async () => {
		const hub = new SseHub(DEFAULT_HEARTBEAT_MS, 3);
		for (let i = 1; i <= 5; i += 1) hub.emit(reminder(i));
		expect(hub.bufferedCount).toBe(3);

		const reader = bodyOf(hub.stream(request("/api/events"), { authorized: allow })).getReader();
		try {
			const parsed = frames(await readChunks(reader, 4));
			expect(parsed.map((frame) => frame.id)).toEqual([3, 4, 5]);
		} finally {
			await reader.cancel();
		}
	});

	test("broadcasts live events to open subscribers", async () => {
		const hub = new SseHub();
		const reader = bodyOf(hub.stream(request("/api/events"), { authorized: allow })).getReader();
		try {
			expect(await readChunks(reader, 1)).toContain(": connected");
			expect(hub.subscriberCount).toBe(1);

			hub.emit(reminder(2));
			const parsed = frames(await readChunks(reader, 1));
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.event).toBe("watchdog.reminder");
			expect(parsed[0]?.data).toMatchObject({ minutesRemaining: 2 });
		} finally {
			await reader.cancel();
		}
		expect(hub.subscriberCount).toBe(0);
	});

	test("delivers only the events a subscriber's view keeps, on replay and live", async () => {
		const hub = new SseHub();
		hub.emit(reminder(5));
		hub.emit({ type: "instance.status", status: "ready" });
		const onlyStatus: SseEventView = (event) => (event.type === "watchdog.reminder" ? null : event);
		const reader = bodyOf(hub.stream(request("/api/events"), { view: onlyStatus, authorized: allow })).getReader();
		try {
			const replay = frames(await readChunks(reader, 2));
			expect(replay.map((frame) => frame.event)).toEqual(["instance.status"]);
			hub.emit(reminder(4));
			hub.emit({ type: "instance.status", status: "terminated" });
			const live = frames(await readChunks(reader, 1));
			expect(live.map((frame) => frame.event)).toEqual(["instance.status"]);
		} finally {
			await reader.cancel();
		}
	});

	// Ending a session closes the event stream: a subscriber whose authorization has ended receives nothing more, and the hub closes its stream on the next write rather than leaving a page receiving the shared events under a cookie that no longer authenticates.
	test("stops delivering to and closes a subscriber whose authorization ended", async () => {
		const hub = new SseHub();
		let authorized = true;
		const reader = bodyOf(
			hub.stream(request("/api/events"), { authorized: () => authorized }),
		).getReader();
		expect(await readChunks(reader, 1)).toContain(": connected");

		authorized = false;
		hub.emit(reminder(2));

		expect(await reader.read()).toMatchObject({ done: true });
		expect(hub.subscriberCount).toBe(0);
	});

	test("closes a subscriber whose authorization ended on the next heartbeat", async () => {
		const hub = new SseHub(5);
		let authorized = true;
		const reader = bodyOf(
			hub.stream(request("/api/events"), { authorized: () => authorized }),
		).getReader();
		expect(await readChunks(reader, 1)).toContain(": connected");

		authorized = false;

		expect(await reader.read()).toMatchObject({ done: true });
		expect(hub.subscriberCount).toBe(0);
	});

	test("emits ping heartbeat frames", async () => {
		const hub = new SseHub(5);
		const reader = bodyOf(hub.stream(request("/api/events"), { authorized: allow })).getReader();
		try {
			expect(await readChunks(reader, 1)).toContain(": connected");
			expect(await readChunks(reader, 1)).toContain(": ping");
		} finally {
			await reader.cancel();
		}
	});
});
