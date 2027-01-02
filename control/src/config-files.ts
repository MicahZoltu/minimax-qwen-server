import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { parseJsonText } from "./json.ts";

export type ReadConfigText = (path: string) => string | null;
export type WriteConfigText = (path: string, contents: string) => void;

// The one refusal a configuration document reports: a stored value this build will not accept, named with what was wrong with it. Every caller folds this class alone, so a programming error fails fast instead of reading as a bad document.
export class ConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = new.target.name;
	}
}

// A directory's own entries become durable only by flushing the directory itself, so a rename or an unlink survives a power loss only once the directory holding the entry has been flushed.
export function syncDirectory(path: string): void {
	const descriptor = openSync(path, "r");
	try {
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

// The two filesystem operations every configuration file shares: a read that answers null for a file that is not there, and a write that replaces a file whole.
export interface ConfigFileAccess {
	readText: ReadConfigText;
	writeTextAtomic: WriteConfigText;
}

// A configuration file can carry credential material, so it is private from creation, and a crash mid-write must leave either the old document or the new one rather than a half-written file the next boot refuses, so the document lands in a temporary file beside its target, is flushed, and is renamed over it.
export function createConfigFileAccess(): ConfigFileAccess {
	let counter = 0;
	return {
		readText(path) {
			if (!existsSync(path)) return null;
			return readFileSync(path, "utf8");
		},
		writeTextAtomic(path, contents) {
			const directory = dirname(path);
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			counter += 1;
			const temporary = `${path}.${process.pid}.${counter}.tmp`;
			try {
				// The data is flushed before the rename, because a rename over a zero-length or half-written file would replace a configuration the deployment boots on with one it refuses.
				const descriptor = openSync(temporary, "w", 0o600);
				try {
					writeSync(descriptor, contents);
					fsyncSync(descriptor);
				} finally {
					closeSync(descriptor);
				}
				chmodSync(temporary, 0o600);
				renameSync(temporary, path);
			} finally {
				// A failed write or rename leaves the temporary file behind; after a successful one it is already gone.
				rmSync(temporary, { force: true });
			}
			syncDirectory(directory);
		},
	};
}

export interface ConfigDocumentSpec<Value> {
	path: string;
	// What the document is, named in the failure an unreadable or invalid file stops the caller with.
	label: string;
	seed(): Value;
	// A value the document refuses is reported with a ConfigurationError naming the field; the document adds the file it came from.
	validate(value: unknown): Value;
	serialize(value: Value): string;
}

// A configuration document read once at boot and written through whole on every change: an absent file is seeded, a file that cannot be read or fails its validation stops the caller with the reason instead of being overwritten, and a write replaces the document whole.
export interface ConfigDocument<Value> {
	load(): Value;
	save(value: Value): void;
}

// This fold names the file the validator refused content in and translates nothing else: a validator's ConfigurationError is the project's own refusal, while any other exception is a programming error that fails fast rather than reading as a bad document.
function validateDocument<Value>(spec: ConfigDocumentSpec<Value>, value: unknown): Value {
	try {
		return spec.validate(value);
	} catch (error) {
		if (error instanceof ConfigurationError) {
			throw new ConfigurationError(`${spec.label} at ${spec.path}: ${error.message}`);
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
				// The parser's own message quotes the text it failed on, and a configuration file carries password and Tela-secret hashes, so the fault is named without echoing any of it.
				throw new ConfigurationError(`${spec.label} at ${spec.path} is not valid JSON`);
			}
			return validateDocument(spec, parsed.value);
		},
		save(value) {
			files.writeTextAtomic(spec.path, spec.serialize(value));
		},
	};
}
