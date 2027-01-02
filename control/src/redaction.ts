const REDACTED = "[redacted]";

// A vendor or host message can echo a credential, or the startup command Massed stores and echoes back, which carries the TELA launch settings, so every key naming a secret-shaped field carries a secret and the TELA settings ride the same scrub: an echo can reach lastError, which every signed-in member reads.
const SECRET_KEY_NAMES = "token|password|secret|authorization|cookie|api[_-]?key|engine[_-]?key|private[_-]?key|command[_-]?startup|tela[_-]lora[_-]download|tela[_-]lora[_-]strength|tela[_-]sampler|tela[_-]sigma[_-]knots|tela[_-]steps|tela[_-]shift|tela[_-]cfg";

const SECRET_KEY = new RegExp(SECRET_KEY_NAMES, "i");

// A secret-shaped name and the value beside it, in an echoed command line, a query string, or a JSON pair inside a vendor message. The key run on either side of the secret name is bounded, so a long alphanumeric run cannot make the scan cost grow with the square of its length. An unterminated quoted value ends at the token boundary, because a host-written excerpt can be truncated mid-value.
// A credential the control plane shell-quoted carries its quote as the four characters '\'' — the secrets document and the state record both hold values that way — so a single-quoted value spans those escaped quotes; without that the scan stops at the first inner quote and leaves the rest of the credential standing.
const SHELL_QUOTED_VALUE = "'(?:[^']|'\\\\'')*'";
// An unquoted value can carry a backslash-escaped quote too, which is how printf %q writes the state record's engine key, so an escape continues the token instead of ending it.
const UNQUOTED_VALUE = "(?:[^\\s,;'\"}\\]\\\\]|\\\\.)+";
const SECRET_ASSIGNMENT_PATTERN = `([A-Za-z0-9_.-]{0,32}(?:${SECRET_KEY_NAMES})[A-Za-z0-9_.-]{0,32})([\\"']?\\s*[:=]\\s*)(\\[redacted\\]|\\"[^\\"]*\\"|${SHELL_QUOTED_VALUE}|'[^']*'|\\"[^\\s,;}\\]]*|'[^\\s,;}\\]]*|${UNQUOTED_VALUE})`;

const BEARER_PATTERN = "\\b(bearer)\\s+[A-Za-z0-9._~+/=-]+";

function isSecretKey(key: string): boolean {
	return SECRET_KEY.test(key);
}

// A vendor message can echo the launch command it rejected, and an engine message can echo the deployment's own engine API key with nothing beside it naming it a secret, so secret-shaped values and the configured engine key are scrubbed from every text this redaction passes over rather than only from keyed fields.
export function redactText(text: string): string {
	const bearer = new RegExp(BEARER_PATTERN, "gi");
	const assignment = new RegExp(SECRET_ASSIGNMENT_PATTERN, "gi");
	const scrubbed = text.replace(bearer, `$1 ${REDACTED}`).replace(assignment, `$1$2${REDACTED}`);
	return scrubEngineApiKey(scrubbed, engineApiKeyProvider());
}

// The one rule for a keyed field map: a secret-shaped key hides its value outright, and every other value is scrubbed recursively.
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
	return redactObjectAt(fields, 0);
}

function redactValueAt(value: unknown, depth: number): unknown {
	if (depth > 6) return "[deep]";
	if (typeof value === "string") return redactText(value);
	if (Array.isArray(value)) return value.map((entry) => redactValueAt(entry, depth + 1));
	if (value instanceof Error) return redactText(value.message);
	if (!isRecord(value)) return value;
	return redactObjectAt(value, depth);
}

function redactObjectAt(value: Record<string, unknown>, depth: number): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = isSecretKey(key) ? REDACTED : redactValueAt(entry, depth + 1);
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A configured value matches only where it stands as its own token, so a short common value inside a longer word or path survives while the positions a message carries it in still match.
const TOKEN_CHAR_CLASS = "[A-Za-z0-9_./-]";

