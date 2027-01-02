import { ConfigurationError, createConfigDocument, type ConfigFileAccess } from "./config-files.ts";
import { controlledPublicKeyLine, publicKeyLineOf } from "./provisioner/control-key.ts";
import { secretPath, type SecretsStore } from "./secrets.ts";
import type {
	MassedRuntimeSettings,
	RuntimeSettings,
	Settings,
	SshKeyOwner,
	SshSettings,
	TelaRuntimeSettings,
	WebRuntimeSettings,
} from "./types.ts";

const PUBLIC_ORIGIN_MESSAGE = "must be an absolute http or https origin";

export interface SettingsProvider {
	get(): Settings;
}

// The origin a fresh install ships with: the browser on the machine the control plane runs on reaches it, and it is also what a deployment that never sets an origin keeps, which is why `placeholderOriginWarning` watches for it.
const PLACEHOLDER_PUBLIC_ORIGIN = "http://localhost";

export function defaultRuntimeSettings(): RuntimeSettings {
	return {
		web: { publicOrigin: PLACEHOLDER_PUBLIC_ORIGIN },
		massed: { extraSshKeyName: null },
		tela: {
			loraUrl: null,
			loraStrength: 1.0,
			sampler: "lcm",
			sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
			steps: null,
			shift: null,
			cfg: null,
		},
	};
}

// The URL constructor is the runtime's only URL parser and reports malformed input only by throwing a TypeError, so this single boundary translates that failure into a typed, checkable result; any other exception is a programming error and propagates.
export function tryParseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch (error) {
		if (error instanceof TypeError) return null;
		throw error;
	}
}

function isHttpsUrl(value: string): boolean {
	const parsed = tryParseUrl(value);
	return parsed !== null && parsed.protocol === "https:";
}

// An origin served to this machine alone needs no TLS: the browser reaches it over loopback, where the session cookie and the Tela links it builds are as safe as the machine itself.
const LOOPBACK_HOSTNAMES: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

function isLoopbackHttpOrigin(value: string): boolean {
	const parsed = tryParseUrl(value);
	if (parsed === null || parsed.protocol !== "http:") return false;
	return LOOPBACK_HOSTNAMES.includes(parsed.hostname);
}

// The browser is the only party that reaches the origin, and what depends on it is the browser's session cookie's Secure flag and the Tela links the dashboard hands out, so an origin on a public address stays refused until it is https.
export function unconfiguredSettingsWarnings(settings: Settings): string[] {
	const warnings: string[] = [];
	const origin = settings.web.publicOrigin;
	if (!isHttpsUrl(origin) && !isLoopbackHttpOrigin(origin)) {
		warnings.push(
			"settings.web.publicOrigin is not an https URL; set the public origin in the admin UI, because the session cookie's Secure flag and the Tela links are built from it",
		);
	}
	return warnings;
}

// The shipped placeholder clears the launch precondition like any other loopback origin, so a deployment nobody reaches on this machine would otherwise boot with no signal at all and mint `http://localhost` Tela links; this warns rather than refuses, because the same stored state is a working run on a workstation, and it stays out of `unconfiguredSettingsWarnings` so the launch precondition keeps its own list.
export function placeholderOriginWarning(settings: Settings): string | null {
	if (settings.web.publicOrigin !== PLACEHOLDER_PUBLIC_ORIGIN) return null;
	return `settings.web.publicOrigin is still the shipped placeholder ${PLACEHOLDER_PUBLIC_ORIGIN}; set the public origin in the admin UI, because the Tela links the dashboard hands out are built from it`;
}

export interface HuggingFaceLoraReference {
	repo: string;
	repoPath: string;
	// The last segment of repoPath, which the link has already proved is a .safetensors file name; a caller composing a host path uses this instead of re-deriving the segment.
	fileName: string;
	revision: string;
}

export type HuggingFaceLoraLink =
	| { kind: "ok"; reference: HuggingFaceLoraReference }
	| { kind: "invalid"; message: string };

