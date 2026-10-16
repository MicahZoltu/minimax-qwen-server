import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshTarget, SshTunnels, TunnelHandle, TunnelName, TunnelSpec } from "../types.ts";
import { defaultSleep, sshSecurityArgs, type Sleep, type SshSecurityOptions } from "./ssh.ts";

export interface SpawnedProcess {
	readonly pid: number | null;
	readonly exited: Promise<number>;
	kill(): void;
}

export interface ProcessSpawner {
	spawn(argv: string[]): SpawnedProcess;
}

export class BunProcessSpawner implements ProcessSpawner {
	spawn(argv: string[]): SpawnedProcess {
		let proc: Bun.Subprocess<"ignore", "ignore", "ignore">;
		try {
			proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`failed to run ${argv[0] ?? "command"}: ${detail}`);
		}
		return {
			pid: proc.pid,
			exited: proc.exited,
			kill: () => {
				proc.kill();
			},
		};
	}
}

export type TunnelHealth = "up" | "down";

export interface TunnelStatus {
	name: TunnelName;
	localPort: number;
	remotePort: number;
	health: TunnelHealth;
}

export interface TunnelManagerOptions {
	target: SshTarget;
	security: SshSecurityOptions;
	tunnels: SshTunnels;
	spawner?: ProcessSpawner;
	controlPath?: string;
	sleep?: Sleep;
	masterCheckAttempts?: number;
	masterCheckIntervalMs?: number;
}

interface TunnelEntry {
	spec: TunnelSpec;
	process: SpawnedProcess;
	alive: boolean;
}

const NAMES: readonly TunnelName[] = ["comfyui", "h3", "qwen"];

export class TunnelManager {
	private readonly target: SshTarget;
	private readonly security: SshSecurityOptions;
	private readonly tunnels: SshTunnels;
	private readonly spawner: ProcessSpawner;
	private readonly sleep: Sleep;
	private readonly controlPath: string;
	private readonly ownsControlPath: boolean;
	private readonly masterCheckAttempts: number;
	private readonly masterCheckIntervalMs: number;
	private master: SpawnedProcess | null = null;
	private readonly entries = new Map<string, TunnelEntry>();
	private anonCounter = 0;

	constructor(options: TunnelManagerOptions) {
		this.target = options.target;
		this.security = options.security;
		this.tunnels = options.tunnels;
		this.spawner = options.spawner ?? new BunProcessSpawner();
		this.sleep = options.sleep ?? defaultSleep;
		this.ownsControlPath = options.controlPath === undefined;
		this.controlPath =
			options.controlPath ??
			join(tmpdir(), `control-ssh-${process.pid}-${randomUUID().slice(0, 8)}`);
		this.masterCheckAttempts = options.masterCheckAttempts ?? 20;
		this.masterCheckIntervalMs = options.masterCheckIntervalMs ?? 100;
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
			for (const entry of this.entries.values()) entry.alive = false;
		});
		await this.waitForMaster();
	}

	private async waitForMaster(): Promise<void> {
		for (let attempt = 0; attempt < this.masterCheckAttempts; attempt += 1) {
			const check = this.spawner.spawn(this.checkArgv());
			const code = await check.exited;
			if (code === 0) return;
			await this.sleep(this.masterCheckIntervalMs);
		}
		const master = this.master;
		this.master = null;
		if (master !== null) master.kill();
		throw new Error("ssh control master did not become ready");
	}

	private async spawnTunnel(key: string, spec: TunnelSpec): Promise<TunnelHandle> {
		await this.ensureMaster();
		const process = this.spawner.spawn(this.tunnelArgv(spec));
		const entry: TunnelEntry = { spec, process, alive: true };
		this.entries.set(key, entry);
		void process.exited.then(() => {
			entry.alive = false;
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

	open(spec: TunnelSpec): Promise<TunnelHandle> {
		const key = `anon:${this.anonCounter}`;
		this.anonCounter += 1;
		return this.spawnTunnel(key, spec);
	}

	private async stopKey(key: string): Promise<void> {
		const entry = this.entries.get(key);
		if (entry === undefined) return;
		this.entries.delete(key);
		entry.alive = false;
		entry.process.kill();
		await entry.process.exited;
	}

	async stop(name: TunnelName): Promise<void> {
		await this.stopKey(name);
	}

	health(name: TunnelName): TunnelHealth {
		const entry = this.entries.get(name);
		return entry !== undefined && entry.alive ? "up" : "down";
	}

	status(): TunnelStatus[] {
		return NAMES.map((name) => {
			const spec = this.spec(name);
			return {
				name,
				localPort: spec.localPort,
				remotePort: spec.remotePort,
				health: this.health(name),
			};
		});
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
		if (this.ownsControlPath) {
			try {
				rmSync(this.controlPath, { force: true });
			} catch {}
		}
	}
}
