import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, posix } from "node:path";
import type { Paths } from "../config.ts";
import type {
	Case,
	CaseManifest,
	CasesOverrides,
	Condition,
	ConditionRole,
	ConditionType,
	MediaFile,
	OverrideCondition,
	Partition,
	Settings,
	Task,
} from "../types.ts";

export type { Paths } from "../config.ts";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);

type TagModality = "Picture" | "Image" | "Video" | "Audio";

interface ParsedTag {
	modality: TagModality;
	stem: string;
	label: string;
	index: number;
}

const TAG_PATTERN = /<(Picture|Image|Video|Audio)\s+(\d+)>|\b(Picture|Image|Video|Audio)\s+(\d+)\b/gi;

const ALLOWED_CONDITION_KEYS = new Set(["type", "uri", "role", "frameIndex", "startTimeSeconds", "tag"]);
const CONDITION_TYPES = new Set<ConditionType>(["image", "video", "video_audio", "audio"]);
const CONDITION_ROLES = new Set<ConditionRole>(["keyframe", "reference"]);
const FL2VA_KEYFRAME_SIGNATURES = new Set(["0", "-1", "-1,0"]);

export function validateConditions(c: Case): void {
	const keyframeFrames: number[] = [];
	const seenFrames = new Set<number>();
	let references = 0;
	for (const condition of c.conditions) {
		for (const key of Object.keys(condition)) {
			if (!ALLOWED_CONDITION_KEYS.has(key)) {
				throw new Error(`case ${c.id}: condition has disallowed key "${key}"`);
			}
		}
		if (!CONDITION_TYPES.has(condition.type)) {
			throw new Error(`case ${c.id}: condition type "${condition.type}" is not allowed`);
		}
		if (!CONDITION_ROLES.has(condition.role)) {
			throw new Error(`case ${c.id}: condition role "${condition.role}" is not allowed`);
		}
		if (condition.frameIndex !== undefined) {
			if (!Number.isInteger(condition.frameIndex)) {
				throw new Error(`case ${c.id}: frameIndex ${condition.frameIndex} must be an integer`);
			}
			if (seenFrames.has(condition.frameIndex)) {
				throw new Error(`case ${c.id}: duplicate frameIndex ${condition.frameIndex}`);
			}
			seenFrames.add(condition.frameIndex);
		}
		if (condition.startTimeSeconds !== undefined) {
			if (condition.role !== "reference" || (condition.type !== "video" && condition.type !== "video_audio")) {
				throw new Error(`case ${c.id}: startTimeSeconds is only allowed on video or video_audio references`);
			}
		}
		if (condition.role === "keyframe") {
			if (condition.frameIndex === undefined) {
				throw new Error(`case ${c.id}: keyframe condition requires a frameIndex`);
			}
			keyframeFrames.push(condition.frameIndex);
		} else {
			references += 1;
		}
	}
	if (keyframeFrames.length > 0) {
		const signature = [...keyframeFrames].sort((a, b) => a - b).join(",");
		if (!FL2VA_KEYFRAME_SIGNATURES.has(signature)) {
			throw new Error(`case ${c.id}: keyframe frameIndex signature (${signature}) is not an FL2VA signature`);
		}
	}
	if (c.partition === "ref2va" && references === 0) {
		throw new Error(`case ${c.id}: ref2va requires at least one reference condition`);
	}
}

export class CaseService {
	private cached: CaseManifest | null = null;

	constructor(
		private readonly paths: Paths,
		private readonly settings: Settings,
		private readonly overrides: CasesOverrides,
	) {}

