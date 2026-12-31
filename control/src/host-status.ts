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

// The phases the host's own state record carries: the startup command writes awaiting-payload before any host script exists, bootstrap writes bootstrapping, ready, or failed, and the teardown writes draining and torn_down.
export type HostPhase = "awaiting-payload" | "bootstrapping" | "ready" | "failed" | "draining" | "torn_down";

const HOST_PHASES: readonly string[] = [
	"awaiting-payload",
	"bootstrapping",
	"ready",
	"failed",
	"draining",
	"torn_down",
];

export interface HostStateRecord {
	phase: HostPhase;
	ready: boolean;
	step: string;
	error: string | null;
}

// The record's error text reaches lastError, which every signed-in member reads, so it is bounded here the way the ssh, guard, and tunnel excerpts are.
const MAX_RECORD_ERROR_CHARS = 300;

function isHostPhase(value: string | undefined): value is HostPhase {
	return value !== undefined && HOST_PHASES.includes(value);
}

// The probe prints the fields the reconcile reads off the state record one per line, so this reader never sees the record itself, which carries the engine API key; a line the probe did not print is a defect in the probe rather than a state to report, so it fails the read.
export function parseHostStateRecord(text: string): HostStateRecord | null {
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		const separator = line.indexOf("=");
		if (separator <= 0) throw new HostStatusError(`host state record probe printed an unreadable line: ${line}`);
		fields.set(line.slice(0, separator), line.slice(separator + 1));
	}
	const state = fields.get("state");
	if (state === "missing") return null;
	if (state !== "present") {
		throw new HostStatusError(`host state record probe reported state ${state ?? "nothing"}`);
	}
	const phase = fields.get("phase");
	if (!isHostPhase(phase)) {
		throw new HostStatusError(`host state record carries phase ${phase ?? "nothing"}`);
	}
	const ready = fields.get("ready");
	if (ready !== "true" && ready !== "false") {
		throw new HostStatusError(`host state record carries ready ${ready ?? "nothing"}`);
	}
	const error = fields.get("error") ?? "";
	const bounded = error.length > MAX_RECORD_ERROR_CHARS ? `${error.slice(0, MAX_RECORD_ERROR_CHARS)}...` : error;
	return {
		phase,
		ready: ready === "true",
		step: fields.get("step") ?? "",
		error: bounded.length > 0 ? bounded : null,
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
