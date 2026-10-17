import type { LogLevel } from "./types.ts";

export type LogFields = Record<string, unknown>;

export type LogSink = (line: string) => void;

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
};

const REDACTED = "[redacted]";

const SECRET_KEY = /token|password|secret|authorization|cookie|api[_-]?key|private[_-]?key/i;

export function parseLogLevel(value: string | undefined): LogLevel {
	if (value === "debug" || value === "info" || value === "warn" || value === "error") {
		return value;
	}
	return "info";
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactValue(value: unknown, depth: number): unknown {
	if (depth > 6) return "[deep]";
	if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
	if (value instanceof Error) return errorMessage(value);
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(entry, depth + 1);
	}
	return out;
}

function writeLineToStdout(line: string): void {
	process.stdout.write(line);
}

export class Logger {
	private readonly minLevel: LogLevel;
	private readonly sink: LogSink;

	constructor(minLevel: LogLevel, sink: LogSink) {
		this.minLevel = minLevel;
		this.sink = sink;
	}

	private write(
		level: LogLevel,
		message: string,
		fields?: LogFields,
		options: { redact?: boolean; force?: boolean } = {},
	): void {
		if (options.force !== true && LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
		const redact = options.redact !== false;
		const record: Record<string, unknown> = {
			ts: new Date().toISOString(),
			level,
			message,
		};
		if (fields !== undefined) {
			for (const [key, value] of Object.entries(fields)) {
				record[key] = redact && SECRET_KEY.test(key) ? REDACTED : redactValue(value, 0);
			}
		}
		this.sink(`${JSON.stringify(record)}\n`);
	}

	credential(message: string, fields?: LogFields): void {
		this.write("warn", message, fields, { redact: false, force: true });
	}

	debug(message: string, fields?: LogFields): void {
		this.write("debug", message, fields);
	}

	info(message: string, fields?: LogFields): void {
		this.write("info", message, fields);
	}

	warn(message: string, fields?: LogFields): void {
		this.write("warn", message, fields);
	}

	error(message: string, fields?: LogFields): void {
		this.write("error", message, fields);
	}
}

export function createLogger(minLevel: LogLevel, sink: LogSink): Logger {
	return new Logger(minLevel, sink);
}

export const logger = createLogger("info", writeLineToStdout);
