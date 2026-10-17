import type { ExecOptions, ExecResult, SshTarget, SshTransport } from "../types.ts";

export interface SshExecOptions extends ExecOptions {
	onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface CommandSpec {
	argv: string[];
	cwd?: string;
	timeoutMs?: number;
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
}

export interface CommandRunner {
	run(spec: CommandSpec): Promise<ExecResult>;
}

export type Sleep = (ms: number) => Promise<void>;

export interface SshSecurityOptions {
	knownHostsPath: string | null;
	connectTimeoutSec: number;
	keepaliveSec: number;
}

export interface SshTransportOptions extends SshSecurityOptions {
	probeIntervalMs?: number;
	failureThreshold?: number;
	runner: CommandRunner;
	sleep: Sleep;
	securityProvider?: () => SshSecurityOptions;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const SSH_CONNECTION_FAILURE_CODE = 255;

export const defaultSleep: Sleep = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

export class SshError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = new.target.name;
	}
}

export function isSshError(error: unknown): error is SshError {
	return error instanceof SshError;
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sshSecurityArgs(options: SshSecurityOptions): string[] {
	const args = [
		"-o",
		"BatchMode=yes",
		"-o",
		"PasswordAuthentication=no",
		"-o",
		"KbdInteractiveAuthentication=no",
		"-o",
		"PreferredAuthentications=publickey",
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		`ConnectTimeout=${options.connectTimeoutSec}`,
		"-o",
		`ServerAliveInterval=${options.keepaliveSec}`,
		"-o",
		"ServerAliveCountMax=3",
	];
	if (options.knownHostsPath !== null) {
		args.push(
			"-o",
			"StrictHostKeyChecking=yes",
			"-o",
			`UserKnownHostsFile=${options.knownHostsPath}`,
		);
	} else {
		args.push("-o", "StrictHostKeyChecking=accept-new");
	}
	return args;
}

async function collect(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	onChunk?: (chunk: string) => void,
): Promise<string> {
	const reader = stream.getReader();
	const onAbort = () => {
		void reader.cancel();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = decoder.decode(value, { stream: true });
			text += chunk;
			if (onChunk !== undefined) onChunk(chunk);
		}
		text += decoder.decode();
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
	return text;
}

export class BunCommandRunner implements CommandRunner {
	async run(spec: CommandSpec): Promise<ExecResult> {
		let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
		try {
			proc = Bun.spawn(spec.argv, {
				cwd: spec.cwd,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new SshError(`failed to run ${spec.argv[0] ?? "command"}: ${detail}`, { cause: err });
		}
		const controller = new AbortController();
		const stdout = collect(proc.stdout, controller.signal, spec.onStdout);
		const stderr = collect(proc.stderr, controller.signal, spec.onStderr);
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				proc.kill();
				controller.abort();
			}, spec.timeoutMs);
		}
		const code = await proc.exited;
		if (timer !== undefined) clearTimeout(timer);
		const [outText, errText] = await Promise.all([stdout, stderr]);
		return { code: timedOut ? 124 : code, stdout: outText, stderr: errText };
	}
}

export class SshCliTransport implements SshTransport {
	private readonly options: SshTransportOptions;
	private readonly runner: CommandRunner;
	private readonly sleep: Sleep;
	private readonly failureThreshold: number;
	private readonly securityProvider: (() => SshSecurityOptions) | null;
	private target: SshTarget | null = null;
	private closed = true;
	private consecutiveFailures = 0;
	private readonly closeHandlers: Array<() => void> = [];

	constructor(options: SshTransportOptions) {
		this.options = options;
		this.runner = options.runner;
		this.sleep = options.sleep;
		this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
		this.securityProvider = options.securityProvider ?? null;
	}

	private security(): SshSecurityOptions {
		return this.securityProvider !== null ? this.securityProvider() : this.options;
	}

	async connect(target: SshTarget): Promise<void> {
		if (target.host.length === 0) throw new Error("ssh target host is required");
		if (target.user.length === 0) throw new Error("ssh target user is required");
		if (target.privateKeyPath.length === 0) {
			throw new Error("ssh private key path is required");
		}
		this.target = target;
		this.closed = false;
		this.consecutiveFailures = 0;
	}