// Hugging Face repository, revision, and file segments carry letters, digits, dots, dashes, and underscores; anything else would reach a host path or a shell argument unchecked.
const HUGGING_FACE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const HUGGING_FACE_LINK_SHAPE = "must be a huggingface.co/<owner>/<repo>/(blob|resolve)/<revision>/<path> link";

function invalidLoraLink(message: string): HuggingFaceLoraLink {
	return { kind: "invalid", message };
}

// The settings save and the pre-launch refusal call this same parser, so the stored link and the repository, repository path, and revision the host downloads cannot disagree.
export function parseHuggingFaceLoraLink(value: string): HuggingFaceLoraLink {
	const url = tryParseUrl(value);
	if (url === null) return invalidLoraLink("must be an absolute https URL on huggingface.co");
	if (url.protocol !== "https:" || url.hostname !== "huggingface.co" || url.port !== "" || url.username !== "" || url.password !== "") {
		return invalidLoraLink("must be an absolute https URL on huggingface.co");
	}
	if (url.search !== "" || url.hash !== "") return invalidLoraLink("must not carry a query or fragment");
	// The URL parser resolves a .. segment away before the pathname is read, so the raw link is checked to refuse one instead of accepting the normalized path.
	if (/(?:^|\/)\.\.(?:\/|$)/.test(value)) return invalidLoraLink("must not contain a .. path segment");
	const segments = url.pathname.split("/").slice(1);
	if (segments.includes("")) return invalidLoraLink("must not contain an empty path segment");
	const [owner, repository, mode, revision, ...pathParts] = segments;
	if (owner === undefined || repository === undefined || mode === undefined || revision === undefined || pathParts.length === 0) {
		return invalidLoraLink(HUGGING_FACE_LINK_SHAPE);
	}
	if (mode !== "blob" && mode !== "resolve") return invalidLoraLink(HUGGING_FACE_LINK_SHAPE);
	const fields = [owner, repository, revision, ...pathParts];
	if (!fields.every((part) => HUGGING_FACE_SEGMENT.test(part))) {
		return invalidLoraLink("must have a plausible owner, repository, revision, and file path");
	}
	// The host refuses any destination path containing .., so a segment like pika..v2.safetensors is refused here rather than at boot.
	if (fields.some((part) => part.includes(".."))) return invalidLoraLink("must not contain .. in any path segment");
	const fileName = pathParts.slice(-1)[0];
	if (fileName === undefined || !fileName.endsWith(".safetensors")) {
		return invalidLoraLink("must name a .safetensors file");
	}
	return {
		kind: "ok",
		reference: {
			repo: `${owner}/${repository}`,
			repoPath: pathParts.join("/"),
			fileName,
			revision,
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new ConfigurationError(`${where} must be an object`);
	return value;
}

const NON_EMPTY_STRING_MESSAGE = "must be a non-empty string";

function requireString(value: unknown, where: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new ConfigurationError(`${where} ${NON_EMPTY_STRING_MESSAGE}`);
	}
	return value;
}

// The value is the exact origin the browser's session cookie and the Tela links are built from, so parsed.origin drops a trailing slash and any path, query, or fragment, and comparing against it rejects all of those.
function isExactHttpOrigin(origin: string): boolean {
	const parsed = tryParseUrl(origin);
	if (parsed === null) return false;
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	return parsed.origin === origin;
}

function requirePublicOrigin(value: unknown, where: string): string {
	const origin = requireString(value, where);
	if (!isExactHttpOrigin(origin)) throw new ConfigurationError(`${where} ${PUBLIC_ORIGIN_MESSAGE}`);
	return origin;
}

function optionalString(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	return requireString(value, where);
}

// Linux caps one argv entry at 128 KiB, so an engine argument anywhere near that length is nonsense already, and a value above this cap is refused at save instead of inside `docker run`, whose refusal names the engine rather than the setting.
const MAX_LAUNCH_VALUE_CHARS = 1024;

// Number() also reads hexadecimal and binary literals, so the plain-decimal pattern is what makes the validator's promise of finite numbers true.
const PLAIN_DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function isFiniteNumberText(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length > 0 && PLAIN_DECIMAL_NUMBER.test(trimmed) && Number.isFinite(Number(trimmed));
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

// A sampler name and a sigma schedule carry only the token characters their values need, so a value with a space, quote, or shell metacharacter is refused at save instead of relying on downstream shell quoting.
const SAMPLER_TOKEN = /^[A-Za-z0-9_.-]+$/;
const SIGMA_KNOTS_CHARSET = /^[0-9eE+., -]+$/;

// A control character is refused before the value is stored: sampler, sigma knots, and shift reach the engine through host/env.sh's one-argument-per-line encoding, where a control character would split one value into several argv entries, and the URL parser strips ASCII tab and newline from a LoRA link, so a link carrying one would validate but be stored with the character still in it.
function requireNoControlCharacters(value: string, where: string): string {
	if (CONTROL_CHARACTER.test(value)) throw new ConfigurationError(`${where} must not contain control characters`);
	return value;
}

function optionalLoraUrl(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new ConfigurationError(`${where} must be a string`);
	const link = requireNoControlCharacters(value, where).trim();
	if (link.length === 0) return null;
	if (link.length > MAX_LAUNCH_VALUE_CHARS) {
		throw new ConfigurationError(`${where} must be at most ${MAX_LAUNCH_VALUE_CHARS} characters`);
	}
	const parsed = parseHuggingFaceLoraLink(link);
	if (parsed.kind === "invalid") throw new ConfigurationError(`${where} ${parsed.message}`);
	return link;
}

// The admin panel sends a numeric setting as the operator's raw text, so a numeric string is parsed here and stored as the number the engine receives; a blank, non-numeric, or non-positive value is refused with the same message an out-of-range number gets.
function requirePositiveNumber(value: unknown, where: string): number {
	const message = `${where} must be a finite number above zero`;
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) throw new ConfigurationError(message);
		return value;
	}
	if (typeof value !== "string" || !isFiniteNumberText(value)) throw new ConfigurationError(message);
	const number = Number(value.trim());
	if (number <= 0) throw new ConfigurationError(message);
	return number;
}

