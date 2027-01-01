import { describe, expect, test } from "bun:test";
import { TarError, createTar } from "../src/tar.ts";

interface ParsedEntry {
	name: string;
	mode: number;
	bytes: Uint8Array;
}

const decoder = new TextDecoder();

function fieldText(header: Uint8Array, offset: number, width: number): string {
	return decoder.decode(header.subarray(offset, offset + width)).replace(/\0.*$/, "");
}

function fieldValue(header: Uint8Array, offset: number, width: number): number {
	return Number.parseInt(fieldText(header, offset, width), 8);
}

// A reader for the archive the encoder writes: it walks headers and data blocks and checks each header's own checksum, so a wrong field or a wrong padding shows up.
function parseTar(archive: Uint8Array): ParsedEntry[] {
	const entries: ParsedEntry[] = [];
	let offset = 0;
	while (offset + 512 <= archive.byteLength) {
		const header = archive.subarray(offset, offset + 512);
		const name = fieldText(header, 0, 100);
		if (name.length === 0) break;
		const prefix = fieldText(header, 345, 155);
		const size = fieldValue(header, 124, 12);
		let checksum = 0;
		for (const [index, byte] of header.entries()) {
			checksum += index >= 148 && index < 156 ? 0x20 : byte;
		}
		expect(fieldValue(header, 148, 8)).toBe(checksum);
		expect(fieldText(header, 257, 6)).toBe("ustar");
		const start = offset + 512;
		entries.push({
			name: prefix.length > 0 ? `${prefix}/${name}` : name,
			mode: fieldValue(header, 100, 8),
			bytes: archive.subarray(start, start + size),
		});
		offset = start + Math.ceil(size / 512) * 512;
	}
	return entries;
}

function thrownBy(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to throw");
}

describe("createTar", () => {
	test("records each entry's name, mode, and bytes", () => {
		const archive = createTar([
			{ name: "host/status.sh", bytes: new TextEncoder().encode("#!/bin/bash\necho ok\n"), mode: 0o755 },
			{ name: "host/notes.txt", bytes: new TextEncoder().encode("hi"), mode: 0o644 },
		]);

		const entries = parseTar(archive);

		expect(entries.map((entry) => entry.name)).toEqual(["host/status.sh", "host/notes.txt"]);
		expect(entries.map((entry) => entry.mode)).toEqual([0o755, 0o644]);
		expect(decoder.decode(entries[0]?.bytes)).toBe("#!/bin/bash\necho ok\n");
		expect(decoder.decode(entries[1]?.bytes)).toBe("hi");
	});

	test("ends with two zero blocks and pads a partial data block", () => {
		const archive = createTar([{ name: "host/a.sh", bytes: new Uint8Array([1, 2, 3]), mode: 0o755 }]);

		expect(archive.byteLength).toBe(512 + 512 + 1024);
		expect(archive.subarray(512 + 3, 1024).every((byte) => byte === 0)).toBe(true);
		expect(archive.subarray(1024).every((byte) => byte === 0)).toBe(true);
	});

	test("splits a path longer than the name field into prefix and name", () => {
		const long = `host/${"d".repeat(80)}/${"f".repeat(80)}.sh`;
		const archive = createTar([{ name: long, bytes: new Uint8Array([7]), mode: 0o755 }]);

		const entries = parseTar(archive);

		expect(entries.map((entry) => entry.name)).toEqual([long]);
		expect(entries[0]?.mode).toBe(0o755);
	});

	test("refuses a name it cannot store", () => {
		expect(() => createTar([{ name: "/host/a.sh", bytes: new Uint8Array(), mode: 0o755 }])).toThrow(/not relative/);
		expect(() => createTar([{ name: "host/../a.sh", bytes: new Uint8Array(), mode: 0o755 }])).toThrow(
			/unusable segment/,
		);
	});

	// A value that does not fit its field is a bug in the caller of the encoder rather than a member name it cannot key, so it throws outside `TarError` and the fold that reports a member name as an archiving fault rethrows it instead.
	test("reports an internal field invariant outside the class a caller folds as a refusal of its data", () => {
		const failure = thrownBy(() => createTar([{ name: "host/a.sh", bytes: new Uint8Array(), mode: 0o100755 }]));

		expect(failure instanceof Error).toBe(true);
		expect(failure instanceof TarError).toBe(false);
	});

	test("refuses a mode carrying bits above permission bits", () => {
		expect(() => createTar([{ name: "host/a.sh", bytes: new Uint8Array(), mode: 0o100755 }])).toThrow(
			/permission bits/,
		);
		for (const mode of [-1, 1.5]) {
			expect(() => createTar([{ name: "host/a.sh", bytes: new Uint8Array(), mode }])).toThrow(
				/permission bits/,
			);
		}
	});
});
