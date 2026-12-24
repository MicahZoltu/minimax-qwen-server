const REDACTED = "[redacted]";

// Massed echoes an instance's startup command back, and that command embeds HOST_LAUNCH_TOKEN, so every key naming a secret-shaped field carries a secret.
const SECRET_KEY_NAMES = "token|password|secret|authorization|cookie|api[_-]?key|private[_-]?key|command[_-]?startup";

const SECRET_KEY = new RegExp(SECRET_KEY_NAMES, "i");

// A secret-shaped name and the value beside it, in an echoed command line, a query string, or a JSON pair inside a vendor message. The key run on either side of the secret name is bounded, so a long alphanumeric run cannot make the scan cost grow with the square of its length.
const SECRET_ASSIGNMENT_PATTERN = `([A-Za-z0-9_.-]{0,32}(?:${SECRET_KEY_NAMES})[A-Za-z0-9_.-]{0,32})([\"']?\\s*[:=]\\s*)(\\[redacted\\]|\"[^\"]*\"|'[^']*'|[^\\s,;'\"}\\]]+)`;

const BEARER_PATTERN = "\\b(bearer)\\s+[A-Za-z0-9._~+/=-]+";

function isSecretKey(key: string): boolean {
	return SECRET_KEY.test(key);
}

// A vendor message can echo the launch command it rejected, so secret-shaped values are scrubbed from the text itself and not only from keyed fields.
export function redactText(text: string): string {
	const bearer = new RegExp(BEARER_PATTERN, "gi");
	const assignment = new RegExp(SECRET_ASSIGNMENT_PATTERN, "gi");
	return text.replace(bearer, `$1 ${REDACTED}`).replace(assignment, `$1$2${REDACTED}`);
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