function optionalPositiveNumber(value: unknown, where: string): number | null {
	if (value === null || value === undefined) return null;
	return requirePositiveNumber(value, where);
}

function optionalSteps(value: unknown, where: string): number | null {
	const message = `${where} must be a positive whole number`;
	if (value === null || value === undefined) return null;
	if (typeof value === "number") {
		if (!Number.isInteger(value) || value <= 0) throw new ConfigurationError(message);
		return value;
	}
	if (typeof value !== "string" || !isFiniteNumberText(value)) throw new ConfigurationError(message);
	const steps = Number(value.trim());
	if (!Number.isInteger(steps) || steps <= 0) throw new ConfigurationError(message);
	return steps;
}

// The sampler is trimmed after the control characters are refused, so the returned string is exactly the one this validator checked, and a blank value returns null so --sampler is left off the engine command.
// A leading - reaches the engine as "--sampler -x", where an argv parser reads the next token as an option rather than as the sampler's value.
function optionalSampler(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new ConfigurationError(`${where} must be a string`);
	const sampler = requireNoControlCharacters(value, where).trim();
	if (sampler.length === 0) return null;
	if (sampler.length > MAX_LAUNCH_VALUE_CHARS) {
		throw new ConfigurationError(`${where} must be at most ${MAX_LAUNCH_VALUE_CHARS} characters`);
	}
	if (sampler.startsWith("-")) throw new ConfigurationError(`${where} must not start with -`);
	if (!SAMPLER_TOKEN.test(sampler)) {
		throw new ConfigurationError(`${where} must contain only letters, digits, dots, dashes, and underscores`);
	}
	return sampler;
}

