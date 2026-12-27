import { existsSync, rmSync } from "node:fs";
import { scrubOperatorLocalValues, type OperatorLocalValues } from "../redaction.ts";
import type { SshTarget, SshTunnels, TunnelHandle, TunnelName, TunnelSpec } from "../types.ts";
import { sshSecurityArgs, type Sleep, type SshSecurityOptions } from "./ssh.ts";

const MAX_STDERR_EXCERPT_CHARS = 300;
// The excerpt is scrubbed whole, so a configured operator value that straddles the excerpt cap has to reach the scrub intact: the buffer runs this far past the cap, which covers the longest path a configured value can be (PATH_MAX) and a login user several times over what one can hold.
const STDERR_SCRUB_HEADROOM_CHARS = 4096;
const MAX_RETAINED_STDERR_CHARS = MAX_STDERR_EXCERPT_CHARS + STDERR_SCRUB_HEADROOM_CHARS;
const MASTER_EXIT_WAIT_MS = 5_000;
// The wait has to outrun the SSH connect timeout so a connection that genuinely fails arrives as ssh's own stderr instead of a bare timeout.
const MASTER_CHECK_ATTEMPTS = 60;
const MASTER_CHECK_INTERVAL_MS = 500;

export type KillSignal = "SIGTERM" | "SIGKILL";

export interface SpawnedProcess {
	readonly pid: number | null;
	readonly exited: Promise<number>;
	// Omitting the signal sends the default termination signal; naming one lets the master-close path escalate past a master that ignored SIGTERM.
	kill(signal?: KillSignal): void;
	// Resolves only once the process has exited and its stderr has reached end of stream, carrying what it wrote there, bounded as it arrives, and an empty string when it wrote nothing, with the scrub and the length cap left to the caller that builds the message; a `-M -N` master never closes stderr while it lives, so a caller awaits this only after the process is gone. A pipe torn down with the process it belongs to ends the read instead of failing it, so this rejects only when the stderr read fails for another reason, and that failure surfaces to the caller that awaits this.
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
				return rawStderr;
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

// A chunk that crosses the retained cap is trimmed to the remaining budget, so the tracked buffer stops at the cap instead of holding the whole chunk that crossed it for the lifetime of the process; that cap runs past the excerpt cap by the scrub headroom, so a configured value straddling the excerpt still reaches the scrub whole, and the whitespace collapse in stderrExcerpt can only shrink what the cap measured.
function appendExcerpt(raw: string, text: string): string {
	const remaining = MAX_RETAINED_STDERR_CHARS - raw.length;
	if (remaining <= 0) return raw;
	if (text.length <= remaining) return raw + text;
	return raw + text.slice(0, remaining);
}

// The accumulated buffer is already bounded by appendExcerpt, so the text stays whole until this scrubs it: the whitespace collapse, the length cap, and its marker all run on the scrubbed text, because a configured value ending at the cap boundary would otherwise be followed by the marker's dot and escape the exact-value match.
function stderrExcerpt(raw: string, operatorLocalValues: OperatorLocalValues): string {
	const excerpt = scrubOperatorLocalValues(raw, operatorLocalValues).replace(/\s+/g, " ").trim();
	if (excerpt.length > MAX_STDERR_EXCERPT_CHARS) {
		return `${excerpt.slice(0, MAX_STDERR_EXCERPT_CHARS)}...`;
	}
	return excerpt;
}

function describeStderr(masterStderr: string, checkStderr: string, operatorLocalValues: OperatorLocalValues): string {
	const parts: string[] = [];
	const master = stderrExcerpt(masterStderr, operatorLocalValues);
	if (master.length > 0) parts.push(`master stderr: ${master}`);
	const check = stderrExcerpt(checkStderr, operatorLocalValues);
	if (check.length > 0) parts.push(`last check stderr: ${check}`);
	if (parts.length === 0) return "no stderr output";
	return parts.join("; ");
}
