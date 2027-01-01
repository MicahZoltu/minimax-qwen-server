import { dirname, join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { isHostStatusError, parseHostStateRecord, type HostStateRecord } from "../host-status.ts";
import type { Logger } from "../logger.ts";
import { describeFileSystemError, isFileSystemError } from "../models/support.ts";
import type { OperatorLocalValues } from "../redaction.ts";
import { SshError, SshHostKeyPinError, knownHostsHasPin, shellQuote, stderrExcerpt } from "../remote/ssh.ts";
import type { FileAccess } from "../router.ts";
import { createTar, type TarEntry } from "../tar.ts";
import type { ExecResult, SshTransport } from "../types.ts";

const HOST_SCRIPT_MODE = 0o755;
const PAYLOAD_FILE_MODE = 0o644;
const SECRETS_FILE_MODE = 0o600;
const SECRETS_FILE_NAME = "host-secrets.env";
const PAYLOAD_ARCHIVE_NAME = "host-payload.tar.gz";
const PUSH_TIMEOUT_MS = 60_000;
const STATE_RECORD_TIMEOUT_MS = 30_000;

// Every credential the instance boots with: the Hugging Face token the model download authenticates with, and the engine API key the control plane presents over the tunnel and the engine is started with.
export interface HostSecrets {
	hfToken: string | null;
	telaApiKey: string;
}

// The two connections the control plane makes to an instance's own files over the outbound SSH channel, and the pin both of them require: every method that reaches the instance throws `SshError` when the instance has no pinned host key, and the reason it carries reaches the instance record.
// The transport must already be connected to the instance the alias names, because both methods run `ssh.exec` directly and that throws `SshError` on a transport nothing connected.
export interface HostDelivery {
	// Pushes the secrets document and then the payload archive onto the instance `alias` names, at the paths the launch command told the instance to wait for; a second call delivers again, so a reboot or a control-plane restart that lost what it pushed is served without an operator action.
	// Throws `SshError` when the payload source cannot be built into an archive or a push fails, pushing nothing when the build fails, and skips the archive when the secrets push fails, so a boot never finds an archive without the secrets document beside it.
	deliver(alias: string, secrets: HostSecrets): Promise<void>;
	// Reads the state record the instance's startup command wrote: the one reading that answers before the payload is installed, and therefore the reading that tells the control plane whether the instance still holds what it was given.
	// Answers null for an instance that holds no record at all, and throws `SshError` when the instance has no pinned host key, when the read fails, or when the record is there but cannot be read.
	readStateRecord(alias: string): Promise<HostStateRecord | null>;
}

export interface HostDeliveryOptions {
	ssh: SshTransport;
	files: FileAccess;
	hostDir: string;
	payloadDir: string;
	// The payload entry the instance's startup command execs, taken from the constant the launch command reads, so the member an archive must hold and the script the instance runs cannot drift apart.
	// The instance extracts the archive into the payload directory, so every member is keyed under the directory this script sits in.
	bootstrapScript: string;
	stateRecordPath: string;
	// The known-hosts file the ssh transport pins instance host keys in, read here rather than through the transport because the transport cannot tell a pin it failed to record from one it recorded: ssh reports the first only as a warning and still exits zero.
	knownHostsPath: string;
	logger: Logger;
	operatorLocalValues: () => OperatorLocalValues;
}

// The startup command waits for the archive at this path and extracts it into the payload directory; the control plane pushes it after the secrets document, so a boot that sees this file finds the secrets in place as well.
export function hostPayloadArchivePath(payloadDir: string): string {
	return join(payloadDir, PAYLOAD_ARCHIVE_NAME);
}

// The secrets document sits in the payload directory beside the extracted `host/` scripts rather than inside the archive the startup command unpacks as root: the control plane pushes it as the account it SSHes in as, which is not always the login user the payload runs as, so bootstrap reads it through its privileged runner when that account cannot.
export function hostSecretsPath(payloadDir: string): string {
	return join(payloadDir, SECRETS_FILE_NAME);
}

// The state record the startup command writes before any host script exists and bootstrap rewrites at each step: the one reading of an instance that answers before the payload is installed.
// An instance that answers before the payload is installed holds neither delivered file, which is exactly when the control plane has to push the payload archive and the secrets document again.
export function hostStateRecordPath(): string {
	return "/scratch/state/host.env";
}

// The instance's login user owns nothing under the payload directory the startup command installs, so the probe and both pushes reach it through the same privileged runner the host payload uses; a connection already running as root skips it.
const PRIVILEGED_RUNNER = 'priv() { if [ "$(id -u)" -eq 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1; then sudo -n "$@"; else printf \'host delivery: %s requires root and sudo is not installed\\n\' "${1:-command}" >&2; return 127; fi; }';

// The state record carries the engine API key, so the probe sources it on the instance and prints only the fields the reconcile reads: the phase, the ready flag, the step, the error, and whether the two delivered files are still there. A record that is not there at all answers so, and one that is there but cannot be sourced is reported as unreadable instead of absent, because an unreadable record the control plane can still repair must not be pushed to as though the instance held nothing.
// The startup command writes that record as root before any host script exists, while this probe runs as the instance's login user, so a record this account cannot read is copied out by the privileged runner — the same way the payload reads a secrets document this account cannot — and removed once read.
// Every value the record contributes is collapsed onto one line, because the reader fills its fields one printed line at a time and a later line wins: a value carrying a newline would otherwise print a line of its own and override the reading the reconcile decides on.
function hostStateProbeCommand(recordPath: string, secretsFile: string, archivePath: string): string {
	const script = [
		"set +eu",
		PRIVILEGED_RUNNER,
		`file=${shellQuote(recordPath)}`,
		`secrets_file=${shellQuote(secretsFile)}`,
		`archive=${shellQuote(archivePath)}`,
		'if [ -s "$secrets_file" ]; then printf "secrets=present\\n"; else printf "secrets=missing\\n"; fi',
		'if [ -s "$archive" ]; then printf "archive=present\\n"; else printf "archive=missing\\n"; fi',
		'if [ ! -f "$file" ]; then printf "state=missing\\n"; exit 0; fi',
		'readable="$file"; copy=""',
		'if [ ! -r "$file" ]; then copy="$(mktemp)" || { printf "state=unreadable\\n"; exit 0; }; if ! priv cat "$file" >"$copy" 2>/dev/null; then rm -f "$copy"; printf "state=unreadable\\n"; exit 0; fi; readable="$copy"; fi',
		'if ! . "$readable" >/dev/null 2>&1; then if [ -n "$copy" ]; then rm -f "$copy"; fi; printf "state=unreadable\\n"; exit 0; fi',
		'if [ -n "$copy" ]; then rm -f "$copy"; fi',
		'printf "state=present\\n"',
		'oneline() { printf "%s" "${1:-}" | tr "\\n" " "; }',
		'printf "phase=%s\\n" "$(oneline "${HOST_PHASE:-}")"',
		'printf "ready=%s\\n" "$(oneline "${HOST_READY:-}")"',
		'printf "step=%s\\n" "$(oneline "${HOST_BOOTSTRAP_STEP:-}")"',
		'printf "error=%s\\n" "$(oneline "${HOST_ERROR:-}")"',
	].join("; ");
	return `bash -c ${shellQuote(script)}`;
}

// The document is sourced by the payload's bootstrap script, so every value is shell-quoted: a token carrying a quote, a space, or a newline reaches the payload as one value instead of as shell syntax.
function renderHostSecretsDocument(secrets: HostSecrets): string {
	const lines: string[] = [];
	if (secrets.hfToken !== null && secrets.hfToken.length > 0) {
		lines.push(`HF_TOKEN=${shellQuote(secrets.hfToken)}`);
	}
	lines.push(`TELA_API_KEY=${shellQuote(secrets.telaApiKey)}`);
	return `${lines.join("\n")}\n`;
}

// The filesystem reports a source this process may not list or read only by throwing, and that errno would escape the fold the delivery path bounds and reports a failed delivery through, so both failures the payload build can meet are translated here into the transport's typed error, carrying the errno in the message so an operator can tell a source that is not there from one this process may not read. The guard accepts any `Error` carrying a string `code`, not only the errno codes a syscall reports, so a failure shaped like one is translated the same way; an exception of any other shape is a programming error and propagates.
function payloadSourceFailure(message: string, error: unknown): never {
	if (!isFileSystemError(error)) throw error;
	throw new SshError(`${message}: ${describeFileSystemError(error)}`, { cause: error });
}

function listPayloadFiles(root: string, files: FileAccess): string[] {
	try {
		return files.listFiles(root);
	} catch (error) {
		payloadSourceFailure(`the host payload source ${root} could not be listed`, error);
	}
}

async function readPayloadFile(files: FileAccess, path: string, name: string): Promise<Uint8Array> {
	try {
		return await files.readFile(path);
	} catch (error) {
		payloadSourceFailure(`the host payload file ${name} could not be read`, error);
	}
}

async function collectEntries(
	root: string,
	prefix: string,
	files: FileAccess,
): Promise<TarEntry[]> {
	const entries: TarEntry[] = [];
	for (const file of listPayloadFiles(root, files)) {
		const name = `${prefix}/${relative(root, file).split(sep).join("/")}`;
		entries.push({
			name,
			bytes: await readPayloadFile(files, file, name),
			mode: name.endsWith(".sh") ? HOST_SCRIPT_MODE : PAYLOAD_FILE_MODE,
		});
	}
	return entries;
}

// The instance extracts whatever archive it is handed into its payload directory and counts it as delivered, so a source that is not there, holds nothing, or yields no bootstrap script fails the delivery as a named fault of its own instead of shipping an archive the instance extracts and then finds no bootstrap script in.
// A source that is not there is the listing's own errno rather than a separate existence probe, which cannot tell an absent source from one this process may not list.
// The archive records 0755 for every host script and 0644 for the rest of the payload.
// Every host script is invoked through bash, so a lost mode cannot break a boot.
async function buildHostPayload(
	hostDir: string,
	files: FileAccess,
	bootstrapScript: string,
): Promise<Uint8Array> {
	const entries = await collectEntries(hostDir, dirname(bootstrapScript), files);
	if (entries.length === 0) {
		throw new SshError(`the host payload source ${hostDir} holds no files`);
	}
	if (!entries.some((entry) => entry.name === bootstrapScript)) {
		throw new SshError(`the host payload source ${hostDir} holds no ${bootstrapScript}`);
	}
	return gzipSync(createTar(entries));
}

// ssh carries the file bytes on stdin, so no credential enters the remote command line, the instance's process list, or anything Massed echoes back; the temp file and the rename that follows it keep a half-written file from ever appearing under the final name.
function secretsPushCommand(payloadDir: string, secretsFile: string): string {
	const script = [
		"set -euo pipefail",
		PRIVILEGED_RUNNER,
		`file=${shellQuote(secretsFile)}`,
		`tmp="$file.tmp.$$"`,
		`priv mkdir -p ${shellQuote(payloadDir)}`,
		`priv install -m ${SECRETS_FILE_MODE.toString(8)} -o "$(id -un)" -g "$(id -gn)" /dev/null "$tmp"`,
		'priv tee "$tmp" >/dev/null',
		'priv mv -f "$tmp" "$file"',
	].join("; ");
	return `bash -c ${shellQuote(script)}`;
}

function payloadPushCommand(payloadDir: string, archivePath: string): string {
	const script = [
		"set -euo pipefail",
		PRIVILEGED_RUNNER,
		`archive=${shellQuote(archivePath)}`,
		`tmp="$archive.tmp.$$"`,
		`priv mkdir -p ${shellQuote(payloadDir)}`,
		'priv tee "$tmp" >/dev/null',
		`priv chmod ${PAYLOAD_FILE_MODE.toString(8)} "$tmp"`,
		'priv mv -f "$tmp" "$archive"',
	].join("; ");
	return `bash -c ${shellQuote(script)}`;
}

// OpenSSH reports a refused push or state-record probe with the reason on stderr and nothing else, so the reason rides the failure; it carries no credential, because the credential was never on the command line, and the shared excerpt scrubs what ssh echoes on its own and bounds what reaches lastError.
function sshExitFailure(step: string, result: ExecResult, operatorLocalValues: OperatorLocalValues): SshError {
	const excerpt = stderrExcerpt(result.stderr, operatorLocalValues);
	const detail = excerpt.length > 0 ? `: ${excerpt}` : "";
	return new SshError(`host ${step} exit ${result.code}${detail}`);
}

// The archive member the delivery requires is the bootstrap script's own path under the payload directory, and the tar encoder refuses a member that is absolute or carries an empty, `.`, or `..` segment with a plain Error that nothing above the delivery folds, so a path that cannot name a member is refused here rather than escaping as an unclassified exception.
function assertBootstrapMember(bootstrapScript: string): void {
	const segments = bootstrapScript.split("/");
	const hasUnusableSegment = segments.some((segment) => segment === "" || segment === "." || segment === "..");
	if (bootstrapScript.startsWith("/") || hasUnusableSegment || segments.length < 2) {
		throw new Error(`host payload bootstrap script must be a relative path inside a directory: ${bootstrapScript}`);
	}
}

export function createHostDelivery(options: HostDeliveryOptions): HostDelivery {
	assertBootstrapMember(options.bootstrapScript);
	const archivePath = hostPayloadArchivePath(options.payloadDir);
	const secretsFile = hostSecretsPath(options.payloadDir);
	const secretsCommand = secretsPushCommand(options.payloadDir, secretsFile);
	const archiveCommand = payloadPushCommand(options.payloadDir, archivePath);
	const probeCommand = hostStateProbeCommand(options.stateRecordPath, secretsFile, archivePath);
	// The filesystem reports a known-hosts file this process may not read only by throwing, and the reconcile's fold over the typed errors rethrows anything that is not an `SshError`, so this boundary translates that failure into the transport's typed error rather than letting an errno exception end the watchdog tick it was reported in.
	// An absent file is the errno of this read rather than a separate existence probe: `FileAccess.exists` is `existsSync`, which folds every stat failure — a containing directory this process may not traverse included — into false, and reading that as no pin abandons a working instance on the first tick.
	const readKnownHosts = async (): Promise<string> => {
		try {
			return new TextDecoder().decode(await options.files.readFile(options.knownHostsPath));
		} catch (error) {
			if (!isFileSystemError(error)) throw error;
			if (error.code === "ENOENT") return "";
			throw new SshError(`the pinned host keys could not be read: ${describeFileSystemError(error)}`, { cause: error });
		}
	};
	// ssh records a host key it could not save only as a warning and exits zero, so the pin is read from the known-hosts file itself: a connection this module makes without one fails here, naming the fault the push would otherwise report as an opaque host-key refusal.
	const requirePin = async (alias: string): Promise<void> => {
		if (knownHostsHasPin(await readKnownHosts(), alias)) return;
		throw new SshHostKeyPinError(`no host key pin is recorded for instance ${alias}`);
	};
	let cached: Promise<Uint8Array> | null = null;
	const payload = (): Promise<Uint8Array> => {
		if (cached !== null) return cached;
		const build = buildHostPayload(options.hostDir, options.files, options.bootstrapScript);
		cached = build;
		// A rejected build is dropped from the memo, so one transient filesystem error does not leave every later delivery answering from the same failure.
		build.catch(() => {
			if (cached === build) cached = null;
		});
		return build;
	};
	const push = async (command: string, bytes: Uint8Array, artifact: string): Promise<void> => {
		const result = await options.ssh.exec(command, { stdin: bytes, timeoutMs: PUSH_TIMEOUT_MS });
		if (result.code === 0) return;
		throw sshExitFailure(`${artifact} push`, result, options.operatorLocalValues());
	};
	return {
		deliver: async (alias, secrets) => {
			// The pin is checked before the secrets document crosses, which is the first connection carrying a credential.
			await requirePin(alias);
			// The archive is built before the secrets push and pushed after it, so a payload source that cannot be built leaves no credential on an instance that will never serve.
			const archive = await payload();
			// The secrets document goes first and the archive last, because the startup command waits for the archive: a boot that starts on the archive finds the secrets beside it.
			await push(secretsCommand, new TextEncoder().encode(renderHostSecretsDocument(secrets)), "secrets");
			await push(archiveCommand, archive, "payload archive");
			options.logger.debug("host payload delivered", { archiveBytes: archive.byteLength, payloadDir: options.payloadDir });
		},
		readStateRecord: async (alias) => {
			await requirePin(alias);
			const result = await options.ssh.exec(probeCommand, { timeoutMs: STATE_RECORD_TIMEOUT_MS });
			if (result.code !== 0) {
				throw sshExitFailure("state-record probe", result, options.operatorLocalValues());
			}
			try {
				return parseHostStateRecord(result.stdout);
			} catch (error) {
				if (!isHostStatusError(error)) throw error;
				throw new SshError(error.message, { cause: error });
			}
		},
	};
}
