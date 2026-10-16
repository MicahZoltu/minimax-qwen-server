import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Logger } from "../logger.ts";
import { BunCommandRunner, type CommandRunner } from "../remote/ssh.ts";
import type {
	ArtifactKind,
	ArtifactSource,
	ArtifactSourceName,
	ArtifactsSettings,
} from "../types.ts";

const ARTIFACT_KINDS: readonly ArtifactKind[] = ["models", "image", "cases"];

export class ArtifactFetchError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = new.target.name;
	}
}

export interface ArtifactSpec {
	id?: string;
	archive?: string;
	imageRef?: string;
	url?: string;
	repo?: string;
	filename?: string;
}

export function parseArtifactSpec(spec: unknown): ArtifactSpec {
	if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return {};
	const record = spec as Record<string, unknown>;
	const out: ArtifactSpec = {};
	for (const key of ["id", "archive", "imageRef", "url", "repo", "filename"] as const) {
		const value = record[key];
		if (typeof value === "string" && value.length > 0) out[key] = value;
	}
	return out;
}

function safeArtifactName(name: string, field: string): string {
	if (
		name.length === 0 ||
		name.includes("..") ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("\0") ||
		isAbsolute(name)
	) {
		throw new ArtifactFetchError(
			`unsafe artifact ${field} ${JSON.stringify(name)}: must be a plain filename`,
		);
	}
	return name;
}

export interface ArtifactDownloader {
	download(url: string, destPath: string, headers?: Record<string, string>): Promise<void>;
}

export class FetchArtifactDownloader implements ArtifactDownloader {
	async download(
		url: string,
		destPath: string,
		headers: Record<string, string> = {},
	): Promise<void> {
		const response = await fetch(url, { headers });
		if (!response.ok) {
			throw new ArtifactFetchError(`download failed (${response.status}) for ${url}`);
		}
		const data = await response.arrayBuffer();
		mkdirSync(dirname(destPath), { recursive: true });
		await Bun.write(destPath, data);
	}
}

export interface MassedPersistentOptions {
	persistentMount: string;
	volumeName: string;
	runner: CommandRunner;
}

export class MassedPersistentSource implements ArtifactSource {
	readonly name: ArtifactSourceName = "massed-persistent";
	private readonly base: string;
	private readonly runner: CommandRunner;

	constructor(options: MassedPersistentOptions) {
		this.base = join(options.persistentMount, options.volumeName);
		this.runner = options.runner;
	}

	canServe(_kind: ArtifactKind): boolean {
		return true;
	}

	async fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void> {
		const parsed = parseArtifactSpec(spec);
		if (kind === "models") return this.fetchModel(parsed, targetDir);
		if (kind === "image") return this.fetchImage(parsed, targetDir);
		return this.fetchCases(targetDir);
	}

	private async fetchModel(spec: ArtifactSpec, targetDir: string): Promise<void> {
		const artifact = safeArtifactName(spec.archive ?? spec.id ?? "model", "model name");
		const source = join(this.base, "models", artifact);
		await this.run(["rsync", "--whole-file", "--archive", source, targetDir]);
		if (artifact.endsWith(".tar")) {
			await this.run(["tar", "-C", targetDir, "-xf", join(targetDir, artifact)]);
		}
	}

	private async fetchImage(spec: ArtifactSpec, targetDir: string): Promise<void> {
		const artifact = safeArtifactName(spec.archive ?? spec.id ?? "image.tar", "image name");
		const tarball = join(this.base, "images", artifact);
		await this.run(["docker", "load", "-i", tarball]);
	}

	private async fetchCases(targetDir: string): Promise<void> {
		const source = `${join(this.base, "cases")}/`;
		await this.run(["rsync", "--whole-file", "--archive", source, `${targetDir}/`]);
	}

	private async run(argv: string[]): Promise<void> {
		const result = await this.runner.run({ argv });
		if (result.code !== 0) {
			throw new ArtifactFetchError(
				`command failed (exit ${result.code}): ${argv.join(" ")}: ${result.stderr.trim()}`,
			);
		}
	}
}

export interface ControlServerOptions {
	baseUrl: string;
	runner: CommandRunner;
	downloader: ArtifactDownloader;
}

export class ControlServerSource implements ArtifactSource {
	readonly name: ArtifactSourceName = "control-server";
	private readonly baseUrl: string;
	private readonly runner: CommandRunner;
	private readonly downloader: ArtifactDownloader;

	constructor(options: ControlServerOptions) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.runner = options.runner;
		this.downloader = options.downloader;
	}

	canServe(_kind: ArtifactKind): boolean {
		return true;
	}

	async fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void> {
		const parsed = parseArtifactSpec(spec);
		const artifact = safeArtifactName(
			parsed.archive ?? `${parsed.id ?? kind}.tar`,
			"archive",
		);
		const dest = join(targetDir, artifact);
		await this.downloader.download(this.urlFor(kind, parsed, artifact), dest);
		if (kind === "image") {
			await this.run(["docker", "load", "-i", dest]);
			return;
		}
		if (artifact.endsWith(".tar")) {
			await this.run(["tar", "-C", targetDir, "-xf", dest]);
		}
	}

	private urlFor(kind: ArtifactKind, spec: ArtifactSpec, artifact: string): string {
		if (spec.url !== undefined) return spec.url;
		return `${this.baseUrl}/artifacts/${kind}/${artifact}`;
	}

	private async run(argv: string[]): Promise<void> {
		const result = await this.runner.run({ argv });
		if (result.code !== 0) {
			throw new ArtifactFetchError(
				`command failed (exit ${result.code}): ${argv.join(" ")}: ${result.stderr.trim()}`,
			);
		}
	}
}