// The returned string is the one that was validated: each part is trimmed here rather than left for the engine to read, and the control characters are refused before that trimming so a tab cannot reach the engine through the part that carries it; a blank value returns null so --knots is left off the engine command.
// A leading - reaches the engine as "--knots -1.0,0.0", where an argv parser reads the next token as an option rather than as the knots' value.
// Only digits, signs, decimal points, exponent letters, commas, and the spaces trimming accepts around each part may appear, so quotes and shell metacharacters are refused at save.
function optionalSigmaKnots(value: unknown, where: string): string | null {
	const message = `${where} must be at least two comma-separated finite numbers`;
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new ConfigurationError(message);
	requireNoControlCharacters(value, where);
	if (value.trim().length === 0) return null;
	if (!SIGMA_KNOTS_CHARSET.test(value)) throw new ConfigurationError(message);
	const parts = value.split(",").map((part) => part.trim());
	if (parts.length < 2 || !parts.every(isFiniteNumberText)) throw new ConfigurationError(message);
	const knots = parts.join(",");
	if (knots.length > MAX_LAUNCH_VALUE_CHARS) {
		throw new ConfigurationError(`${where} must be at most ${MAX_LAUNCH_VALUE_CHARS} characters`);
	}
	if (knots.startsWith("-")) throw new ConfigurationError(`${where} must not start with -`);
	return knots;
}

// The upstream --shift value is a video/audio ratio such as 12/3; each part is trimmed and checked as a finite number above zero, and the returned string is the normalized form that was checked, while a blank value is refused rather than dropped.
// A leading - would reach the engine as "--shift -12/3", where an argv parser reads the next token as an option rather than as the shift's value, and a control character would split the one-argument-per-line serve argv the way it would for the sampler.
function optionalShift(value: unknown, where: string): string | null {
	const message = `${where} must be two finite numbers above zero separated by /`;
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new ConfigurationError(message);
	requireNoControlCharacters(value, where);
	const shift = value.trim();
	if (shift.length === 0) throw new ConfigurationError(message);
	if (shift.length > MAX_LAUNCH_VALUE_CHARS) {
		throw new ConfigurationError(`${where} must be at most ${MAX_LAUNCH_VALUE_CHARS} characters`);
	}
	if (shift.startsWith("-")) throw new ConfigurationError(`${where} must not start with -`);
	const parts = shift.split("/");
	if (parts.length !== 2) throw new ConfigurationError(message);
	const videoText = parts[0]?.trim();
	const audioText = parts[1]?.trim();
	if (videoText === undefined || audioText === undefined || !isFiniteNumberText(videoText) || !isFiniteNumberText(audioText)) {
		throw new ConfigurationError(message);
	}
	if (Number(videoText) <= 0 || Number(audioText) <= 0) throw new ConfigurationError(message);
	return `${videoText}/${audioText}`;
}

// Upstream reads --knots and --steps as mutually exclusive with the last flag winning, so a launch passing both would depend on argv order; the settings save and the pre-launch refusal share this one check so the stored document and the prerequisite row cannot disagree.
export function telaStepsKnotsRefusal(tela: TelaRuntimeSettings): string | null {
	if (tela.steps === null || tela.sigmaKnots === null) return null;
	return "settings.tela.steps and settings.tela.sigmaKnots must not both be set";
}

function deepMerge(base: unknown, patch: unknown): unknown {
	if (!isRecord(patch)) return patch;
	if (!isRecord(base)) return patch;
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		// A patch arrives as parsed JSON, so it can carry its own __proto__ key, and assigning that key invokes the prototype setter instead of creating a property; the keys naming a prototype are dropped rather than merged.
		if (key === "__proto__" || key === "constructor") continue;
		merged[key] = deepMerge(base[key], value);
	}
	return merged;
}