export const ENGINE_API_KEY_PLACEHOLDER = "<engine api key>";

// The engine API key is a configured value the control plane starts the engine with and presents on every engine request, so an engine or vendor message can echo it with no key naming it a secret; the deployment's own key is replaced wherever it stands as its own token.
export function scrubEngineApiKey(text: string, engineApiKey: string | null): string {
	if (engineApiKey === null || engineApiKey.length === 0) return text;
	const pattern = new RegExp(`(?<!${TOKEN_CHAR_CLASS})${escapeRegExpLiteral(engineApiKey)}(?!${TOKEN_CHAR_CLASS})`, "g");
	return text.replace(pattern, ENGINE_API_KEY_PLACEHOLDER);
}

// The deployment holds one engine API key, which the boot reads and a deployment's first launch mints, so the general redaction every log line and every error message passes through is handed a provider for it once by the composition root rather than the key as a value.
let engineApiKeyProvider: () => string | null = () => null;

export function configureEngineApiKey(provider: () => string | null): void {
	engineApiKeyProvider = provider;
}

const CREDENTIAL_PLACEHOLDER = "<credential>";

// A candidate secret is put to the vendor that issues it before the control plane stores it, and that vendor can echo the credential it refused in a body with no key naming it a secret, so the candidate itself is replaced wherever a failure message quoting the vendor is built; every occurrence goes, because over-scrubbing a message is the safe direction.
export function scrubCredential(text: string, credential: string): string {
	if (credential.length === 0) return text;
	return text.split(credential).join(CREDENTIAL_PLACEHOLDER);
}

// The values ssh carries on its own command line, which is what makes it echo them back in its stderr. None of them is a credential; they are the operator's local paths and login user.
export interface OperatorLocalValues {
	readonly privateKeyPath: string | null;
	readonly controlPath: string | null;
	readonly knownHostsPath: string | null;
	readonly loginUser: string | null;
}

const OPERATOR_LOCAL_PLACEHOLDERS = {
	privateKeyPath: "<private key path>",
	controlPath: "<control socket path>",
	knownHostsPath: "<known hosts path>",
	loginUser: "<login user>",
} as const;

const PATH_SHAPED_PLACEHOLDER = "<path>";

// OpenSSH writes operator-local values to stderr, and that stderr reaches a log line, a tunnel failure, a run error, and the admission event every signed-in member reads, so each configured value is replaced with a placeholder that names what was removed and every remaining path-shaped token follows it into a placeholder too.
export function scrubOperatorLocalValues(text: string, values: OperatorLocalValues): string {
	return scrubPathShapedContent(replaceConfiguredValues(text, values));
}

// One pass over the text keeps a placeholder from being rewritten by a later value, and the longest value goes first so a value that contains another one is scrubbed whole rather than in pieces.
function replaceConfiguredValues(text: string, values: OperatorLocalValues): string {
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
	const alternatives = [...placeholders.keys()]
		.sort((left, right) => right.length - left.length)
		.map(escapeRegExpLiteral)
		.join("|");
	const pattern = new RegExp(`(?<!${TOKEN_CHAR_CLASS})(?:${alternatives})(?!${TOKEN_CHAR_CLASS})`, "g");
	return text.replace(pattern, (matched) => placeholders.get(matched) ?? matched);
}

function escapeRegExpLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A configured value is matched exactly, so a path the caller did not configure, or one an excerpt cap cut in half, would survive that pass; this replaces every remaining path-shaped token, dots included, with a placeholder that does not claim the path is local while the ssh-visible reason printed beside it stays readable.
function scrubPathShapedContent(text: string): string {
	return text.replace(
		/(^|[\s"'(=:,;[])(?:~\/|\/)[^\s"'()[\] ,;:<>]*/g,
		(_match: string, lead: string) => `${lead}${PATH_SHAPED_PLACEHOLDER}`,
	);
}
