import { existsSync, rmSync } from "node:fs";
import type { SshTarget, SshTunnels, TunnelHandle, TunnelName, TunnelSpec } from "../types.ts";
import { sshSecurityArgs, type Sleep, type SshSecurityOptions } from "./ssh.ts";

const MAX_STDERR_EXCERPT_CHARS = 300;
const MASTER_EXIT_WAIT_MS = 5_000;
// The wait has to outrun the SSH connect timeout so a connection that genuinely fails arrives as ssh's own stderr instead of a bare timeout.
const MASTER_CHECK_ATTEMPTS = 60;
const MASTER_CHECK_INTERVAL_MS = 500;

const OPERATOR_LOCAL_PLACEHOLDERS = {
	privateKeyPath: "<private key path>",
	controlPath: "<control socket path>",
	knownHostsPath: "<known hosts path>",
	loginUser: "<login user>",
} as const;

const PATH_SHAPED_PLACEHOLDER = "<local path>";

export type KillSignal = "SIGTERM" | "SIGKILL";

export interface SpawnedProcess {
	readonly pid: number | null;
	readonly exited: Promise<number>;
	// Omitting the signal sends the default termination signal; naming one lets the master-close path escalate past a master that ignored SIGTERM.
	kill(signal?: KillSignal): void;
	// Resolves only once the process has exited and its stderr has reached end of stream, carrying a capped excerpt of what it wrote there and an empty string when it wrote nothing; a `-M -N` master never closes stderr while it lives, so a caller awaits this only after the process is gone. A pipe torn down with the process it belongs to ends the read instead of failing it, so this rejects only when the stderr read fails for another reason, and that failure surfaces to the caller that awaits this.
	diagnostics(): Promise<string>;
}

export interface ProcessSpawner {
	spawn(argv: string[]): SpawnedProcess;
}

export class BunProcessSpawner implements ProcessSpawner {
	spawn(argv: string[]): SpawnedProcess {
		let proc: Bun.Subprocess<"ignore", "ignore", "pipe">;
		try {
			proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`failed to run ${argv[0] ?? "command"}: ${detail}`);
		}
		const decoder = new TextDecoder();
		const reader = proc.stderr.getReader();
		let rawStderr = "";
		const drained = (async () => {
			for (;;) {
				const chunk = await readStderrChunk(reader);
				if (chunk.kind === "ended") break;
				rawStderr = appendExcerpt(rawStderr, decoder.decode(chunk.bytes, { stream: true }));
			}
			// The loop decodes each chunk with stream: true, so a character split across the last chunks stays inside the decoder until this closing flush.
			rawStderr = appendExcerpt(rawStderr, decoder.decode());
		})();
		// A stderr read failure reaches whoever awaits diagnostics(), and this handler keeps the same rejection from surfacing as an unhandled rejection when nobody awaits it.
		void drained.catch(() => {});
		return {
			pid: proc.pid,
			exited: proc.exited,
			kill: (signal) => {
				if (signal === undefined) {
					proc.kill();
					return;
				}
				proc.kill(signal);
			},
			diagnostics: async () => {
				await proc.exited;
				await drained;
				return stderrExcerpt(rawStderr);
			},
		};
	}
}

export interface TunnelManagerOptions {
	target: SshTarget;
	security: SshSecurityOptions;
	tunnels: SshTunnels;
	spawner: ProcessSpawner;
	controlPath: string;
	sleep: Sleep;
	masterCheckAttempts?: number;
	masterCheckIntervalMs?: number;
}

interface TunnelEntry {
	spec: TunnelSpec;
	process: SpawnedProcess;
}

interface OperatorLocalValues {
	readonly privateKeyPath: string;
	readonly controlPath: string;
	readonly knownHostsPath: string | null;
	readonly loginUser: string;
}

export class TunnelManager {
	private readonly target: SshTarget;
	private readonly security: SshSecurityOptions;
	private readonly tunnels: SshTunnels;
	private readonly spawner: ProcessSpawner;
	private readonly sleep: Sleep;
	private readonly controlPath: string;
	private readonly masterCheckAttempts: number;
	private readonly masterCheckIntervalMs: number;
	private master: SpawnedProcess | null = null;
	private readonly entries = new Map<string, TunnelEntry>();

	constructor(options: TunnelManagerOptions) {
		this.target = options.target;
		this.security = options.security;
		this.tunnels = options.tunnels;
		this.spawner = options.spawner;
		this.sleep = options.sleep;
		this.controlPath = options.controlPath;
		this.masterCheckAttempts = options.masterCheckAttempts ?? MASTER_CHECK_ATTEMPTS;
		this.masterCheckIntervalMs = options.masterCheckIntervalMs ?? MASTER_CHECK_INTERVAL_MS;
	}

