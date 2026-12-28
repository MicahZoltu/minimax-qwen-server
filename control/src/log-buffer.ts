import { MAX_RETAINED_LOG_LINES, MAX_RETAINED_LOG_LINE_CHARS } from "./constants.ts";

// `lines()` returns the newest retained records in the order they were recorded, as a copy a caller cannot use to mutate the buffer, with the line terminator stripped from each record and any record cut at the per-line cap marked by a trailing `...`.
export interface LogBuffer {
	record(line: string): void;
	lines(): string[];
}

function stripLineTerminator(line: string): string {
	if (line.endsWith("\r\n")) return line.slice(0, -2);
	if (line.endsWith("\n") || line.endsWith("\r")) return line.slice(0, -1);
	return line;
}

// The control plane keeps its own recent log lines in memory so a refusal that already scrolled past in stdout is still readable from the Logs tab; nothing is persisted, so a restart starts with an empty buffer.
export function createLogBuffer(): LogBuffer {
	const entries: string[] = [];
	return {
		record(line: string): void {
			// The Logger terminates each line for the stdout sink, and the Logs view joins retained lines, so each stored line drops its terminator to avoid blank lines between records.
			const text = stripLineTerminator(line);
			const retained = text.length > MAX_RETAINED_LOG_LINE_CHARS ? `${text.slice(0, MAX_RETAINED_LOG_LINE_CHARS)}...` : text;
			entries.push(retained);
			if (entries.length > MAX_RETAINED_LOG_LINES) entries.shift();
		},
		lines(): string[] {
			return [...entries];
		},
	};
}
