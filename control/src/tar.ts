// A ustar encoder for the host payload. Bun.Archive records every file entry as 0644, which drops the executable bit, so the archive is written here where the mode is explicit.

const BLOCK_SIZE = 512;
const NAME_MAX = 100;
const PREFIX_MAX = 155;
const END_OF_ARCHIVE_BLOCKS = 2;
const MODE_BITS = 0o7777;

export interface TarEntry {
	name: string;
	bytes: Uint8Array;
	mode: number;
}

const encoder = new TextEncoder();

// A member the encoder cannot key is a refusal of what the caller handed it rather than a fault inside the encoder, so a caller that has to report it as its own named failure can tell it from a programming error, which this encoder reports as a plain `Error` and a fold over this class therefore rethrows.
export class TarError extends Error {
	constructor(message: string) {
		super(message);
		this.name = new.target.name;
	}
}

function paddedLength(size: number): number {
	const remainder = size % BLOCK_SIZE;
	return remainder === 0 ? size : size + (BLOCK_SIZE - remainder);
}

function writeText(header: Uint8Array, offset: number, text: string): void {
	header.set(encoder.encode(text), offset);
}

// Tar numbers are octal and NUL-terminated; a value that does not fit its field is a bug in the caller rather than something to truncate.
function writeOctalField(header: Uint8Array, offset: number, width: number, value: number): void {
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`tar field value is not a non-negative integer: ${value}`);
	}
	const digits = value.toString(8);
	if (digits.length > width - 1) throw new Error(`tar field overflow: ${value}`);
	writeText(header, offset, digits.padStart(width - 1, "0"));
	header[offset + width - 1] = 0;
}

function validateMode(mode: number): void {
	if (!Number.isInteger(mode) || mode < 0 || mode > MODE_BITS) {
		throw new Error(`tar entry mode is not permission bits: ${mode}`);
	}
}

function splitName(name: string): { prefix: string; name: string } {
	if (name.length === 0 || name.startsWith("/")) {
		throw new TarError(`tar entry name is not relative: ${name}`);
	}
	for (const segment of name.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			throw new TarError(`tar entry name has an unusable segment: ${name}`);
		}
	}
	if (encoder.encode(name).byteLength <= NAME_MAX) return { prefix: "", name };
	for (let index = name.length - 1; index > 0; index -= 1) {
		if (name[index] !== "/") continue;
		const prefix = name.slice(0, index);
		const rest = name.slice(index + 1);
		if (encoder.encode(prefix).byteLength <= PREFIX_MAX && encoder.encode(rest).byteLength <= NAME_MAX) {
			return { prefix, name: rest };
		}
	}
	throw new TarError(`tar entry name is too long: ${name}`);
}

function headerFor(entry: TarEntry): Uint8Array {
	const header = new Uint8Array(BLOCK_SIZE);
	const split = splitName(entry.name);
	validateMode(entry.mode);
	writeText(header, 0, split.name);
	writeOctalField(header, 100, 8, entry.mode);
	writeOctalField(header, 108, 8, 0);
	writeOctalField(header, 116, 8, 0);
	writeOctalField(header, 124, 12, entry.bytes.byteLength);
	writeOctalField(header, 136, 12, 0);
	header.fill(0x20, 148, 156);
	header[156] = 0x30;
	writeText(header, 257, "ustar");
	writeText(header, 263, "00");
	writeText(header, 345, split.prefix);
	let checksum = 0;
	for (const byte of header) checksum += byte;
	writeText(header, 148, checksum.toString(8).padStart(6, "0"));
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

export function createTar(entries: readonly TarEntry[]): Uint8Array {
	const headers = entries.map(headerFor);
	let total = END_OF_ARCHIVE_BLOCKS * BLOCK_SIZE;
	for (const entry of entries) {
		total += BLOCK_SIZE + paddedLength(entry.bytes.byteLength);
	}
	const archive = new Uint8Array(total);
	let offset = 0;
	for (const [index, entry] of entries.entries()) {
		const header = headers[index];
		if (header === undefined) throw new Error("tar header is missing");
		archive.set(header, offset);
		offset += BLOCK_SIZE;
		archive.set(entry.bytes, offset);
		offset += paddedLength(entry.bytes.byteLength);
	}
	return archive;
}
