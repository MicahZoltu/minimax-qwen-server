import { join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { Logger } from "../logger.ts";
import { redactText, scrubOperatorLocalValues, type OperatorLocalValues } from "../redaction.ts";
import { SshError, shellQuote } from "../remote/ssh.ts";
import type { FileAccess } from "../router.ts";
import { createTar, type TarEntry } from "../tar.ts";
import type { SshTransport } from "../types.ts";

const HOST_SCRIPT_MODE = 0o755;
const PAYLOAD_FILE_MODE = 0o644;
const SECRETS_FILE_MODE = 0o600;
const SECRETS_FILE_NAME = "host-secrets.env";
const PAYLOAD_ARCHIVE_NAME = "host-payload.tar.gz";
const PUSH_TIMEOUT_MS = 60_000;
// The push reason reaches lastError, which the instance view serves and the dashboard renders, so ssh's stderr is bounded there like the probe, guard, and tunnel excerpts are.
const MAX_PUSH_STDERR_EXCERPT_CHARS = 300;

// Every credential the instance boots with: the Hugging Face token the model download authenticates with, and the engine API key the control plane presents over the tunnel and the engine is started with.
export interface HostSecrets {
	hfToken: string | null;
	telaApiKey: string;
}

export interface HostDelivery {
	// Pushes the payload archive and the secrets document onto the instance the transport is connected to, at the paths the launch command told the instance to wait for; a second call delivers again, so a reboot or a control-plane restart that lost what it pushed is served without an operator action.
	deliver(secrets: HostSecrets): Promise<void>;
}

export interface HostDeliveryOptions {
	ssh: SshTransport;
	files: FileAccess;
	hostDir: string;
	payloadDir: string;
	logger: Logger;
	operatorLocalValues: () => OperatorLocalValues;
}

// The startup command waits for the archive at this path and extracts it into the payload directory; the control plane pushes it after the secrets document, so a boot that sees this file finds the secrets in place as well.
export function hostPayloadArchivePath(payloadDir: string): string {
	return join(payloadDir, PAYLOAD_ARCHIVE_NAME);
}

// The secrets document sits in the payload directory beside the extracted `host/` scripts rather than inside the archive the startup command unpacks as root: this file belongs to the account the control plane pushes as, which is the account bootstrap reads it as.
export function hostSecretsPath(payloadDir: string): string {
	return join(payloadDir, SECRETS_FILE_NAME);
}

// The state record the startup command writes before any host script exists and bootstrap rewrites at each step: the one reading of an instance that answers before the payload is installed, which is exactly when the control plane has to push it again.
export function hostStateRecordPath(): string {
	return "/scratch/state/host.env";
}

// The state record carries the engine API key, so the probe sources it on the instance and prints only the fields the reconcile reads; an instance whose record is missing or unreadable answers that it holds none rather than failing the read, because a record the control plane can still repair must not read as an unreadable instance.
export function hostStateRecordCommand(recordPath: string): string {
	const script = [
		"set +eu",
		`file=${shellQuote(recordPath)}`,
		'if [ ! -f "$file" ]; then printf "state=missing\\n"; exit 0; fi',
		'if ! . "$file" >/dev/null 2>&1; then printf "state=missing\\n"; exit 0; fi',
		'printf "state=present\\n"',
		'printf "phase=%s\\n" "${HOST_PHASE:-}"',
		'printf "ready=%s\\n" "${HOST_READY:-}"',
		'printf "step=%s\\n" "${HOST_BOOTSTRAP_STEP:-}"',
		'printf "error=%s\\n" "$(printf "%s" "${HOST_ERROR:-}" | tr "\\n" " ")"',
	].join("; ");
	return `bash -c ${shellQuote(script)}`;
}

// The document is sourced by host/bootstrap.sh, so every value is shell-quoted: a token carrying a quote, a space, or a newline reaches the payload as one value instead of as shell syntax.
export function renderHostSecretsDocument(secrets: HostSecrets): string {
	const lines: string[] = [];
	if (secrets.hfToken !== null && secrets.hfToken.length > 0) {
		lines.push(`HF_TOKEN=${shellQuote(secrets.hfToken)}`);
	}
	lines.push(`TELA_API_KEY=${shellQuote(secrets.telaApiKey)}`);
	return `${lines.join("\n")}\n`;
}

async function collectEntries(
	root: string,
	prefix: string,
	files: FileAccess,
): Promise<TarEntry[]> {
	if (!files.exists(root)) return [];
	const entries: TarEntry[] = [];
	for (const file of files.listFiles(root)) {
		const name = `${prefix}/${relative(root, file).split(sep).join("/")}`;
		entries.push({
			name,
			bytes: await files.readFile(file),
			mode: name.endsWith(".sh") ? HOST_SCRIPT_MODE : PAYLOAD_FILE_MODE,
		});
	}
	return entries;
}

// The archive records 0755 for every host script and 0644 for the rest of the payload.
// Every host script is invoked through bash, so a lost mode cannot break a boot.
export async function buildHostPayload(hostDir: string, files: FileAccess): Promise<Uint8Array> {
	const entries = await collectEntries(hostDir, "host", files);
	return gzipSync(createTar(entries));
}

// The instance's login user owns nothing under the payload directory, which the startup command creates as root, so both pushes reach it through the same privileged runner the host payload uses; a connection already running as root skips it.
const PRIVILEGED_RUNNER = 'priv() { if [ "$(id -u)" -eq 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1; then sudo -n "$@"; else printf \'host delivery: %s requires root and sudo is not installed\\n\' "${1:-command}" >&2; return 127; fi; }';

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

// OpenSSH reports a refused push with the reason on stderr and nothing else, so the reason rides the failure; it carries no credential, because the credential was never on the command line, and the operator-local values ssh echoes on its own are scrubbed before the excerpt is capped.
function pushFailure(what: string, result: { code: number; stderr: string }, operatorLocalValues: OperatorLocalValues): SshError {
	const scrubbed = redactText(scrubOperatorLocalValues(result.stderr, operatorLocalValues)).replace(/\s+/g, " ").trim();
	const excerpt = scrubbed.length > MAX_PUSH_STDERR_EXCERPT_CHARS ? `${scrubbed.slice(0, MAX_PUSH_STDERR_EXCERPT_CHARS)}...` : scrubbed;
	const detail = excerpt.length > 0 ? `: ${excerpt}` : "";
	return new SshError(`host ${what} push exit ${result.code}${detail}`);
}

export function createHostDelivery(options: HostDeliveryOptions): HostDelivery {
	const archivePath = hostPayloadArchivePath(options.payloadDir);
	const secretsFile = hostSecretsPath(options.payloadDir);
	const secretsCommand = secretsPushCommand(options.payloadDir, secretsFile);
	const archiveCommand = payloadPushCommand(options.payloadDir, archivePath);
	let cached: Promise<Uint8Array> | null = null;
	const payload = (): Promise<Uint8Array> => {
		if (cached !== null) return cached;
		const build = buildHostPayload(options.hostDir, options.files);
		cached = build;
		// A rejected build is dropped from the memo, so one transient filesystem error does not leave every later delivery answering from the same failure.
		build.catch(() => {
			if (cached === build) cached = null;
		});
		return build;
	};
	const push = async (command: string, bytes: Uint8Array, what: string): Promise<void> => {
		const result = await options.ssh.exec(command, { stdin: bytes, timeoutMs: PUSH_TIMEOUT_MS });
		if (result.code === 0) return;
		throw pushFailure(what, result, options.operatorLocalValues());
	};
	return {
		deliver: async (secrets) => {
			// The secrets document goes first and the archive last, because the startup command waits for the archive: a boot that starts on the archive finds the secrets beside it.
			await push(secretsCommand, new TextEncoder().encode(renderHostSecretsDocument(secrets)), "secrets");
			const archive = await payload();
			await push(archiveCommand, archive, "payload archive");
			options.logger.debug("host payload delivered", { archiveBytes: archive.byteLength, payloadDir: options.payloadDir });
		},
	};
}
