import type { ExecOptions, ExecResult, SshTarget, SshTransport } from "../types.ts";

export interface SshExecOptions extends ExecOptions {
	onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface CommandSpec {
	argv: string[];
	cwd?: string;
	timeoutMs?: number;
	// Bytes handed to the command on its standard input, which is how a credential crosses the connection without ever reaching a command line.
	stdin?: Uint8Array;
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
}

export interface CommandRunner {
	run(spec: CommandSpec): Promise<ExecResult>;
}

export type Sleep = (ms: number) => Promise<void>;

export interface SshSecurityOptions {
	// The file every instance's host key is remembered in, one entry per instance uuid, so a key Massed's next instance presents is never compared against an earlier instance's entry.
	knownHostsPath: string;
	connectTimeoutSec: number;
	keepaliveSec: number;
}

// Massed reuses instance addresses across launches and a reused address presents a different host key, so the key is remembered under the instance uuid rather than the address: an entry for one instance never conflicts with the next instance to receive its address.
export interface SshHostKeyPin {
	readonly alias: string;
	// Whether this connection may record a key the known-hosts file does not hold yet; a connection that carries a credential sets it to false, so the channel that carries credentials only ever verifies a pin an earlier secret-free connection recorded.
	readonly acceptNewHostKey: boolean;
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

export function sshSecurityArgs(options: SshSecurityOptions, pin: SshHostKeyPin): string[] {
	return [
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
		"-o",
		`StrictHostKeyChecking=${pin.acceptNewHostKey ? "accept-new" : "yes"}`,
		"-o",
		`UserKnownHostsFile=${options.knownHostsPath}`,
		"-o",
		`HostKeyAlias=${pin.alias}`,
	];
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

// The pipe reports a command that exited before reading its input by failing the write, so this single boundary folds that failure into the text the result carries instead of letting it escape: the command's own exit status and stderr name why the connection ended, and a command that reported success anyway must not read as a complete transfer.
async function feedStdin(sink: Bun.FileSink | number | undefined, bytes: Uint8Array): Promise<string | null> {
	if (sink === undefined || typeof sink === "number") return "the command has no standard input pipe";
	try {
		await sink.write(bytes);
		await sink.end();
		return null;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return error.message;
	}
}

export class BunCommandRunner implements CommandRunner {
	async run(spec: CommandSpec): Promise<ExecResult> {
		let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | Bun.Subprocess<"pipe", "pipe", "pipe">;
		try {
			proc =
				spec.stdin === undefined
					? Bun.spawn(spec.argv, {
							cwd: spec.cwd,
							stdin: "ignore",
							stdout: "pipe",
							stderr: "pipe",
						})
					: Bun.spawn(spec.argv, {
							cwd: spec.cwd,
							stdin: "pipe",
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
		// The input is written while stdout and stderr are being drained, so a command that answers on one stream before reading all of its input cannot deadlock against a full pipe.
		const fed = spec.stdin === undefined ? Promise.resolve(null) : feedStdin(proc.stdin, spec.stdin);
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
		const [outText, errText, stdinFailure] = await Promise.all([stdout, stderr, fed]);
		if (stdinFailure !== null) {
			const note = `stdin write failed: ${stdinFailure}`;
			return {
				code: code === 0 ? 1 : code,
				stdout: outText,
				stderr: errText.length === 0 ? note : `${errText}\n${note}`,
			};
		}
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

	private execArgv(command: string, opts?: SshExecOptions): string[] {
		const target = this.requireTarget();
		const remote = opts?.cwd === undefined ? command : `cd -- ${shellQuote(opts.cwd)} && ${command}`;
		// A connection carrying standard input carries a credential, so it verifies the pin an earlier connection recorded instead of being allowed to record one itself.
		const pin: SshHostKeyPin = {
			alias: target.hostKeyAlias,
			acceptNewHostKey: opts?.acceptNewHostKey === true && opts?.stdin === undefined,
		};
		return [
			"ssh",
			"-T",
			...sshSecurityArgs(this.options, pin),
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
				stdin: opts?.stdin,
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
		const argv = this.execArgv(command, opts);
		return this.run(argv, opts, true);
	}

	// The probe is the one connection allowed to record a host key the known-hosts file does not hold yet, because it is the one connection that carries no credential.
	async waitForSsh(timeoutMs: number): Promise<boolean> {
		const interval = this.options.probeIntervalMs ?? 1000;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			try {
				const result = await this.run(this.execArgv("true", { acceptNewHostKey: true }), undefined, false);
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
