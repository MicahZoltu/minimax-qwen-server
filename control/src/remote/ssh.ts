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

// Host payload scripts run through an explicit shell: the executable bit can be lost on the way to the instance, and an unexecutable script fails every call with exit 126.
export function hostScriptCommand(path: string, args: readonly string[] = []): string {
	return ["bash", shellQuote(path), ...args.map((arg) => shellQuote(arg))].join(" ");
}

// Massed reports the login user per instance image, and an Ubuntu image refuses root, so a record that carries a user uses it and the configured user is only the fallback for a record whose user is unknown; a blank value counts as unknown.
export function resolveSshUser(reported: string | null, fallback: string): string {
	const trimmed = reported?.trim() ?? "";
	return trimmed.length > 0 ? trimmed : fallback;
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
		return args;
	}
	// Massed reuses instance IPs across launches, and a reused IP presents a different host key, so a remembered key would fail every later connection to that address; the unpinned transport records nothing to conflict with.
	args.push("-o", "StrictHostKeyChecking=accept-new", "-o", "UserKnownHostsFile=/dev/null");
	return args;
}

// The callers that render stderr cap an excerpt at 300 characters and scrub it whole, so a configured operator value that straddles the excerpt cap has to reach the scrub intact: the retained text runs this far past the cap, which covers the longest path a configured value can be (PATH_MAX) and a login user several times over what one can hold.
export const MAX_STDERR_EXCERPT_CHARS = 300;
const STDERR_SCRUB_HEADROOM_CHARS = 4096;
const MAX_RETAINED_STDERR_CHARS = MAX_STDERR_EXCERPT_CHARS + STDERR_SCRUB_HEADROOM_CHARS;

// stdout is the command's output, which callers parse whole, so it is kept as it arrives.
function appendAll(accumulated: string, chunk: string): string {
	return accumulated + chunk;
}

// A compromised or runaway instance can write an arbitrary volume to stderr, and that whole text goes through the scrub's regex passes, so only the excerpt and its scrub headroom are retained; the stream is still read to end of stream, because a parent that stopped reading would leave the child blocked on a full pipe.
// A chunk that crosses the retained cap is trimmed to the remaining budget, so the tracked buffer stops at the cap instead of holding the whole chunk that crossed it for the lifetime of the process, and the cap runs past the excerpt cap by the scrub headroom so a configured value straddling the excerpt still reaches the scrub whole; the tunnel excerpt's whitespace collapse can only shrink what the cap measured.
export function appendRetainedStderr(accumulated: string, chunk: string): string {
	const remaining = MAX_RETAINED_STDERR_CHARS - accumulated.length;
	if (remaining <= 0) return accumulated;
	if (chunk.length <= remaining) return accumulated + chunk;
	return accumulated + chunk.slice(0, remaining);
}

async function collect(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	onChunk: ((chunk: string) => void) | undefined,
	retain: (accumulated: string, chunk: string) => string,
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
			text = retain(text, chunk);
			if (onChunk !== undefined) onChunk(chunk);
		}
		text = retain(text, decoder.decode());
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
		const stdout = collect(proc.stdout, controller.signal, spec.onStdout, appendAll);
		const stderr = collect(proc.stderr, controller.signal, spec.onStderr, appendRetainedStderr);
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
	private target: SshTarget | null = null;
	private closed = true;
	private consecutiveFailures = 0;
	private readonly closeHandlers: Array<() => void> = [];

	constructor(options: SshTransportOptions) {
		this.options = options;
		this.runner = options.runner;
		this.sleep = options.sleep;
		this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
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
			...sshSecurityArgs(this.options),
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
