import type { Store } from "./db.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class Logger {
	private readonly store: Store | null;

	constructor(store: Store | null = null) {
		this.store = store;
	}

	private write(level: LogLevel, message: string, fields?: LogFields): void {
		const record: Record<string, unknown> = { ts: new Date().toISOString(), level, message, ...fields };
		process.stdout.write(`${JSON.stringify(record)}\n`);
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

	appendJobLog(jobId: string, stream: "stdout" | "stderr", line: string): void {
		this.store?.appendJobLog(jobId, stream, line);
	}
}

export const logger = new Logger();
