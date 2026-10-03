const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(data: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < data.length; i++) {
		c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
	name: string;
	data: Uint8Array;
}

interface CentralRecord {
	entry: ZipEntry;
	crc: number;
	offset: number;
}

const encoder = new TextEncoder();

function encode(value: string): Uint8Array {
	return encoder.encode(value);
}

class ByteWriter {
	private readonly chunks: Uint8Array[] = [];
	private size = 0;

	u16(value: number): void {
		const bytes = new Uint8Array(2);
		new DataView(bytes.buffer).setUint16(0, value & 0xffff, true);
		this.push(bytes);
	}

	u32(value: number): void {
		const bytes = new Uint8Array(4);
		new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
		this.push(bytes);
	}

	bytes(value: Uint8Array): void {
		this.push(value);
	}

	get offset(): number {
		return this.size;
	}

	finish(): Uint8Array {
		const out = new Uint8Array(this.size);
		let cursor = 0;
		for (const chunk of this.chunks) {
			out.set(chunk, cursor);
			cursor += chunk.length;
		}
		return out;
	}

	private push(value: Uint8Array): void {
		this.chunks.push(value);
		this.size += value.length;
	}
}

export function makeZip(entries: { name: string; data: Uint8Array | string }[]): Uint8Array {
	const prepared: ZipEntry[] = entries.map((entry) => ({
		name: entry.name,
		data: typeof entry.data === "string" ? encode(entry.data) : entry.data,
	}));

	const writer = new ByteWriter();
	const records: CentralRecord[] = [];

	for (const entry of prepared) {
		const nameBytes = encode(entry.name);
		const crc = crc32(entry.data);
		const offset = writer.offset;
		writer.u32(0x04034b50);
		writer.u16(20);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u32(crc);
		writer.u32(entry.data.length);
		writer.u32(entry.data.length);
		writer.u16(nameBytes.length);
		writer.u16(0);
		writer.bytes(nameBytes);
		writer.bytes(entry.data);
		records.push({ entry, crc, offset });
	}

	const centralStart = writer.offset;
	for (const record of records) {
		const nameBytes = encode(record.entry.name);
		writer.u32(0x02014b50);
		writer.u16(20);
		writer.u16(20);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u32(record.crc);
		writer.u32(record.entry.data.length);
		writer.u32(record.entry.data.length);
		writer.u16(nameBytes.length);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u16(0);
		writer.u32(0);
		writer.u32(record.offset);
		writer.bytes(nameBytes);
	}
	const centralEnd = writer.offset;

	writer.u32(0x06054b50);
	writer.u16(0);
	writer.u16(0);
	writer.u16(records.length);
	writer.u16(records.length);
	writer.u32(centralEnd - centralStart);
	writer.u32(centralStart);
	writer.u16(0);

	return writer.finish();
}
