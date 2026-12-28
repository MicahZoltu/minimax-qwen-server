export interface ReadDeadline {
	at: number;
	now: () => number;
}

export interface BoundedReadOptions {
	limitBytes: number;
	deadline?: ReadDeadline;
}

export interface BoundedSource {
	headers: Headers;
	body: ReadableStream<Uint8Array> | null;
}

export type BoundedBytes =
	| { kind: "bytes"; bytes: Uint8Array }
	| { kind: "too-large" };

export type BoundedRead = BoundedBytes | { kind: "timed-out" };

interface ArmedDeadline {
	expiry: Promise<null>;
	clear(): void;
}

// The deadline is armed as a promise that every read races, because a client that stops sending bytes would otherwise hold the read open until it sends another chunk, which it need never do.
function armDeadline(deadline: ReadDeadline): ArmedDeadline {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const expiry = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), Math.max(0, deadline.at - deadline.now()));
	});
	return {
		expiry,
		clear() {
			if (timer !== null) clearTimeout(timer);
		},
	};
}

// Cancelling a body the read is discarding can itself reject — a reset connection or an already-errored stream — so the rejection is absorbed rather than replacing the result the read already classified.
async function discardBody(cancel: () => Promise<void> | undefined): Promise<void> {
	try {
		await cancel();
	} catch {
		// The classified outcome stands, because the body is being discarded either way.
	}
}

// Reads a body up to a byte limit; a declared or observed length over the limit stops the read and cancels the stream, so an oversized body is never buffered whole, and no read starts or waits past a supplied deadline.
export function readBoundedBody(source: BoundedSource, limitBytes: number): Promise<BoundedBytes>;
export function readBoundedBody(source: BoundedSource, options: BoundedReadOptions): Promise<BoundedRead>;
export async function readBoundedBody(
	source: BoundedSource,
	options: BoundedReadOptions | number,
): Promise<BoundedRead> {
	const settings = typeof options === "number" ? { limitBytes: options } : options;
	const stream = source.body;
	const declared = source.headers.get("content-length");
	if (declared !== null) {
		const length = Number(declared);
		if (Number.isFinite(length) && length > settings.limitBytes) {
			await discardBody(() => stream?.cancel());
			return { kind: "too-large" };
		}
	}
	if (stream === null) return { kind: "bytes", bytes: new Uint8Array() };
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = stream.getReader();
	const deadline = settings.deadline;
	const armed = deadline === undefined ? null : armDeadline(deadline);
	try {
		for (;;) {
			// The deadline is checked before a read is awaited as well as raced, so an expired budget never starts another read.
			if (deadline !== undefined && deadline.now() > deadline.at) {
				await discardBody(() => reader.cancel());
				return { kind: "timed-out" };
			}
			const chunk = armed === null ? await reader.read() : await Promise.race([reader.read(), armed.expiry]);
			if (chunk === null) {
				await discardBody(() => reader.cancel());
				return { kind: "timed-out" };
			}
			if (chunk.done) break;
			total += chunk.value.byteLength;
			if (total > settings.limitBytes) {
				await discardBody(() => reader.cancel());
				return { kind: "too-large" };
			}
			chunks.push(chunk.value);
		}
	} finally {
		armed?.clear();
	}
	return { kind: "bytes", bytes: new Uint8Array(Buffer.concat(chunks)) };
}
