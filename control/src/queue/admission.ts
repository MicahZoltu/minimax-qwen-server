import { errorMessage } from "../logger.ts";
import { shellQuote } from "../remote/ssh.ts";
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

export function parseHostStatus(text: string): HostStatusReport {
	const parsed = JSON.parse(text) as {
		host?: { ready?: unknown; queue?: { guard_ok?: unknown; admit?: unknown } };
		models?: unknown;
	};
	const host = parsed.host ?? {};
	const queue = host.queue ?? {};
	const models = Array.isArray(parsed.models) ? parsed.models : [];
	const normalized: HostModelStatus[] = [];
	for (const entry of models) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.name !== "string") continue;
		const health =
			record.health === "ok" || record.health === "starting" || record.health === "down"
				? record.health
				: "down";
		normalized.push({
			name: record.name,
			running: record.running === true,
			health,
		});
	}
	return {
		ready: host.ready === true,
		guardOk: queue.guard_ok === true,
		admit: queue.admit === true,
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
		if (result.code !== 0) throw new Error(`status.sh failed with exit ${result.code}`);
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
		} catch (err) {
			return { ok: false, reason: "instance-down", detail: errorMessage(err) };
		}
	}
}
