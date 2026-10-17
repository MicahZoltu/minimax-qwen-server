import { errorMessage } from "../logger.ts";
import { isRecord } from "../massed/types.ts";
import { SshError, isSshError, shellQuote } from "../remote/ssh.ts";
import type { Admission, AdmissionResult, ExecOptions, ExecResult, Job, ModelId } from "../types.ts";

export interface GuardReport {
	ok: boolean;
	detail: string;
}

export interface HostModelStatus {
	name: string;
	running: boolean;
	health: "ok" | "starting" | "down";
}

export interface HostStatusReport {
	ready: boolean;
	guardOk: boolean;
	admit: boolean;
	models: HostModelStatus[];
}

export interface HostStatusProvider {
	guard(): Promise<GuardReport>;
	status(): Promise<HostStatusReport>;
}

export interface GuardTransport {
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
}

export interface SshHostStatusOptions {
	transport: GuardTransport;
	statusScript: string | (() => string);
	timeoutMs?: number;
}

const DEFAULT_GUARD_TIMEOUT_MS = 30_000;

const MODEL_NAMES: Record<ModelId, string> = {
	h3: "h3",
	qwen: "qwen-image",
	comfy: "comfy",
};

type JsonTextParseResult =
	| { readonly kind: "parsed"; readonly value: unknown }
	| { readonly kind: "not-json"; readonly description: string };

// JSON.parse reports malformed input only by throwing, so this thin boundary turns that failure into a typed result; any other exception is a programming error and propagates.
function parseJsonText(text: string): JsonTextParseResult {
	try {
		return { kind: "parsed", value: JSON.parse(text) };
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof RangeError) {
			return { kind: "not-json", description: error.message };
		}
		throw error;
	}
}

export function parseHostStatus(text: string): HostStatusReport {
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") {
		throw new SshError(`status.sh output was not valid JSON: ${parsed.description}`);
	}
	const payload = isRecord(parsed.value) ? parsed.value : {};
	const host = isRecord(payload.host) ? payload.host : {};
	const queueState = isRecord(host.queue) ? host.queue : {};
	const models = Array.isArray(payload.models) ? payload.models : [];
	const normalized: HostModelStatus[] = [];
	for (const entry of models) {
		if (!isRecord(entry)) continue;
		if (typeof entry.name !== "string") continue;
		const health =
			entry.health === "ok" || entry.health === "starting" || entry.health === "down"
				? entry.health
				: "down";
		normalized.push({
			name: entry.name,
			running: entry.running === true,
			health,
		});
	}
	return {
		ready: host.ready === true,
		guardOk: queueState.guard_ok === true,
		admit: queueState.admit === true,
		models: normalized,
	};
}

export class SshHostStatusProvider implements HostStatusProvider {
	private readonly transport: GuardTransport;
	private readonly statusScript: string | (() => string);
	private readonly timeoutMs: number;

	constructor(options: SshHostStatusOptions) {
		this.transport = options.transport;
		this.statusScript = options.statusScript;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS;
	}

	private scriptPath(): string {
		return typeof this.statusScript === "function" ? this.statusScript() : this.statusScript;
	}

	async guard(): Promise<GuardReport> {
		const result = await this.transport.exec(`${shellQuote(this.scriptPath())} --guard`, {
			timeoutMs: this.timeoutMs,
		});
		if (result.code !== 0) {
			const detail = result.stderr.trim();
			return { ok: false, detail: detail.length > 0 ? detail : `guard exit ${result.code}` };
		}
		return { ok: true, detail: "" };
	}

	async status(): Promise<HostStatusReport> {
		const result = await this.transport.exec(`${shellQuote(this.scriptPath())} --json`, {
			timeoutMs: this.timeoutMs,
		});
		if (result.code !== 0) throw new SshError(`status.sh failed with exit ${result.code}`);
		return parseHostStatus(result.stdout);
	}
}

export class HostAdmission implements Admission {
	private readonly provider: HostStatusProvider;

	constructor(provider: HostStatusProvider) {
		this.provider = provider;
	}

	async admit(job: Job): Promise<AdmissionResult> {
		try {
			const guard = await this.provider.guard();
			if (!guard.ok) {
				return { ok: false, reason: "vram", detail: guard.detail };
			}
			const status = await this.provider.status();
			if (!status.ready) {
				return { ok: false, reason: "instance-down", detail: "host not ready" };
			}
			if (!status.guardOk || !status.admit) {
				return { ok: false, reason: "vram", detail: "host reported vram hot" };
			}
			const model = status.models.find((entry) => entry.name === MODEL_NAMES[job.model]);
			if (model === undefined) {
				return {
					ok: false,
					reason: "model-down",
					detail: `no host status for ${MODEL_NAMES[job.model]}`,
				};
			}
			if (model.health !== "ok") {
				return {
					ok: false,
					reason: "model-down",
					detail: `${MODEL_NAMES[job.model]} health is ${model.health}`,
				};
			}
			return { ok: true };
		} catch (error) {
			if (!isSshError(error)) throw error;
			return { ok: false, reason: "instance-down", detail: errorMessage(error) };
		}
	}
}