	async scan(): Promise<CaseManifest> {
		await mkdir(this.paths.media, { recursive: true });
		await mkdir(this.paths.cases, { recursive: true });
		await this.cleanupTempDirs();
		const entries = await readdir(this.paths.cases, { withFileTypes: true });
		const zips = entries
			.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".zip"))
			.map((entry) => entry.name)
			.sort(naturalCompare);
		const cases: Case[] = [];
		for (const zip of zips) {
			try {
				const built = await this.buildCase(zip);
				validateConditions(built);
				cases.push(built);
			} catch (err) {
				console.error(`case scan failed for ${zip}: ${errorMessage(err)}`);
			}
		}
		const manifest: CaseManifest = { generatedAt: new Date().toISOString(), cases };
		await this.writeManifest(manifest);
		this.cached = manifest;
		return manifest;
	}

	manifest(): CaseManifest {
		if (this.cached) return this.cached;
		let text: string;
		try {
			text = readFileSync(this.paths.manifestPath, "utf8");
		} catch (err) {
			if (isNotFound(err)) return { generatedAt: new Date().toISOString(), cases: [] };
			throw new Error(`cannot read manifest ${this.paths.manifestPath}: ${errorMessage(err)}`);
		}
		let parsed: CaseManifest;
		try {
			parsed = JSON.parse(text) as CaseManifest;
		} catch (err) {
			throw new Error(`corrupt manifest ${this.paths.manifestPath}: ${errorMessage(err)}`);
		}
		this.cached = parsed;
		return parsed;
	}

	async uploadZips(files: { name: string; bytes: Uint8Array }[]): Promise<string[]> {
		await mkdir(this.paths.cases, { recursive: true });
		const saved: string[] = [];
		for (const file of files) {
			if (!isZipBytes(file.bytes)) {
				throw new Error(`upload "${file.name}": not a zip archive`);
			}
			const safe = safeZipName(file.name);
			await writeFile(join(this.paths.cases, safe), file.bytes);
			saved.push(safe);
		}
		return saved;
	}

	mediaRelPath(caseId: string, name: string): string {
		return posix.join(caseId, basename(name));
	}

	private async buildCase(zip: string): Promise<Case> {
		const caseId = caseIdFromZip(zip);
		const label = zip.replace(/\.zip$/i, "");
		const finalDir = join(this.paths.media, caseId);
		const tempDir = join(this.paths.media, `.tmp-${caseId}-${randomUUID().slice(0, 8)}`);
		await rm(tempDir, { recursive: true, force: true });
		await mkdir(tempDir, { recursive: true });
		try {
			await this.extractZip(join(this.paths.cases, zip), tempDir);

			const entries = await readdir(tempDir, { withFileTypes: true });
			const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
			const textFiles = names.filter((name) => name.toLowerCase().endsWith(".txt"));
			if (textFiles.length === 0) {
				throw new Error(`case ${caseId}: no prompt text file in ${zip}`);
			}
			const promptFile = await this.pickPromptFile(tempDir, textFiles);
			const promptText = await Bun.file(join(tempDir, promptFile)).text();

			const media: MediaFile[] = [];
			for (const name of names) {
				if (name === promptFile) continue;
				const type = conditionTypeForName(name);
				if (type) {
					media.push({ name, type, relPath: this.mediaRelPath(caseId, name) });
				}
			}
			media.sort((a, b) => naturalCompare(a.name, b.name));

			const generated = inferCase({
				caseId,
				label,
				zip,
				promptFile,
				promptText,
				media,
				mediaMount: this.settings.sglang.mediaMount,
				settings: this.settings,
			});
			const resolved = this.applyOverride(generated);
			await rm(finalDir, { recursive: true, force: true });
			await rename(tempDir, finalDir);
			return resolved;
		} catch (err) {
			await rm(tempDir, { recursive: true, force: true });
			throw err;
		}
	}

	private async cleanupTempDirs(): Promise<void> {
		const entries = await readdir(this.paths.media, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isDirectory() && entry.name.startsWith(".tmp-")) {
				await rm(join(this.paths.media, entry.name), { recursive: true, force: true });
			}
		}
	}

	private async pickPromptFile(dir: string, names: string[]): Promise<string> {
		const preferred = names.filter((name) => /prompt/i.test(name));
		const pool = preferred.length > 0 ? preferred : names;
		if (pool.length === 1) return pool[0]!;
		let best = pool[0]!;
		let bestSize = -1;
		for (const name of pool) {
			const info = await stat(join(dir, name));
			if (info.size > bestSize) {
				bestSize = info.size;
				best = name;
			}
		}
		return best;
	}

	private async extractZip(zipPath: string, destDir: string): Promise<void> {
		const proc = Bun.spawn(["unzip", "-o", "-q", zipPath, "-d", destDir], {
			stdout: "ignore",
			stderr: "pipe",
		});
		const code = await proc.exited;
		if (code !== 0) {
			const error = await new Response(proc.stderr).text();
			throw new Error(`unzip failed for ${basename(zipPath)} (exit ${code}): ${error.trim()}`);
		}
	}

	private async writeManifest(manifest: CaseManifest): Promise<void> {
		await mkdir(dirname(this.paths.manifestPath), { recursive: true });
		const temp = `${this.paths.manifestPath}.tmp-${process.pid}-${Date.now()}`;
		await writeFile(temp, `${JSON.stringify(manifest, null, "\t")}\n`, "utf8");
		await rename(temp, this.paths.manifestPath);
	}

	private applyOverride(source: Case): Case {
		const override = this.overrides.cases[source.id];
		if (!override) return source;
		const next: Case = { ...source };
		if (override.conditions) {
			next.conditions = override.conditions.map((condition) => this.resolveOverrideCondition(source, condition));
		}
		if (override.partition !== undefined) next.partition = override.partition;
		if (override.task !== undefined) next.task = override.task;
		if (override.durationSeconds !== undefined) next.durationSeconds = override.durationSeconds;
		if (override.aspectRatio !== undefined) next.aspectRatio = override.aspectRatio;
		if (override.shortEdge !== undefined) next.shortEdge = override.shortEdge;
		if (override.numInferenceSteps !== undefined) next.numInferenceSteps = override.numInferenceSteps;
		if (override.notes !== undefined) next.notes = override.notes;
		return next;
	}

	private resolveOverrideCondition(source: Case, override: OverrideCondition): Condition {
		const media = source.media.find((entry) => entry.name === override.file);
		if (!media) {
			throw new Error(`override for case ${source.id}: file "${override.file}" is not among the case media`);
		}
		const condition: Condition = {
			type: override.type,
			uri: fileUri(this.settings.sglang.mediaMount, media.relPath),
			role: override.role,
		};
		if (override.frameIndex !== undefined) condition.frameIndex = override.frameIndex;
		if (override.startTimeSeconds !== undefined) condition.startTimeSeconds = override.startTimeSeconds;
		return condition;
	}
}

