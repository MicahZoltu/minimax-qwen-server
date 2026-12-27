import { isHostStatusError, parseHostState } from "../host-status.ts";
import { errorMessage } from "../logger.ts";
import { TELA_MODEL } from "../model-identity.ts";
import { scrubOperatorLocalValues, type OperatorLocalValues } from "../redaction.ts";
import { SshError, hostScriptCommand, isSshError } from "../remote/ssh.ts";
import type {
	Admission,
	AdmissionResult,
	ExecOptions,
	ExecResult,
	HostModelState,
	Job,
} from "../types.ts";

// A guard refusal carries the failure behind it rather than folding every refusal into hot VRAM, so an operator can tell VRAM pressure, an unreadable GPU probe, and a probe that never answered apart.
export type GuardRefusalReason = "vram" | "gpu-probe-failed" | "status-probe-failed";

export type GuardReport =
	| { ok: true; detail: string }
	| { ok: false; reason: GuardRefusalReason; detail: string };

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
	// The guard detail carries ssh's own stderr to the admission event every signed-in member reads, and ssh echoes the operator's key path, known-hosts file, and login user into it; the values are read when a refusal is scrubbed because the control key is stored after this provider is constructed and the login user comes from the instance record.
	operatorLocalValues: () => OperatorLocalValues;
	timeoutMs?: number;
}

const DEFAULT_GUARD_TIMEOUT_MS = 30_000;
// The guard detail reaches the admission event every signed-in member reads and stays in the SSE hub ring, so ssh's stderr is capped before the browser sees it; the scrub runs over the whole text before that cap and its marker are applied, because a configured value ending at the cap boundary would otherwise be followed by the marker's dot and escape the exact-value match.
const MAX_GUARD_STDERR_EXCERPT_CHARS = 300;

// host/status.sh guard_check answers its two refusals with their own exit codes: 1 when the GPU is over its warn threshold and 3 when nvidia-smi gave no usable memory reading.
const GUARD_VRAM_HOT_EXIT = 1;
const GUARD_PROBE_FAILED_EXIT = 3;

// A code outside the guard's two refusals was produced by the transport rather than by guard_check — ssh reports a dropped connection as 255 and the command runner reports a timeout as 124 — so those name a failed status probe instead of reporting a probe that never answered as VRAM pressure.
function guardRefusalReason(code: number): GuardRefusalReason {
	if (code === GUARD_VRAM_HOT_EXIT) return "vram";
	if (code === GUARD_PROBE_FAILED_EXIT) return "gpu-probe-failed";
	return "status-probe-failed";
}

function guardStderrExcerpt(stderr: string, operatorLocalValues: OperatorLocalValues): string {
	const scrubbed = scrubOperatorLocalValues(stderr, operatorLocalValues).trim();
	if (scrubbed.length <= MAX_GUARD_STDERR_EXCERPT_CHARS) return scrubbed;
	return `${scrubbed.slice(0, MAX_GUARD_STDERR_EXCERPT_CHARS)}...`;
}

export class SshHostStatusProvider implements HostStatusProvider {
	private readonly transport: GuardTransport;
	private readonly statusScript: string | (() => string);
	private readonly operatorLocalValues: () => OperatorLocalValues;
	private readonly timeoutMs: number;

	constructor(options: SshHostStatusOptions) {
		this.transport = options.transport;
		this.statusScript = options.statusScript;
		this.operatorLocalValues = options.operatorLocalValues;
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
			const detail = guardStderrExcerpt(result.stderr, this.operatorLocalValues());
			return {
				ok: false,
				reason: guardRefusalReason(result.code),
				detail: detail.length > 0 ? detail : `guard exit ${result.code}`,
			};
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
				return { ok: false, reason: guard.reason, detail: guard.detail };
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
