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

// Cancelling a body being discarded can itself reject — a reset connection or an already-errored stream — so the rejection is absorbed rather than replacing the outcome the caller already decided.
export async function discardBody(cancel: () => Promise<void> | undefined): Promise<void> {
	try {
		await cancel();
	} catch {}
}

// A declared length may size the initial body buffer only up to 1 MiB, which confines that seeded path to a body of at most that size that arrives whole in its seeding chunk.
// Nothing is allocated before bytes arrive and the seed is sized to the bytes that arrived, so a larger body collects chunks and pays the copy joinChunks makes; a higher ceiling would spare that copy for a body arriving whole in one chunk, but would let the buffer each in-flight read seeds reach the declared length.
const MAX_INITIAL_BODY_ALLOCATION_BYTES = 1024 * 1024;

// Only a whole number of bytes inside the limit can size the initial body buffer; any other declaration — missing, fractional, negative, or over the limit — leaves the read collecting chunks, and the observed total still bounds it. The allocation is capped at MAX_INITIAL_BODY_ALLOCATION_BYTES, and a body that outgrows the buffer joins the same chunk list.
function declaredCapacity(declaredBytes: number | null, limitBytes: number): number | null {
	if (declaredBytes === null) return null;
	if (!Number.isInteger(declaredBytes)) return null;
	if (declaredBytes < 0 || declaredBytes > limitBytes) return null;
	return Math.min(declaredBytes, MAX_INITIAL_BODY_ALLOCATION_BYTES);
}

// Chunks are joined in one allocation and one copy, instead of the join's buffer plus the second full copy a Uint8Array wrapper of it would make.
function joinChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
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
	const limitBytes = settings.limitBytes;
	const declared = source.headers.get("content-length");
	const declaredBytes = declared === null ? null : Number(declared);
	if (declaredBytes !== null && Number.isFinite(declaredBytes) && declaredBytes > limitBytes) {
		await discardBody(() => stream?.cancel());
		return { kind: "too-large" };
	}
	if (stream === null) return { kind: "bytes", bytes: new Uint8Array() };
	// A declared length seeds a bounded initial buffer, and a body that arrives whole in the chunk that seeds it is reported from that buffer without a join, at the cost of the one copy that fills the seed; a body that outgrows the buffer moves into the chunk list, and joinChunks above carries the cost a join would add.
	let pendingCapacity = declaredCapacity(declaredBytes, limitBytes);
	let body: Uint8Array | null = null;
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
			const arrived = chunk.value.byteLength;
			total += arrived;
			if (total > limitBytes) {
				await discardBody(() => reader.cancel());
				return { kind: "too-large" };
			}
			if (pendingCapacity !== null && total > 0) {
				// The buffer is sized to the bytes the first chunk delivered, never to the declared capacity itself, so a connection that declares a large body and then stalls holds only what it actually sent; a chunk that already outruns the declared capacity seeds no buffer and joins the chunk list, and either way the seed is spent by the first bytes that arrive.
				if (total <= pendingCapacity) body = new Uint8Array(total);
				pendingCapacity = null;
			}
			if (body !== null && total <= body.byteLength) {
				body.set(chunk.value, total - arrived);
				continue;
			}
			if (body !== null) {
				// The body outran the buffer seeded by its declared length, so what the buffer already holds moves into the chunk list and the rest of the read joins chunks the way a body with no declared length does.
				chunks.push(body.slice(0, total - arrived));
				body = null;
			}
			chunks.push(chunk.value);
		}
	} finally {
		armed?.clear();
	}
	// A body shorter than its declared length is reported at its observed size, so bytes that never arrived are not reported as zeros.
	if (body !== null) return { kind: "bytes", bytes: total === body.byteLength ? body : body.slice(0, total) };
	return { kind: "bytes", bytes: joinChunks(chunks, total) };
}
