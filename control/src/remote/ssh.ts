import { redactText, scrubOperatorLocalValues, type OperatorLocalValues } from "../redaction.ts";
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
	// The file every instance's host key is pinned in; `SshTarget.hostKeyAlias` says why the pin is keyed that way.
	knownHostsPath: string;
	connectTimeoutSec: number;
	keepaliveSec: number;
}

export interface SshHostKeyPin {
	readonly alias: string;
	// Whether this connection may record a key the known-hosts file does not hold yet; a connection that carries a credential sets it to false, so the channel that carries credentials only ever verifies a pin an earlier secret-free connection recorded.
	readonly acceptNewHostKey: boolean;
}

export interface SshTransportOptions extends SshSecurityOptions {
	failureThreshold?: number;
	runner: CommandRunner;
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

// A pin the known-hosts file does not hold is its own condition rather than a generic ssh failure: OpenSSH reports it with the same fatal line as a key that changed, and the caller that owns the instance has to tell the two apart to know whether launching again repairs it.
export class SshHostKeyPinError extends SshError {}

export function isSshHostKeyPinError(error: unknown): error is SshHostKeyPinError {
	return error instanceof SshHostKeyPinError;
}

// A destination the transport refuses outright is not a host that failed to answer: no connection to that target can ever be made, so the caller that owns the instance ends the launch on the refusal instead of spending its whole probe window on it.
export class SshDestinationError extends SshError {}

export function isSshDestinationError(error: unknown): error is SshDestinationError {
	return error instanceof SshDestinationError;
}

// The pin an instance uuid has is the line whose host field is that uuid: every connection sets HostKeyAlias to the alias, and the HashKnownHosts=no the connection passes is what keeps that entry literal, because an ssh configuration that hashes known-host entries writes a |1|salt|hash line this check cannot match. ssh reports a pin it could not record only as a warning and still exits zero, so the entry itself is what answers whether the pin exists.
export function knownHostsHasPin(knownHostsText: string, alias: string): boolean {
	if (alias.length === 0) return false;
	return knownHostsText.split("\n").some((line) => line.split(/\s+/)[0] === alias);
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

// Host payload scripts run through an explicit shell: the executable bit can be lost on the way to the instance, and an unexecutable script fails every call with exit 126.
export function hostScriptCommand(path: string, args: readonly string[] = []): string {
	return ["bash", shellQuote(path), ...args.map((arg) => shellQuote(arg))].join(" ");
}

// The token ssh reads is one argument split at its last `@`, so a half carrying `@`, whitespace, or a control character would reach a login user or a host the transport was never asked for; the value is quoted with JSON.stringify so a control character names itself in the message instead of reaching the log raw.
function requireUsableDestinationField(field: "user" | "host", value: string): void {
	if (value.length > 0 && !/[@\s\u0000-\u001f\u007f-\u009f]/.test(value)) return;
	throw new SshDestinationError(`ssh destination ${field} ${JSON.stringify(value)} must be a non-empty value carrying no "@", whitespace, or control character`);
}

// The whole of what a destination token may hold is stated and refused here, where the token is composed: ssh parses an argument beginning with `-` as an option rather than as the host to reach, and splits `user@host` at the last `@`, so each half is checked on its own. The refusal is the transport's typed error because every caller folds that and rethrows anything else, and the provisioner ends a launch on it rather than probing a target no connection can use.
export function sshDestination(user: string, host: string): string {
	requireUsableDestinationField("user", user);
	requireUsableDestinationField("host", host);
	const destination = `${user}@${host}`;
	if (destination.startsWith("-")) {
		throw new SshDestinationError(`ssh destination ${JSON.stringify(destination)} would be read as an option`);
	}
	return destination;
}

// Massed reports the login user per instance image, and an Ubuntu image refuses root, so a record that carries a user uses it and the configured user is only the fallback for a record whose user is unknown; a blank value counts as unknown.
export function resolveSshUser(reported: string | null, fallback: string): string {
	const trimmed = reported?.trim() ?? "";
	return trimmed.length > 0 ? trimmed : fallback;
}

export function sshSecurityArgs(options: SshSecurityOptions, pin: SshHostKeyPin): string[] {
	return [
		// No system ssh configuration takes part: an image's `/etc/ssh/ssh_config` can name its own known-hosts file, proxy command, login user, or host-key algorithms, and any of those would admit, refuse, or re-route an instance in the control plane's place, so `-F /dev/null` leaves the options below as the whole of what the connection asks for.
		"-F",
		"/dev/null",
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
		// An `/etc/ssh/ssh_config` that names a global known-hosts file would let a key the operator never pinned for this instance admit or refuse it in the control plane's place, so the only known-hosts file a connection reads is the one named above.
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		// Debian's openssh-client ships an `/etc/ssh/ssh_config` that sets HashKnownHosts yes, which would write the pin as a hashed line knownHostsHasPin cannot match and every launch would answer that no pin is recorded, so the known-hosts file is written literal on the connection's own argv rather than left to the image's ssh configuration.
		"-o",
		"HashKnownHosts=no",
		// An OpenSSH client from 8.5 on updates the known-hosts file from the keys a server offers, which would write keys the control plane never pinned beside the pin it did record, so the connection refuses the update on its own argv.
		"-o",
		"UpdateHostKeys=no",
		"-o",
		`HostKeyAlias=${pin.alias}`,
	];
}

// `stderrExcerpt` caps an excerpt at this many characters and scrubs it whole, so a configured operator value that straddles the excerpt cap has to reach the scrub intact: the retained text runs this far past the cap, which covers the longest path a configured value can be (PATH_MAX) and a login user several times over what one can hold.
export const MAX_STDERR_EXCERPT_CHARS = 300;

// Every ssh stderr excerpt that reaches lastError is rendered here, so a probe, a refused push, a state-record read, and a tunnel failure cannot drift about what they keep: the operator-local values ssh echoes and any secret-shaped text a host wrote are scrubbed over the whole stderr before the cap and its marker are applied, because a configured value ending at the cap boundary would otherwise be followed by the marker's dot and escape the exact-value match.
export function stderrExcerpt(stderr: string, operatorLocalValues: OperatorLocalValues): string {
	const excerpt = redactText(scrubOperatorLocalValues(stderr, operatorLocalValues)).replace(/\s+/g, " ").trim();
	if (excerpt.length <= MAX_STDERR_EXCERPT_CHARS) return excerpt;
	return `${excerpt.slice(0, MAX_STDERR_EXCERPT_CHARS)}...`;
}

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
		// A cancel resolves the pending read as done instead of rejecting in this runtime, so the timeout's abort closes both streams without an exception and the run ends on exit code 124; the only pipe rejection this runner folds is the standard input write's EPIPE Error, which `isPipeReadError` accepts.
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

// The guard accepts any Error carrying a string code rather than only the errno code a syscall Error reports; that scope is matched to the pipe teardown rejects observed in practice, so narrowing it to the syscall shape would let a reject outside that shape escape the boundary that folds it.
export function isPipeReadError(error: unknown): error is Error & { code: string } {
	if (!(error instanceof Error)) return false;
	if (!("code" in error)) return false;
	return typeof error.code === "string";
}

// The pipe reports a command that exited before reading its input by failing the write, so this single boundary folds that failure into the text the result carries instead of letting it escape: the command's own exit status and stderr name why the connection ended, and a command that reported success anyway must not read as a complete transfer.
async function feedStdin(sink: Bun.FileSink | number | undefined, bytes: Uint8Array): Promise<string | null> {
	if (sink === undefined || typeof sink === "number") return "the command has no standard input pipe";
	try {
		await sink.write(bytes);
		await sink.end();
		return null;
	} catch (error) {
		if (!isPipeReadError(error)) throw error;
		return error.message;
	}
}

// A pipe's read reports a broken or aborted stream only by rejecting, and an unclassified rejection is no `SshError`: the watchdog's teardown fold rethrows it, so the tick that would terminate a paid instance ends instead; this single boundary translates the pipe's own failure into the transport's typed error, while an exception carrying no code is a programming error and propagates.
async function awaitStreamResults(
	stdout: Promise<string>,
	stderr: Promise<string>,
	fed: Promise<string | null>,
): Promise<[string, string, string | null]> {
	try {
		return await Promise.all([stdout, stderr, fed]);
	} catch (error) {
		if (!isPipeReadError(error)) throw error;
		throw new SshError(`ssh command stream failed: ${error.message}`, { cause: error });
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
		const [outText, errText, stdinFailure] = await awaitStreamResults(stdout, stderr, fed);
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
	private readonly failureThreshold: number;
	private target: SshTarget | null = null;
	private closed = true;
	private consecutiveFailures = 0;
	private readonly closeHandlers: Array<() => void> = [];

	constructor(options: SshTransportOptions) {
		this.options = options;
		this.runner = options.runner;
		this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
	}

	async connect(target: SshTarget): Promise<void> {
		if (target.host.length === 0) throw new Error("ssh target host is required");
		if (target.user.length === 0) throw new Error("ssh target user is required");
		if (target.privateKeyPath.length === 0) {
			throw new Error("ssh private key path is required");
		}
		// The alias is what the connection's host-key pin is keyed on, so a target without one would verify another instance's entry instead of its own.
		if (target.hostKeyAlias.length === 0) {
			throw new Error("ssh host key alias is required");
		}
		// A target whose destination token is unusable is refused when it is accepted rather than at the first exec, where ssh would read it as a host the caller never named; the value is discarded because each exec builds the destination from the target again, and this refusal is the transport's typed error because the provisioner ends a launch on it instead of probing on.
		sshDestination(target.user, target.host);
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
		return sshDestination(target.user, target.host);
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

	private async run(argv: string[], opts: SshExecOptions | undefined): Promise<ExecResult> {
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
			this.observe(result.code);
			return result;
		} catch (err) {
			this.observe(SSH_CONNECTION_FAILURE_CODE);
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
		return this.run(this.execArgv(command, opts), opts);
	}

	on(event: "close", handler: () => void): void {
		if (event === "close") this.closeHandlers.push(handler);
	}

	async close(): Promise<void> {
		this.markClosed();
	}
}
