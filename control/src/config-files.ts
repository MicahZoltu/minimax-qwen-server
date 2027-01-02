import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseJsonText } from "./json.ts";

export type ReadConfigText = (path: string) => string | null;
export type WriteConfigText = (path: string, contents: string) => void;

// The two filesystem operations every configuration file shares: a read that answers null for a file that is not there, and a write that replaces a file whole.
export interface ConfigFileAccess {
	readText: ReadConfigText;
	writeTextAtomic: WriteConfigText;
}

// A configuration file can carry credential material, so it is private from creation, and a crash mid-write must leave either the old document or the new one rather than a half-written file the next boot refuses, so the document lands in a temporary file beside its target and is renamed over it.
export function createConfigFileAccess(): ConfigFileAccess {
	let counter = 0;
	return {
		readText(path) {
			if (!existsSync(path)) return null;
			return readFileSync(path, "utf8");
		},
		writeTextAtomic(path, contents) {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			counter += 1;
			const temporary = `${path}.${process.pid}.${counter}.tmp`;
			writeFileSync(temporary, contents, { mode: 0o600 });
			chmodSync(temporary, 0o600);
			try {
				renameSync(temporary, path);
			} finally {
				// A failed rename leaves the temporary file behind; after a successful one it is already gone.
				rmSync(temporary, { force: true });
			}
		},
	};
}

export interface ConfigDocumentSpec<Value> {
	path: string;
	// What the document is, named in the failure an unreadable or invalid file stops the caller with.
	label: string;
	seed(): Value;
	validate(value: unknown): Value;
	serialize(value: Value): string;
}

// A configuration document read once at boot and written through whole on every change: an absent file is seeded, a file that cannot be read or fails its validation stops the caller with the reason instead of being overwritten, and a write replaces the document whole.
export interface ConfigDocument<Value> {
	load(): Value;
	save(value: Value): void;
}

// The document's validator reports an invalid file only by throwing a plain Error, so this boundary names the file it validated; any other exception is a programming error and propagates.
function validateDocument<Value>(spec: ConfigDocumentSpec<Value>, value: unknown): Value {
	try {
		return spec.validate(value);
	} catch (error) {
		if (error instanceof Error && error.constructor === Error) {
			throw new Error(`${spec.label} at ${spec.path} is invalid: ${error.message}`);
		}
		throw error;
	}
}

export function createConfigDocument<Value>(
	spec: ConfigDocumentSpec<Value>,
	files: ConfigFileAccess,
): ConfigDocument<Value> {
	return {
		load() {
			const text = files.readText(spec.path);
			if (text === null) {
				const seeded = spec.seed();
				files.writeTextAtomic(spec.path, spec.serialize(seeded));
				return seeded;
			}
			const parsed = parseJsonText(text);
			if (parsed.kind === "not-json") {
				throw new Error(`${spec.label} at ${spec.path} is not valid JSON: ${parsed.description}`);
			}
			return validateDocument(spec, parsed.value);
		},
		save(value) {
			files.writeTextAtomic(spec.path, spec.serialize(value));
		},
	};
}
