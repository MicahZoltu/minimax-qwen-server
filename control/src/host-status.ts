// Two readers of the host's own reporting live here, and they fail differently on purpose: `parseHostState` reads the status document a running host writes and defaults every field it cannot bind, because a partial answer still names the phase and the models, while `parseHostStateRecord` reads what the control plane's own probe printed about the state record and throws on anything it cannot bind, because a reading it guessed at could tear down a healthy instance.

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
const HOST_PHASES = [
	"awaiting-payload",
	"bootstrapping",
	"ready",
	"failed",
	"draining",
	"torn_down",
] as const;

export type HostPhase = (typeof HOST_PHASES)[number];

export interface HostStateRecord {
	phase: HostPhase;
	ready: boolean;
	step: string;
	error: string | null;
	// Whether the payload archive and the secrets document the control plane pushed are still on the instance: a ready instance that lost either cannot come back on its own, and the reconcile pushes both again.
	archivePresent: boolean;
	secretsPresent: boolean;
}

// Both readers here read what the instance reports of itself, and that text reaches lastError, which every signed-in member reads, a dashboard error, or a line the control plane logs, so each value is bounded here the way the ssh, guard, and tunnel excerpts are.
const MAX_HOST_TEXT_CHARS = 300;

function isHostPhase(value: string | undefined): value is HostPhase {
	return HOST_PHASES.some((phase) => phase === value);
}

function boundedHostText(text: string): string {
	return text.length > MAX_HOST_TEXT_CHARS ? `${text.slice(0, MAX_HOST_TEXT_CHARS)}...` : text;
}

// The probe prints the fields the reconcile reads off the state record one per line, so this reader never sees the record itself, which carries the engine API key; a line the probe did not print is a defect in the probe rather than a state to report, so it fails the read, while an instance that holds no record at all answers null because the reconcile can still push one to it.
export function parseHostStateRecord(text: string): HostStateRecord | null {
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		const separator = line.indexOf("=");
		if (separator <= 0) {
			throw new HostStatusError(`host state record probe printed an unreadable line: ${boundedHostText(line)}`);
		}
		fields.set(line.slice(0, separator), line.slice(separator + 1));
	}
	const state = fields.get("state");
	if (state === "missing") return null;
	// A record that is on the instance but could not be sourced is its own reading: taking it for an absent one would push the payload to an instance that holds it and count the pushes towards a teardown.
	if (state === "unreadable") {
		throw new HostStatusError("the instance's state record is unreadable");
	}
	if (state !== "present") {
		throw new HostStatusError(`host state record probe reported state ${boundedHostText(state ?? "nothing")}`);
	}
	const phase = fields.get("phase");
	if (!isHostPhase(phase)) {
		throw new HostStatusError(`host state record carries phase ${boundedHostText(phase ?? "nothing")}`);
	}
	const ready = fields.get("ready");
	if (ready !== "true" && ready !== "false") {
		throw new HostStatusError(`host state record carries ready ${boundedHostText(ready ?? "nothing")}`);
	}
	const error = boundedHostText(fields.get("error") ?? "");
	return {
		phase,
		ready: ready === "true",
		step: boundedHostText(fields.get("step") ?? ""),
		error: error.length > 0 ? error : null,
		archivePresent: presenceField(fields, "archive"),
		secretsPresent: presenceField(fields, "secrets"),
	};
}

function presenceField(fields: Map<string, string>, name: string): boolean {
	const value = fields.get(name);
	if (value === "present") return true;
	if (value === "missing") return false;
	throw new HostStatusError(`host state record probe reported ${name} ${boundedHostText(value ?? "nothing")}`);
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
		step: typeof host.bootstrap_step === "string" ? boundedHostText(host.bootstrap_step) : null,
		ready: host.ready === true,
		error: typeof host.error === "string" ? boundedHostText(host.error) : null,
		guardOk: queueState.guard_ok === true,
		admit: queueState.admit === true,
		models,
	};
}