	spec(name: TunnelName): TunnelSpec {
		const port = this.tunnels[name];
		return { localPort: port, remotePort: port };
	}

	controlSocket(): string {
		return this.controlPath;
	}

	private destination(): string {
		return `${this.target.user}@${this.target.host}`;
	}

	private operatorLocalValues(): OperatorLocalValues {
		return {
			privateKeyPath: this.target.privateKeyPath,
			controlPath: this.controlPath,
			knownHostsPath: this.security.knownHostsPath,
			loginUser: this.target.user,
		};
	}

	private baseArgs(): string[] {
		return [
			...sshSecurityArgs(this.security),
			"-i",
			this.target.privateKeyPath,
			"-p",
			String(this.target.port),
		];
	}

	masterArgv(): string[] {
		return ["ssh", "-M", "-N", "-S", this.controlPath, ...this.baseArgs(), this.destination()];
	}

	checkArgv(): string[] {
		return [
			"ssh",
			"-S",
			this.controlPath,
			"-O",
			"check",
			...this.baseArgs(),
			this.destination(),
		];
	}

	tunnelArgv(spec: TunnelSpec): string[] {
		return [
			"ssh",
			"-N",
			"-S",
			this.controlPath,
			"-o",
			"ControlMaster=no",
			"-o",
			"ExitOnForwardFailure=yes",
			...this.baseArgs(),
			"-L",
			`127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`,
			this.destination(),
		];
	}

	private async ensureMaster(): Promise<void> {
		if (this.master !== null) return;
		const proc = this.spawner.spawn(this.masterArgv());
		this.master = proc;
		void proc.exited.then(() => {
			if (this.master === proc) this.master = null;
		});
		await this.waitForMaster(proc);
	}

	private async waitForMaster(master: SpawnedProcess): Promise<void> {
		let lastCheck: SpawnedProcess | null = null;
		for (let attempt = 0; attempt < this.masterCheckAttempts; attempt += 1) {
			if (this.master !== master) break;
			const check = this.spawner.spawn(this.checkArgv());
			lastCheck = check;
			const code = await check.exited;
			if (code === 0) return;
			await this.sleep(this.masterCheckIntervalMs);
		}
		if (this.master === master) {
			this.master = null;
			master.kill();
		}
		// A master that ignores or defers SIGTERM would hold the provisioner's serialized queue forever, and diagnostics() waits for the same exit, so the wait is bounded by the injected sleep and the stderr is read only once the master is gone.
		const exitCode = await Promise.race([master.exited, this.sleep(MASTER_EXIT_WAIT_MS).then(() => null)]);
		// The only reference to the master is dropped before this wait, so closeAll can no longer find it; a master that outlives the wait is killed outright rather than left running with its stderr pipe for the lifetime of the control plane.
		if (exitCode === null) {
			master.kill("SIGKILL");
			throw new Error("ssh control master did not exit after SIGTERM");
		}
		const masterStderr = await master.diagnostics();
		const checkStderr = lastCheck === null ? "" : await lastCheck.diagnostics();
		throw new Error(`ssh control master did not become ready: exit ${exitCode}, ${describeStderr(masterStderr, checkStderr, this.operatorLocalValues())}`);
	}

	private async spawnTunnel(key: string, spec: TunnelSpec): Promise<TunnelHandle> {
		await this.ensureMaster();
		const process = this.spawner.spawn(this.tunnelArgv(spec));
		const entry: TunnelEntry = { spec, process };
		this.entries.set(key, entry);
		void process.exited.then(() => {
			if (this.entries.get(key) === entry) this.entries.delete(key);
		});
		return {
			localPort: spec.localPort,
			close: async () => {
				await this.stopKey(key);
			},
		};
	}

	async start(name: TunnelName): Promise<TunnelHandle> {
		const existing = this.entries.get(name);
		if (existing !== undefined) {
			return {
				localPort: existing.spec.localPort,
				close: async () => {
					await this.stopKey(name);
				},
			};
		}
		return this.spawnTunnel(name, this.spec(name));
	}

	private async stopKey(key: string): Promise<void> {
		const entry = this.entries.get(key);
		if (entry === undefined) return;
		this.entries.delete(key);
		entry.process.kill();
		await entry.process.exited;
	}

	async stop(name: TunnelName): Promise<void> {
		await this.stopKey(name);
	}

	async closeAll(): Promise<void> {
		for (const key of [...this.entries.keys()]) {
			await this.stopKey(key);
		}
		const master = this.master;
		this.master = null;
		if (master !== null) {
			master.kill();
			await master.exited;
		}
		if (existsSync(this.controlPath)) {
			rmSync(this.controlPath, { force: true });
		}
	}
}