// The document is rebuilt field by field, so a stored row keeps the keys this build still reads and any key it no longer carries is dropped rather than rejected.
export function validateRuntimeSettings(input: unknown, defaults: RuntimeSettings): RuntimeSettings {
	const raw = requireRecord(deepMerge(defaults, input), "settings");
	const web = requireRecord(raw.web, "settings.web");
	const massed = requireRecord(raw.massed, "settings.massed");
	const tela = requireRecord(raw.tela, "settings.tela");

	const webSettings: WebRuntimeSettings = {
		publicOrigin: requirePublicOrigin(web.publicOrigin, "settings.web.publicOrigin"),
	};
	const massedSettings: MassedRuntimeSettings = {
		extraSshKeyName: optionalString(massed.extraSshKeyName, "settings.massed.extraSshKeyName"),
	};
	const telaSettings: TelaRuntimeSettings = {
		loraUrl: optionalLoraUrl(tela.loraUrl, "settings.tela.loraUrl"),
		loraStrength: requirePositiveNumber(tela.loraStrength, "settings.tela.loraStrength"),
		sampler: optionalSampler(tela.sampler, "settings.tela.sampler"),
		sigmaKnots: optionalSigmaKnots(tela.sigmaKnots, "settings.tela.sigmaKnots"),
		steps: optionalSteps(tela.steps, "settings.tela.steps"),
		shift: optionalShift(tela.shift, "settings.tela.shift"),
		cfg: optionalPositiveNumber(tela.cfg, "settings.tela.cfg"),
	};
	const telaRefusal = telaStepsKnotsRefusal(telaSettings);
	if (telaRefusal !== null) throw new ConfigurationError(telaRefusal);

	return { web: webSettings, massed: massedSettings, tela: telaSettings };
}

export function runtimeFromSettings(settings: Settings): RuntimeSettings {
	return {
		web: { publicOrigin: settings.web.publicOrigin },
		massed: { extraSshKeyName: settings.massed.extraSshKeyName },
		tela: {
			loraUrl: settings.tela.loraUrl,
			loraStrength: settings.tela.loraStrength,
			sampler: settings.tela.sampler,
			sigmaKnots: settings.tela.sigmaKnots,
			steps: settings.tela.steps,
			shift: settings.tela.shift,
			cfg: settings.tela.cfg,
		},
	};
}

function sshKeyOwner(privateKeyPem: string | null, claimedLine: string | null): SshKeyOwner {
	if (privateKeyPem === null) return "none";
	return claimedLine !== null ? "control-plane" : "operator";
}

export function mergeSettings(
	runtime: RuntimeSettings,
	secrets: SecretsStore,
	secretsDir: string,
	recordedControlPublicLine: string | null,
): Settings {
	const privateKeyPem = secrets.read("sshPrivateKey");
	// One derivation of the stored key serves both ownership and the vendor comparison a launch makes, so a launch checks Massed's entry against exactly the key this control plane is holding whichever side supplied it.
	const storedPublicKeyLine = privateKeyPem === null ? null : publicKeyLineOf(privateKeyPem);
	const claimedLine = controlledPublicKeyLine(storedPublicKeyLine, recordedControlPublicLine);
	const sshSettings: SshSettings = {
		privateKeyPath: privateKeyPem === null ? null : secretPath(secretsDir, "sshPrivateKey"),
		keyOwner: sshKeyOwner(privateKeyPem, claimedLine),
		storedPublicKeyLine,
	};
	return {
		web: { ...runtime.web },
		massed: { ...runtime.massed, token: secrets.read("massedToken") },
		ssh: sshSettings,
		tela: { ...runtime.tela },
	};
}

export interface RuntimeConfigDocument {
	runtime: RuntimeSettings;
	// The public line of the private key the control plane generated itself: a stored key whose derived line matches it is this control plane's own, and any other stored key belongs to the operator. It lives in this document so no settings write can claim or drop ownership of a stored key.
	controlKeyPublicLine: string | null;
}

// A blank claim names no key, which is what clearing it by hand leaves behind, so it reads back as no claim rather than failing the boot.
function optionalClaim(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new ConfigurationError("settings.controlKeyPublicLine must be a string or null");
	return value.trim() === "" ? null : value;
}

export function validateRuntimeConfigDocument(
	input: unknown,
	defaults: RuntimeSettings,
): RuntimeConfigDocument {
	const record = requireRecord(input, "settings");
	return {
		runtime: validateRuntimeSettings(input, defaults),
		controlKeyPublicLine: optionalClaim(record.controlKeyPublicLine),
	};
}

