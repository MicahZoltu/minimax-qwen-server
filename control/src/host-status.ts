import { parseJsonText } from "./json.ts";
import { isRecord } from "./models/support.ts";
import type { HostModelState, HostState } from "./types.ts";

export class HostStatusError extends Error {
	constructor(message: string, options: { cause?: unknown } = {}) {
		super(message, { cause: options.cause });
		this.name = new.target.name;
	}
}

export function isHostStatusError(error: unknown): error is HostStatusError {
	return error instanceof HostStatusError;
}

function parseHostModel(entry: Record<string, unknown>): HostModelState | null {
	if (typeof entry.name !== "string") return null;
	const health =
		entry.health === "ok" || entry.health === "starting" || entry.health === "down"
			? entry.health
			: "down";
	return {
		name: entry.name,
		container: typeof entry.container === "string" ? entry.container : entry.name,
		port: typeof entry.port === "number" ? entry.port : 0,
		running: entry.running === true,
		health,
		vramUsedMb: typeof entry.vram_used_mb === "number" ? entry.vram_used_mb : 0,
		vramUsedGb: typeof entry.vram_used_gb === "number" ? entry.vram_used_gb : 0,
	};
}

// The one reader of the status.sh document: the provisioner, admission, and the status view parse the host's wire format here, so no reader can drift about what the host reported.
export function parseHostState(text: string): HostState {
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") {
		throw new HostStatusError(`status.sh output was not valid JSON: ${parsed.description}`);
	}
	const payload = isRecord(parsed.value) ? parsed.value : {};
	const host = isRecord(payload.host) ? payload.host : {};
	const queueState = isRecord(host.queue) ? host.queue : {};
	const models: HostModelState[] = [];
	if (Array.isArray(payload.models)) {
		for (const entry of payload.models) {
			if (!isRecord(entry)) continue;
			const model = parseHostModel(entry);
			if (model === null) continue;
			models.push(model);
		}
	}
	return {
		phase: typeof host.phase === "string" ? host.phase : "unknown",
		step: typeof host.bootstrap_step === "string" ? host.bootstrap_step : null,
		ready: host.ready === true,
		error: typeof host.error === "string" ? host.error : null,
		guardOk: queueState.guard_ok === true,
		admit: queueState.admit === true,
		models,
	};
}
