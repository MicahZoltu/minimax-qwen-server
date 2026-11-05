import type { ArtifactSourceName } from "./types.ts";

export const BUILT_IN_MODEL_ARTIFACT_SOURCE = "hf-download" as const;
export const BUILT_IN_IMAGE_ARTIFACT_SOURCE = "control-server" as const;

export const MODEL_ARTIFACT_SOURCES: readonly ArtifactSourceName[] = [
	BUILT_IN_MODEL_ARTIFACT_SOURCE,
	"massed-persistent",
];
export const IMAGE_ARTIFACT_SOURCES: readonly ArtifactSourceName[] = [
	BUILT_IN_IMAGE_ARTIFACT_SOURCE,
	"registry",
	"massed-persistent",
];

export interface RuntimeSettingsNormalizationChange {
	key: string;
	from: unknown;
	to: unknown;
}

export interface RuntimeSettingsNormalization {
	value: unknown;
	changes: RuntimeSettingsNormalizationChange[];
}

export type RuntimeSettingsNormalizationSource = "seed" | "persisted";

export type RuntimeSettingsNormalizationWarn = (
	message: string,
	fields?: Record<string, unknown>,
) => void;

export function reportRuntimeSettingsNormalization(
	source: RuntimeSettingsNormalizationSource,
	changes: readonly RuntimeSettingsNormalizationChange[],
	warn: RuntimeSettingsNormalizationWarn,
): void {
	if (changes.length === 0) return;
	warn("runtime settings were normalized to supported artifact sources", { source, changes });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnumValue<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	if (typeof value !== "string") return false;
	return allowed.some((allowedValue) => allowedValue === value);
}

export function normalizeRuntimeSettingsDocument(input: unknown): RuntimeSettingsNormalization {
	if (!isRecord(input)) return { value: input, changes: [] };
	const artifacts = input.artifacts;
	if (!isRecord(artifacts)) return { value: input, changes: [] };
	const changes: RuntimeSettingsNormalizationChange[] = [];
	const normalizedArtifacts: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(artifacts)) {
		if (key === "cases") {
			changes.push({ key: "settings.artifacts.cases", from: value, to: null });
			continue;
		}
		normalizedArtifacts[key] = value;
	}
	const kinds = [
		{ kind: "models", allowed: MODEL_ARTIFACT_SOURCES, fallback: BUILT_IN_MODEL_ARTIFACT_SOURCE },
		{ kind: "image", allowed: IMAGE_ARTIFACT_SOURCES, fallback: BUILT_IN_IMAGE_ARTIFACT_SOURCE },
	] as const;
	for (const { kind, allowed, fallback } of kinds) {
		const entry = normalizedArtifacts[kind];
		if (!isRecord(entry)) continue;
		if (!("source" in entry)) continue;
		const source = entry.source;
		if (isEnumValue(source, allowed)) continue;
		normalizedArtifacts[kind] = { ...entry, source: fallback };
		changes.push({ key: `settings.artifacts.${kind}.source`, from: source, to: fallback });
	}
	if (changes.length === 0) return { value: input, changes: [] };
	return { value: { ...input, artifacts: normalizedArtifacts }, changes };
}
