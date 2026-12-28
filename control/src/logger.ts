import { redactFields, redactText } from "./redaction.ts";
import type { LogLevel } from "./types.ts";

export type LogFields = Record<string, unknown>;

export type LogSink = (line: string) => void;

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
};

export function parseLogLevel(value: string | undefined): LogLevel {
	if (value === "debug" || value === "info" || value === "warn" || value === "error") {
		return value;
	}
	return "info";
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class Logger {
	private readonly minLevel: LogLevel;
	private readonly sink: LogSink;
	private readonly retain: LogSink | null;

	constructor(minLevel: LogLevel, sink: LogSink, retain: LogSink | null) {
		this.minLevel = minLevel;
		this.sink = sink;
		this.retain = retain;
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
			message: redact ? redactText(message) : message,
		};
		if (fields !== undefined) {
			const output = redact ? redactFields(fields) : fields;
			for (const [key, value] of Object.entries(output)) {
				record[key] = value;
			}
		}
		const line = `${JSON.stringify(record)}\n`;
		this.sink(line);
		// A browser-visible copy must never carry the generated admin password that credential() logs unredacted for the operator, so only redacted records reach the retained sink and stdout stays the primary consumer.
		// Every redacted record reaches that sink, because the admin Logs view is where an operator reads what a request an internet caller can cause was refused for; bounding what a flood of such records costs is the caller's rate limit, not a per-line opt-out.
		if (redact && this.retain !== null) this.retain(line);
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