export interface RegistryOptions {
	runner: CommandRunner;
}

export class RegistrySource implements ArtifactSource {
	readonly name: ArtifactSourceName = "registry";
	private readonly runner: CommandRunner;

	constructor(options: RegistryOptions) {
		this.runner = options.runner;
	}

	canServe(kind: ArtifactKind): boolean {
		return kind === "image";
	}

	async fetch(kind: ArtifactKind, spec: unknown, _targetDir: string): Promise<void> {
		if (kind !== "image") {
			throw new ArtifactFetchError("registry source serves images only");
		}
		const parsed = parseArtifactSpec(spec);
		const imageRef = parsed.imageRef ?? parsed.id;
		if (imageRef === undefined) {
			throw new ArtifactFetchError("registry source requires an imageRef");
		}
		const result = await this.runner.run({ argv: ["docker", "pull", imageRef] });
		if (result.code !== 0) {
			throw new ArtifactFetchError(
				`docker pull failed (exit ${result.code}): ${result.stderr.trim()}`,
			);
		}
	}
}

export interface HfDownloadOptions {
	baseUrl?: string;
	token: string | null;
	downloader: ArtifactDownloader;
}

export class HfDownloadSource implements ArtifactSource {
	readonly name: ArtifactSourceName = "hf-download";
	private readonly baseUrl: string;
	private readonly token: string | null;
	private readonly downloader: ArtifactDownloader;

	constructor(options: HfDownloadOptions) {
		this.baseUrl = (options.baseUrl ?? "https://huggingface.co").replace(/\/+$/, "");
		this.token = options.token;
		this.downloader = options.downloader;
	}

	canServe(kind: ArtifactKind): boolean {
		return kind === "models";
	}

	async fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void> {
		if (kind !== "models") {
			throw new ArtifactFetchError("hf-download source serves models only");
		}
		const parsed = parseArtifactSpec(spec);
		const rawFilename = parsed.filename ?? parsed.archive ?? parsed.id;
		if (rawFilename === undefined) {
			throw new ArtifactFetchError("hf-download source requires a filename");
		}
		const filename = safeArtifactName(rawFilename, "filename");
		const url = parsed.url ?? this.hfUrl(parsed.repo, filename);
		const headers: Record<string, string> = {};
		if (this.token !== null && this.token.length > 0) {
			headers.authorization = `Bearer ${this.token}`;
		}
		await this.downloader.download(url, join(targetDir, filename), headers);
	}

	private hfUrl(repo: string | undefined, filename: string): string {
		if (repo === undefined) {
			throw new ArtifactFetchError("hf-download source requires a repo or url");
		}
		return `${this.baseUrl}/${repo}/resolve/main/${filename}`;
	}
}

export class ArtifactRegistry {
	private readonly byKind: Record<ArtifactKind, ArtifactSource>;

	constructor(byKind: Record<ArtifactKind, ArtifactSource>) {
		this.byKind = byKind;
	}

	sourceFor(kind: ArtifactKind): ArtifactSource {
		return this.byKind[kind];
	}

	canServe(kind: ArtifactKind): boolean {
		return this.byKind[kind].canServe(kind);
	}

	fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void> {
		return this.byKind[kind].fetch(kind, spec, targetDir);
	}
}

export interface ArtifactSourceOptions {
	persistentMount: string;
	volumeName: string;
	controlServerBaseUrl: string;
	hfBaseUrl?: string;
	hfToken?: string | null;
	runner?: CommandRunner;
	downloader?: ArtifactDownloader;
	logger?: Logger;
}

export function createArtifactSources(
	settings: ArtifactsSettings,
	options: ArtifactSourceOptions,
): ArtifactRegistry {
	const runner = options.runner ?? new BunCommandRunner();
	const downloader = options.downloader ?? new FetchArtifactDownloader();
	const sources: Record<ArtifactSourceName, ArtifactSource> = {
		"massed-persistent": new MassedPersistentSource({
			persistentMount: options.persistentMount,
			volumeName: options.volumeName,
			runner,
		}),
		"control-server": new ControlServerSource({
			baseUrl: options.controlServerBaseUrl,
			runner,
			downloader,
		}),
		registry: new RegistrySource({ runner }),
		"hf-download": new HfDownloadSource({
			token: options.hfToken ?? null,
			downloader,
			...(options.hfBaseUrl === undefined ? {} : { baseUrl: options.hfBaseUrl }),
		}),
	};
	const byKind = {} as Record<ArtifactKind, ArtifactSource>;
	for (const kind of ARTIFACT_KINDS) {
		byKind[kind] = sources[settings[kind].source];
	}
	return new ArtifactRegistry(byKind);
}