	isConnected(): boolean {
		return !this.closed && this.target !== null;
	}

	private requireTarget(): SshTarget {
		if (this.target === null || this.closed) {
			throw new SshError("ssh transport is not connected");
		}
		return this.target;
	}

	private destination(target: SshTarget): string {
		return `${target.user}@${target.host}`;
	}

	private execArgv(command: string, cwd?: string): string[] {
		const target = this.requireTarget();
		const remote = cwd === undefined ? command : `cd -- ${shellQuote(cwd)} && ${command}`;
		return [
			"ssh",
			"-T",
			...sshSecurityArgs(this.security()),
			"-i",
			target.privateKeyPath,
			"-p",
			String(target.port),
			this.destination(target),
			remote,
		];
	}

	private async run(
		argv: string[],
		opts: SshExecOptions | undefined,
		track: boolean,
	): Promise<ExecResult> {
		const onOutput = opts?.onOutput;
		const onStdout =
			onOutput === undefined ? undefined : (chunk: string) => onOutput("stdout", chunk);
		const onStderr =
			onOutput === undefined ? undefined : (chunk: string) => onOutput("stderr", chunk);
		try {
			const result = await this.runner.run({
				argv,
				timeoutMs: opts?.timeoutMs,
				onStdout,
				onStderr,
			});
			if (track) this.observe(result.code);
			return result;
		} catch (err) {
			if (track) this.observe(SSH_CONNECTION_FAILURE_CODE);
			throw err;
		}
	}

	private observe(code: number): void {
		if (code >= SSH_CONNECTION_FAILURE_CODE) {
			this.consecutiveFailures += 1;
			if (this.consecutiveFailures >= this.failureThreshold) this.markClosed();
			return;
		}
		this.consecutiveFailures = 0;
	}

	private markClosed(): void {
		if (this.closed) return;
		this.closed = true;
		this.target = null;
		for (const handler of [...this.closeHandlers]) handler();
	}

	async exec(command: string, opts?: SshExecOptions): Promise<ExecResult> {
		const argv = this.execArgv(command, opts?.cwd);
		return this.run(argv, opts, true);
	}

	private pushArgv(localDir: string, remoteDir: string): string[] {
		const target = this.requireTarget();
		return [
			"scp",
			"-r",
			"-p",
			...sshSecurityArgs(this.security()),
			"-i",
			target.privateKeyPath,
			"-P",
			String(target.port),
			`${localDir}/.`,
			`${this.destination(target)}:${remoteDir}/`,
		];
	}

	async push(localDir: string, remoteDir: string): Promise<void> {
		await this.exec(`mkdir -p -- ${shellQuote(remoteDir)}`);
		const result = await this.run(this.pushArgv(localDir, remoteDir), undefined, true);
		if (result.code !== 0) {
			throw new SshError(
				`scp push to ${remoteDir} failed (exit ${result.code}): ${result.stderr.trim()}`,
			);
		}
	}

	private copyFromArgv(remotePath: string, localPath: string): string[] {
		const target = this.requireTarget();
		return [
			"scp",
			"-p",
			...sshSecurityArgs(this.security()),
			"-i",
			target.privateKeyPath,
			"-P",
			String(target.port),
			`${this.destination(target)}:${remotePath}`,
			localPath,
		];
	}

	async copyFrom(remotePath: string, localPath: string): Promise<void> {
		const result = await this.run(this.copyFromArgv(remotePath, localPath), undefined, true);
		if (result.code !== 0) {
			throw new SshError(
				`scp copy from ${remotePath} failed (exit ${result.code}): ${result.stderr.trim()}`,
			);
		}
	}

	async waitForSsh(timeoutMs: number): Promise<boolean> {
		const interval = this.options.probeIntervalMs ?? 1000;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			try {
				const result = await this.run(this.execArgv("true"), undefined, false);
				if (result.code === 0) return true;
			} catch (error) {
				if (!isSshError(error)) throw error;
			}
			if (Date.now() >= deadline) return false;
			await this.sleep(interval);
		}
	}

	on(event: "close", handler: () => void): void {
		if (event === "close") this.closeHandlers.push(handler);
	}

	async close(): Promise<void> {
		this.markClosed();
	}
}
