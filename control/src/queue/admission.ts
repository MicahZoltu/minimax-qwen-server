import { isHostStatusError, parseHostState } from "../host-status.ts";
import { errorMessage } from "../logger.ts";
import { TELA_MODEL } from "../model-identity.ts";
import { SshError, hostScriptCommand, isSshError } from "../remote/ssh.ts";
import type {
	Admission,
	AdmissionResult,
	ExecOptions,
	ExecResult,
	HostModelState,
	Job,
} from "../types.ts";

export interface GuardReport {
	ok: boolean;
	detail: string;
}

export interface HostStatusReport {
	ready: boolean;
	guardOk: boolean;
	admit: boolean;
	models: HostModelState[];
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
		const result = await this.transport.exec(hostScriptCommand(this.scriptPath(), ["--guard"]), {
			timeoutMs: this.timeoutMs,
		});
		if (result.code !== 0) {
			const detail = result.stderr.trim();
			return { ok: false, detail: detail.length > 0 ? detail : `guard exit ${result.code}` };
		}
		return { ok: true, detail: "" };
	}

	async status(): Promise<HostStatusReport> {
		const result = await this.transport.exec(hostScriptCommand(this.scriptPath(), ["--json"]), {
			timeoutMs: this.timeoutMs,
		});
		if (result.code !== 0) throw new SshError(`status.sh failed with exit ${result.code}`);
		return this.report(result.stdout);
	}

	// Admission reports a malformed host status as a transport failure, which is how the rest of the queue layer classifies anything the host failed to answer.
	private report(text: string): HostStatusReport {
		try {
			const state = parseHostState(text);
			return { ready: state.ready, guardOk: state.guardOk, admit: state.admit, models: state.models };
		} catch (error) {
			if (!isHostStatusError(error)) throw error;
			throw new SshError(error.message, { cause: error });
		}
	}
}

export class HostAdmission implements Admission {
	private readonly provider: HostStatusProvider;

	constructor(provider: HostStatusProvider) {
		this.provider = provider;
	}

	async admit(_job: Job): Promise<AdmissionResult> {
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
			const model = status.models.find((entry) => entry.name === TELA_MODEL);
			if (model === undefined) {
				return {
					ok: false,
					reason: "model-down",
					detail: `no host status for ${TELA_MODEL}`,
				};
			}
			if (model.health !== "ok") {
				return {
					ok: false,
					reason: "model-down",
					detail: `${TELA_MODEL} health is ${model.health}`,
				};
			}
			return { ok: true };
		} catch (error) {
			if (!isSshError(error)) throw error;
			return { ok: false, reason: "instance-down", detail: errorMessage(error) };
		}
	}
}