interface InferInput {
	caseId: string;
	label: string;
	zip: string;
	promptFile: string;
	promptText: string;
	media: MediaFile[];
	mediaMount: string;
	settings: Settings;
}

function inferCase(input: InferInput): Case {
	const { media, promptText, mediaMount } = input;
	const images = media.filter((entry) => entry.type === "image");
	const base: Case = {
		id: input.caseId,
		label: input.label,
		zip: input.zip,
		partition: "ref2va",
		task: "ref2va",
		promptFile: input.promptFile,
		promptText,
		durationSeconds: input.settings.benchmark.defaultDurationSec,
		aspectRatio: input.settings.benchmark.defaultAspect,
		shortEdge: input.settings.benchmark.defaultShortEdge,
		numInferenceSteps: null,
		media,
		conditions: [],
		notes: "",
	};

	if (media.length === 0) {
		base.partition = "fl2va";
		base.task = "t2va";
		return base;
	}
	if (images.length === 2 && hasStartEndFraming(promptText, images)) {
		base.partition = "fl2va";
		base.task = "fl2va";
		base.conditions = startEndConditions(promptText, images, mediaMount);
		return base;
	}
	if (media.length === 1 && media[0]!.type === "image") {
		base.conditions = [referenceCondition(media[0]!, mediaMount)];
		return base;
	}
	base.conditions = orderedReferenceConditions(promptText, media, mediaMount);
	return base;
}

function hasStartEndFraming(prompt: string, images: MediaFile[]): boolean {
	const hasStartFile = images.some((entry) => /\bstart/i.test(entry.name));
	const hasEndFile = images.some((entry) => /\bend/i.test(entry.name));
	if (hasStartFile && hasEndFile) return true;
	return /starting\s+and\s+ending\s+frame|start\s+(?:image|frame)|end\s+(?:image|frame)|first\s+(?:and\s+last\s+)?frame|last\s+frame/i.test(
		prompt,
	);
}

function startEndConditions(prompt: string, images: MediaFile[], mediaMount: string): Condition[] {
	const ordered = orderedMedia(prompt, images);
	let start = images.find((entry) => /\bstart/i.test(entry.name)) ?? images.find((entry) => /\bfirst/i.test(entry.name));
	let end = images.find((entry) => /\bend/i.test(entry.name)) ?? images.find((entry) => /\blast/i.test(entry.name));
	if (!start || !end || start.name === end.name) {
		start = ordered[0] ?? images[0]!;
		end = ordered[ordered.length - 1] ?? images[images.length - 1]!;
	}
	return [
		{ type: "image", uri: fileUri(mediaMount, start.relPath), role: "keyframe", frameIndex: 0 },
		{ type: "image", uri: fileUri(mediaMount, end.relPath), role: "keyframe", frameIndex: -1 },
	];
}

