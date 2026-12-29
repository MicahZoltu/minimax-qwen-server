import { CONTROL_KEY_MARKER_KV_KEY } from "./constants.ts";
import { parseJsonText } from "./json.ts";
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

export const SETTINGS_KV_KEY = "runtime.settings";

const PUBLIC_ORIGIN_MESSAGE = "must be an absolute http or https origin";

export interface SettingsProvider {
	get(): Settings;
}

export interface RuntimeSettingsStore extends SettingsProvider {
	runtime(): RuntimeSettings;
	update(patch: unknown): RuntimeSettings;
}

export function defaultRuntimeSettings(): RuntimeSettings {
	return {
		web: { publicOrigin: "http://localhost" },
		massed: { extraSshKeyName: null },
		tela: {
			loraUrl: null,
			loraStrength: 1.0,
			sampler: "lcm",
			sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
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

export function unconfiguredSettingsWarnings(settings: Settings): string[] {
	const warnings: string[] = [];
	if (!isHttpsUrl(settings.web.publicOrigin)) {
		warnings.push("settings.web.publicOrigin is not an https URL; set the public origin in the admin UI");
	}
	return warnings;
}

export interface HuggingFaceLoraReference {
	repo: string;
	repoPath: string;
	destPath: string;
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

// The settings save and the pre-launch refusal call this same parser, so the stored link and the repository, revision, and destination the host downloads cannot disagree.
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
	if (![owner, repository, revision, ...pathParts].every((part) => HUGGING_FACE_SEGMENT.test(part))) {
		return invalidLoraLink("must have a plausible owner, repository, revision, and file path");
	}
	const fileName = pathParts.slice(-1)[0];
	if (fileName === undefined || !fileName.endsWith(".safetensors")) {
		return invalidLoraLink("must name a .safetensors file");
	}
	return {
		kind: "ok",
		reference: {
			repo: `${owner}/${repository}`,
			repoPath: pathParts.join("/"),
			destPath: `loras/${fileName}`,
			revision,
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${where} must be an object`);
	return value;
}

function requireString(value: unknown, where: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${where} must be a non-empty string`);
	}
	return value;
}

// Downstream code concatenates "<publicOrigin>/host/...", so the value must be the exact origin; parsed.origin drops a trailing slash and any path, query, or fragment, so comparing against it rejects all of those.
function isExactHttpOrigin(origin: string): boolean {
	const parsed = tryParseUrl(origin);
	if (parsed === null) return false;
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	return parsed.origin === origin;
}

function requirePublicOrigin(value: unknown, where: string): string {
	const origin = requireString(value, where);
	if (!isExactHttpOrigin(origin)) throw new Error(`${where} ${PUBLIC_ORIGIN_MESSAGE}`);
	return origin;
}

function optionalString(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	return requireString(value, where);
}

function optionalLoraUrl(value: unknown, where: string): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new Error(`${where} must be a string`);
	const link = value.trim();
	if (link.length === 0) return null;
	const parsed = parseHuggingFaceLoraLink(link);
	if (parsed.kind === "invalid") throw new Error(`${where} ${parsed.message}`);
	return link;
}

function requireLoraStrength(value: unknown, where: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`${where} must be a finite number above zero`);
	}
	return value;
}

function isFiniteNumberText(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length > 0 && Number.isFinite(Number(trimmed));
}

function requireSigmaKnots(value: unknown, where: string): string {
	const message = `${where} must be at least two comma-separated finite numbers`;
	if (typeof value !== "string") throw new Error(message);
	const parts = value.split(",");
	if (parts.length < 2 || !parts.every(isFiniteNumberText)) throw new Error(message);
	return value;
}

function deepMerge(base: unknown, patch: unknown): unknown {
	if (!isRecord(patch)) return patch;
	if (!isRecord(base)) return patch;
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(patch)) {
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
		loraStrength: requireLoraStrength(tela.loraStrength, "settings.tela.loraStrength"),
		sampler: requireString(tela.sampler, "settings.tela.sampler"),
		sigmaKnots: requireSigmaKnots(tela.sigmaKnots, "settings.tela.sigmaKnots"),
	};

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

export interface SettingsKvStore {
	getKv(key: string): string | null;
	setKv(key: string, value: string): void;
}

export class DbSettingsStore implements RuntimeSettingsStore {
	private cache: RuntimeSettings;

	constructor(
		private readonly store: SettingsKvStore,
		private readonly secrets: SecretsStore,
		private readonly secretsDir: string,
		seed: RuntimeSettings,
	) {
		const existing = store.getKv(SETTINGS_KV_KEY);
		if (existing === null) {
			const seeded = validateRuntimeSettings(seed, seed);
			store.setKv(SETTINGS_KV_KEY, JSON.stringify(seeded));
			this.cache = seeded;
			return;
		}
		const parsed = parseJsonText(existing);
		if (parsed.kind === "not-json") {
			throw new Error(`stored runtime settings are not valid JSON: ${parsed.description}`);
		}
		this.cache = validateRuntimeSettings(parsed.value, seed);
	}

	runtime(): RuntimeSettings {
		return this.cache;
	}

	get(): Settings {
		return mergeSettings(
			this.cache,
			this.secrets,
			this.secretsDir,
			this.store.getKv(CONTROL_KEY_MARKER_KV_KEY),
		);
	}

	update(patch: unknown): RuntimeSettings {
		const next = validateRuntimeSettings(patch, this.cache);
		this.store.setKv(SETTINGS_KV_KEY, JSON.stringify(next));
		this.cache = next;
		return next;
	}
}

export function staticSettingsStore(settings: Settings): RuntimeSettingsStore {
	return {
		get: () => settings,
		runtime: () => runtimeFromSettings(settings),
		update: () => {
			throw new Error("settings store is read-only");
		},
	};
}
