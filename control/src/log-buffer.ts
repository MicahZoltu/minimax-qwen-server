import { MAX_RETAINED_LOG_LINES, MAX_RETAINED_LOG_LINE_CHARS } from "./constants.ts";

export interface LogBuffer {
	record(line: string): void;
	lines(): string[];
}

// The control plane keeps its own recent log lines in memory so a refusal that already scrolled past in stdout is still readable from the Logs tab; nothing is persisted, so a restart starts with an empty buffer.
export function createLogBuffer(): LogBuffer {
	const entries: string[] = [];
	return {
		record(line: string): void {
			const retained = line.length > MAX_RETAINED_LOG_LINE_CHARS ? line.slice(0, MAX_RETAINED_LOG_LINE_CHARS) : line;
			entries.push(retained);
			if (entries.length > MAX_RETAINED_LOG_LINES) entries.shift();
		},
		lines(): string[] {
			return [...entries];
		},
	};
}
