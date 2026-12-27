import { existsSync, rmSync } from "node:fs";
import type { SshTarget, SshTunnels, TunnelHandle, TunnelName, TunnelSpec } from "../types.ts";
import { sshSecurityArgs, type Sleep, type SshSecurityOptions } from "./ssh.ts";

const MAX_STDERR_EXCERPT_CHARS = 300;
const MASTER_EXIT_WAIT_MS = 5000;

export interface SpawnedProcess {
	readonly pid: number | null;
	readonly exited: Promise<number>;
	kill(): void;
	// Resolves only once the process has exited and its stderr has reached end of stream, carrying a capped excerpt of what it wrote there and an empty string when it wrote nothing; a `-M -N` master never closes stderr while it lives, so a caller awaits this only after the process is gone, and it never rejects because the pipe can be torn down with the process it belongs to.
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
				const read = await readStderrChunk(reader);
				if (read.kind === "ended") return;
				const text = decoder.decode(read.bytes, { stream: true });
				if (rawStderr.length < MAX_STDERR_EXCERPT_CHARS) rawStderr += text;
			}
		})();
		return {
			pid: proc.pid,
			exited: proc.exited,
			kill: () => {
				proc.kill();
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
		// The wait has to outrun the SSH connect timeout so a connection that genuinely fails arrives as ssh's own stderr instead of a bare timeout.
		this.masterCheckAttempts = options.masterCheckAttempts ?? 60;
		this.masterCheckIntervalMs = options.masterCheckIntervalMs ?? 500;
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
		if (exitCode === null) throw new Error("ssh control master did not exit after SIGTERM");
		const masterStderr = await master.diagnostics();
		const checkStderr = lastCheck === null ? "" : await lastCheck.diagnostics();
		throw new Error(`ssh control master did not become ready: exit ${exitCode}, ${describeStderr(masterStderr, checkStderr)}`);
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

// A pipe torn down with its dead process reports the failure only by rejecting the read, so this single boundary folds that rejection into the end-of-stream result and the excerpt keeps whatever arrived before the pipe died.
async function readStderrChunk(reader: StderrChunkReader): Promise<StderrRead> {
	try {
		const chunk = await reader.read();
		if (chunk.done || chunk.value === undefined) return { kind: "ended" };
		return { kind: "chunk", bytes: chunk.value };
	} catch {
		return { kind: "ended" };
	}
}

function stderrExcerpt(raw: string): string {
	const excerpt = raw.replace(/\s+/g, " ").trim();
	if (excerpt.length > MAX_STDERR_EXCERPT_CHARS) {
		return `${excerpt.slice(0, MAX_STDERR_EXCERPT_CHARS)}...`;
	}
	return excerpt;
}

function describeStderr(masterStderr: string, checkStderr: string): string {
	const parts: string[] = [];
	if (masterStderr.length > 0) parts.push(`master stderr: ${masterStderr}`);
	if (checkStderr.length > 0) parts.push(`last check stderr: ${checkStderr}`);
	if (parts.length === 0) return "no stderr output";
	return parts.join("; ");
}