// The stored document is the whole configuration the deployment boots on, so a document that has lost a key is refused rather than booting on the shipped default for that key: `web.publicOrigin` alone decides the session cookie's `Secure` flag and every Tela link the dashboard mints, and a lost ownership claim would hand the control plane's own generated key to the operator.
// A settings patch carries only what the operator changed and is merged over the settings in force, which is what validateRuntimeSettings does.
const STORED_DOCUMENT_FIELDS: readonly (readonly [section: string, field: string])[] = [
	["web", "publicOrigin"],
	["massed", "extraSshKeyName"],
	["tela", "loraUrl"],
	["tela", "loraStrength"],
	["tela", "sampler"],
	["tela", "sigmaKnots"],
	["tela", "steps"],
	["tela", "shift"],
	["tela", "cfg"],
];

function requireStoredFields(record: Record<string, unknown>): void {
	for (const [section, field] of STORED_DOCUMENT_FIELDS) {
		const value = record[section];
		if (!isRecord(value) || !Object.hasOwn(value, field)) {
			throw new ConfigurationError(`settings.${section}.${field} is missing`);
		}
	}
	if (!Object.hasOwn(record, "controlKeyPublicLine")) {
		throw new ConfigurationError("settings.controlKeyPublicLine is missing");
	}
}

export function validateStoredRuntimeConfigDocument(
	input: unknown,
	defaults: RuntimeSettings,
): RuntimeConfigDocument {
	const record = requireRecord(input, "settings");
	requireStoredFields(record);
	return validateRuntimeConfigDocument(record, defaults);
}

export function runtimeConfigDocumentText(document: RuntimeConfigDocument): string {
	return `${JSON.stringify({ ...document.runtime, controlKeyPublicLine: document.controlKeyPublicLine }, null, "\t")}\n`;
}

export interface RuntimeSettingsStore extends SettingsProvider {
	runtime(): RuntimeSettings;
	update(patch: unknown): RuntimeSettings;
	controlKeyPublicLine(): string | null;
	setControlKeyPublicLine(line: string | null): void;
}

export interface RuntimeSettingsStoreOptions {
	path: string;
	files: ConfigFileAccess;
	secrets: SecretsStore;
	secretsDir: string;
	defaults: RuntimeSettings;
}

export function createRuntimeSettingsStore(options: RuntimeSettingsStoreOptions): RuntimeSettingsStore {
	const document = createConfigDocument<RuntimeConfigDocument>(
		{
			path: options.path,
			label: "runtime settings",
			seed: () => ({
				runtime: validateRuntimeSettings(options.defaults, options.defaults),
				controlKeyPublicLine: null,
			}),
			validate: (value) => validateStoredRuntimeConfigDocument(value, options.defaults),
			serialize: runtimeConfigDocumentText,
		},
		options.files,
	);
	let current = document.load();
	const save = (next: RuntimeConfigDocument): void => {
		document.save(next);
		current = next;
	};
	return {
		runtime: () => current.runtime,
		get: () =>
			mergeSettings(current.runtime, options.secrets, options.secretsDir, current.controlKeyPublicLine),
		update(patch) {
			const runtime = validateRuntimeSettings(patch, current.runtime);
			// The ownership claim rides the same document and is carried over unchanged, so a settings write can neither claim a stored key nor drop the claim on it.
			save({ runtime, controlKeyPublicLine: current.controlKeyPublicLine });
			return runtime;
		},
		controlKeyPublicLine: () => current.controlKeyPublicLine,
		setControlKeyPublicLine(line) {
			save({ runtime: current.runtime, controlKeyPublicLine: line });
		},
	};
}

// The claim is not part of the fixed settings a caller hands in, so a static store keeps it in memory for the boot that records one.
export function staticSettingsStore(settings: Settings): RuntimeSettingsStore {
	let controlKeyPublicLine: string | null = null;
	return {
		get: () => settings,
		runtime: () => runtimeFromSettings(settings),
		update: () => {
			throw new Error("settings store is read-only");
		},
		controlKeyPublicLine: () => controlKeyPublicLine,
		setControlKeyPublicLine: (line) => {
			controlKeyPublicLine = line;
		},
	};
}
