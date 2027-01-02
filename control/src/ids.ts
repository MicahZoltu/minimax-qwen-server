// Ids are ULIDs: the clock leads and a counter breaks ties within one millisecond, so every id one generator mints is unique and sorts by creation time.
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeBase32(value: bigint, length: number): string {
	let encoded = "";
	let remaining = value;
	for (let i = 0; i < length; i += 1) {
		const index = Number(remaining & 31n);
		encoded = ULID_ALPHABET.charAt(index) + encoded;
		remaining >>= 5n;
	}
	return encoded;
}

const RANDOM_MAX = 1n << 80n;

export interface IdGeneratorDependencies {
	now: () => number;
	randomBits: () => bigint;
}

export interface IdGenerator {
	next(): string;
}

export function createIdGenerator(dependencies: IdGeneratorDependencies): IdGenerator {
	let lastTime = 0;
	let lastRand = 0n;
	return {
		next(): string {
			const now = dependencies.now();
			if (now > lastTime) {
				lastTime = now;
				lastRand = dependencies.randomBits();
			} else {
				lastRand += 1n;
				if (lastRand >= RANDOM_MAX) {
					lastTime += 1;
					lastRand = dependencies.randomBits();
				}
			}
			return encodeBase32(BigInt(lastTime), 10) + encodeBase32(lastRand, 16);
		},
	};
}

export function randomIdBits(): bigint {
	const bytes = new Uint8Array(10);
	crypto.getRandomValues(bytes);
	let rand = 0n;
	for (const byte of bytes) rand = (rand << 8n) | BigInt(byte);
	return rand;
}

// newId is a zero-argument export for callers that only need one opaque id, so it is backed by a process-wide generator; the job store holds its own instance so job ids are not shared global state.
const standaloneIdGenerator = createIdGenerator({
	now: () => Date.now(),
	randomBits: randomIdBits,
});

export function newId(): string {
	return standaloneIdGenerator.next();
}