function orderedReferenceConditions(prompt: string, media: MediaFile[], mediaMount: string): Condition[] {
	const conditions: Condition[] = [];
	const seen = new Set<string>();
	for (const tag of parseTags(prompt)) {
		const pool = media.filter((entry) => entry.type === modalityType(tag.modality));
		const match = matchMedia(tag.stem, pool);
		if (!match || seen.has(match.name)) continue;
		seen.add(match.name);
		conditions.push({
			type: match.type,
			uri: fileUri(mediaMount, match.relPath),
			role: "reference",
			tag: tag.label,
		});
	}
	if (conditions.length > 0) return conditions;
	for (const entry of media) {
		conditions.push({ type: entry.type, uri: fileUri(mediaMount, entry.relPath), role: "reference" });
	}
	return conditions;
}

function orderedMedia(prompt: string, media: MediaFile[]): MediaFile[] {
	const ordered: MediaFile[] = [];
	const seen = new Set<string>();
	for (const tag of parseTags(prompt)) {
		const pool = media.filter((entry) => entry.type === modalityType(tag.modality));
		const match = matchMedia(tag.stem, pool);
		if (!match || seen.has(match.name)) continue;
		seen.add(match.name);
		ordered.push(match);
	}
	return ordered;
}

function referenceCondition(media: MediaFile, mediaMount: string): Condition {
	return { type: media.type, uri: fileUri(mediaMount, media.relPath), role: "reference" };
}

function parseTags(prompt: string): ParsedTag[] {
	const tags: ParsedTag[] = [];
	TAG_PATTERN.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = TAG_PATTERN.exec(prompt)) !== null) {
		const modality = (match[1] ?? match[3]) as TagModality | undefined;
		const number = match[2] ?? match[4];
		if (!modality || !number) continue;
		tags.push({ modality, stem: `${modality} ${number}`, label: `<${modality} ${number}>`, index: match.index });
	}
	return tags;
}

function modalityType(modality: TagModality): ConditionType {
	if (modality === "Video") return "video";
	if (modality === "Audio") return "audio";
	return "image";
}

function matchMedia(tag: string, pool: MediaFile[]): MediaFile | undefined {
	const exact = pool.find((entry) => looseStem(entry.name) === looseStem(tag));
	if (exact) return exact;
	const padded = pool.find((entry) => numericStem(entry.name) === numericStem(tag));
	if (padded) return padded;
	const number = trailingNumber(tag);
	if (number === null) return undefined;
	const numeric = pool.filter((entry) => trailingNumber(entry.name) === number);
	return numeric.length === 1 ? numeric[0] : undefined;
}

function fileUri(mediaMount: string, relPath: string): string {
	const base = mediaMount.endsWith("/") ? mediaMount.slice(0, -1) : mediaMount;
	const relative = relPath.startsWith("/") ? relPath.slice(1) : relPath;
	return `file://${base}/${relative}`;
}

function conditionTypeForName(name: string): ConditionType | null {
	const extension = extname(name).toLowerCase();
	if (IMAGE_EXTENSIONS.has(extension)) return "image";
	if (VIDEO_EXTENSIONS.has(extension)) return "video";
	if (AUDIO_EXTENSIONS.has(extension)) return "audio";
	return null;
}

function caseIdFromZip(zip: string): string {
	return stem(zip)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function stem(name: string): string {
	return name.replace(/\.[^.]+$/, "");
}

function looseStem(name: string): string {
	return stem(name)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function numericStem(name: string): string {
	return looseStem(name).replace(/\d+/g, (digits) => String(Number(digits)));
}

function trailingNumber(name: string): number | null {
	const match = stem(name).match(/(\d+)\s*$/);
	return match && match[1] ? Number(match[1]) : null;
}

function isZipBytes(bytes: Uint8Array): boolean {
	if (bytes.length < 4) return false;
	if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
	return bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07;
}

function safeZipName(name: string): string {
	if (name.length === 0) throw new Error("upload: empty file name");
	if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
		throw new Error(`upload: unsafe file name "${name}"`);
	}
	if (name === "." || name === ".." || name.startsWith("..")) {
		throw new Error(`upload: unsafe file name "${name}"`);
	}
	const base = basename(name);
	if (base.length === 0 || base === "." || base === "..") {
		throw new Error(`upload: unsafe file name "${name}"`);
	}
	return base.toLowerCase().endsWith(".zip") ? base : `${base}.zip`;
}

function naturalCompare(a: string, b: string): number {
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function isNotFound(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
