import { MAX_RETAINED_LOG_LINES, MAX_RETAINED_LOG_LINE_CHARS } from "./constants.ts";

export interface LogBuffer {
	// Each stored line has its line terminator stripped, and a line cut at the per-line cap is marked with a trailing `...`.
	record(line: string): void;
	// The returned copy holds the newest retained lines in the order they were recorded, and a caller cannot use it to mutate the buffer.
	lines(): readonly string[];
}

function stripLineTerminator(line: string): string {
	if (line.endsWith("\r\n")) return line.slice(0, -2);
	if (line.endsWith("\n") || line.endsWith("\r")) return line.slice(0, -1);
	return line;
}

// The control plane keeps its own recent log lines in memory so a refusal that already scrolled past in stdout is still readable from the Logs view; nothing is persisted, so a restart starts with an empty buffer.
export function createLogBuffer(): LogBuffer {
	const entries: string[] = [];
	return {
		record(line: string): void {
			// The Logger terminates each line for the stdout sink, and the Logs view joins retained lines, so each stored line drops its terminator rather than leaving a blank line between it and the next.
			const text = stripLineTerminator(line);
			const retained = text.length > MAX_RETAINED_LOG_LINE_CHARS ? `${text.slice(0, MAX_RETAINED_LOG_LINE_CHARS)}...` : text;
			entries.push(retained);
			if (entries.length > MAX_RETAINED_LOG_LINES) entries.shift();
		},
		lines(): readonly string[] {
			return [...entries];
		},
	};
}