interface StderrChunkReader {
	read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
}

type StderrRead = { readonly kind: "chunk"; readonly bytes: Uint8Array } | { readonly kind: "ended" };

// The guard accepts any Error carrying a string code rather than only the errno code a syscall Error reports; that scope is matched to the pipe teardown rejects observed in practice, so narrowing it to the syscall shape would let a reject outside that shape escape this boundary as a propagating failure.
function isPipeReadError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error)) return false;
	if (!("code" in error)) return false;
	return typeof error.code === "string";
}

// This single boundary folds a pipe teardown rejection into the end-of-stream result the contract promises, so the excerpt keeps whatever arrived before the pipe died; any other exception is a programming error and propagates.
async function readStderrChunk(reader: StderrChunkReader): Promise<StderrRead> {
	try {
		const chunk = await reader.read();
		if (chunk.done || chunk.value === undefined) return { kind: "ended" };
		return { kind: "chunk", bytes: chunk.value };
	} catch (error) {
		if (!isPipeReadError(error)) throw error;
		return { kind: "ended" };
	}
}

// A chunk that crosses the cap is trimmed to the remaining budget, so the tracked buffer stops at the cap instead of holding the whole chunk that crossed it for the lifetime of the process; the whitespace collapse in stderrExcerpt can only shrink what the cap measured.
function appendExcerpt(raw: string, text: string): string {
	const remaining = MAX_STDERR_EXCERPT_CHARS - raw.length;
	if (remaining <= 0) return raw;
	if (text.length <= remaining) return raw + text;
	return raw + text.slice(0, remaining);
}

function stderrExcerpt(raw: string): string {
	const excerpt = raw.replace(/\s+/g, " ").trim();
	if (excerpt.length > MAX_STDERR_EXCERPT_CHARS) {
		return `${excerpt.slice(0, MAX_STDERR_EXCERPT_CHARS)}...`;
	}
	return excerpt;
}

function escapeRegExpLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// OpenSSH writes operator-local values to stderr — the key path, the control socket, the known-hosts file, the login user — and this excerpt reaches lastError, the log lines, and the API response every signed-in user reads, so each configured value is replaced with a placeholder that names what was removed; one pass over the text keeps a placeholder from being rewritten by a later value.
function scrubOperatorLocalValues(text: string, values: OperatorLocalValues): string {
	const placeholders = new Map<string, string>();
	const add = (value: string | null, placeholder: string) => {
		if (value === null || value.length === 0) return;
		placeholders.set(value, placeholder);
	};
	add(values.privateKeyPath, OPERATOR_LOCAL_PLACEHOLDERS.privateKeyPath);
	add(values.controlPath, OPERATOR_LOCAL_PLACEHOLDERS.controlPath);
	add(values.knownHostsPath, OPERATOR_LOCAL_PLACEHOLDERS.knownHostsPath);
	add(values.loginUser, OPERATOR_LOCAL_PLACEHOLDERS.loginUser);
	if (placeholders.size === 0) return text;
	// The longest value goes first so a value that contains another one is scrubbed whole rather than in pieces.
	const alternatives = [...placeholders.keys()]
		.sort((left, right) => right.length - left.length)
		.map(escapeRegExpLiteral)
		.join("|");
	return text.replace(new RegExp(alternatives, "g"), (matched) => placeholders.get(matched) ?? matched);
}

// The excerpt arrives already capped at MAX_STDERR_EXCERPT_CHARS, so a cap that lands inside a configured path leaves a prefix of it that no exact-value match can find; this pass replaces every remaining path-shaped token — whole or cut by the cap — so no local path content reaches the message, while the ssh-visible reason printed beside the path stays readable.
function scrubPathShapedContent(text: string): string {
	return text.replace(
		/(^|[\s"'(=:,;\[])(?:~\/|\/)[^\s"'()\[\],;:<>]*/g,
		(_match: string, lead: string) => `${lead}${PATH_SHAPED_PLACEHOLDER}`,
	);
}

function describeStderr(masterStderr: string, checkStderr: string, operatorLocalValues: OperatorLocalValues): string {
	const parts: string[] = [];
	const master = scrubPathShapedContent(scrubOperatorLocalValues(masterStderr, operatorLocalValues));
	if (master.length > 0) parts.push(`master stderr: ${master}`);
	const check = scrubPathShapedContent(scrubOperatorLocalValues(checkStderr, operatorLocalValues));
	if (check.length > 0) parts.push(`last check stderr: ${check}`);
	if (parts.length === 0) return "no stderr output";
	return parts.join("; ");
}
