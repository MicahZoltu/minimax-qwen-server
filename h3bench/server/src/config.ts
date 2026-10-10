import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	Arm,
	CasesOverrides,
	CaseOverride,
	ConditionRole,
	ConditionType,
	LoraSpec,
	Partition,
	PartitionParams,
	Settings,
	Task,
} from "./types.ts";

export interface Paths {
	root: string;
	config: string;
	data: string;
	logs: string;
	secrets: string;
	models: string;
	outputs: string;
	cases: string;
	media: string;
	dbPath: string;
	manifestPath: string;
}

export type SecuritySettings = Settings["security"] & { trustProxy: boolean };

export type LoadedSettings = Omit<Settings, "security"> & { security: SecuritySettings };

export function trustProxy(settings: Settings): boolean {
	const security = settings.security as Settings["security"] & { trustProxy?: boolean };
	return security.trustProxy === true;
}

export function resolveRoot(): string {
	const fromEnv = process.env.H3BENCH_ROOT;
	if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv;
	return join(import.meta.dir, "..", "..");
}

export function resolvePaths(root: string): Paths {
	const data = join(root, "data");
	return {
		root,
		config: join(root, "config"),
		data,
		logs: join(root, "logs"),
		secrets: join(root, "secrets"),
		models: join(root, "models"),
		outputs: join(root, "outputs"),
		cases: join(root, "quality-tests"),
		media: join(data, "media"),
		dbPath: join(data, "h3bench.sqlite"),
		manifestPath: join(data, "manifest.json"),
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
	if (typeof value !== "string" || value.length === 0) throw new Error(`${where} must be a non-empty string`);
	return value;
}

function requireNumber(value: unknown, where: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${where} must be a finite number`);
	return value;
}

function requireInt(value: unknown, where: string): number {
	const n = requireNumber(value, where);
	if (!Number.isInteger(n)) throw new Error(`${where} must be an integer`);
	return n;
}

function requirePositiveInt(value: unknown, where: string): number {
	const n = requireInt(value, where);
	if (n <= 0) throw new Error(`${where} must be a positive integer`);
	return n;
}

function requireBoolean(value: unknown, where: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${where} must be a boolean`);
	return value;
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`${where} must be one of: ${allowed.join(", ")}`);
	}
	return value as T;
}

function requirePort(value: unknown, where: string): number {
	const port = requireNumber(value, where);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${where} must be an integer between 1 and 65535`);
	return port;
}

function readJson(path: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw new Error(`cannot read config file: ${path}`);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch (err) {
		throw new Error(`invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function parseIdList(csv: string): number[] {
	const ids: number[] = [];
	for (const part of csv.split(",")) {
		const trimmed = part.trim();
		if (trimmed.length === 0) continue;
		const value = Number(trimmed);
		if (Number.isInteger(value) && value >= 0) ids.push(value);
	}
	return ids;
}

export function parseGpuIndices(stdout: string): number[] {
	return parseIdList(stdout.replace(/\n/g, ","));
}

export function detectGpuIds(): number[] {
	try {
		const proc = Bun.spawnSync(["nvidia-smi", "--query-gpu=index", "--format=csv,noheader,nounits"], {
			stdout: "pipe",
			stderr: "ignore",
		});
		if (proc.exitCode !== 0) return [];
		return parseGpuIndices(proc.stdout.toString());
	} catch {
		return [];
	}
}

export interface LoadSettingsOptions {
	detectedGpuIds?: number[];
}

function resolveGpus(raw: unknown, detected: number[] | undefined): { h3: string; ngpus: number } {
	if (raw !== undefined && raw !== null) {
		const rec = requireRecord(raw, "settings.gpus");
		return {
			h3: requireString(rec.h3, "settings.gpus.h3"),
			ngpus: requirePositiveInt(rec.ngpus, "settings.gpus.ngpus"),
		};
	}
	const fromEnv = process.env.H3BENCH_GPUS;
	if (fromEnv !== undefined && fromEnv.trim().length > 0) {
		const ids = parseIdList(fromEnv);
		if (ids.length > 0) return { h3: ids.join(","), ngpus: ids.length };
	}
	const ids = detected ?? detectGpuIds();
	if (ids.length === 0) return { h3: "0", ngpus: 1 };
	return { h3: ids.join(","), ngpus: ids.length };
}

export function loadSettings(root: string, options: LoadSettingsOptions = {}): LoadedSettings {
	const path = join(root, "config", "settings.json");
	const raw = requireRecord(readJson(path), "settings.json");
	const web = requireRecord(raw.web, "settings.web");
	const sglang = requireRecord(raw.sglang, "settings.sglang");
	const ports = requireRecord(sglang.ports, "settings.sglang.ports");
	const benchmark = requireRecord(raw.benchmark, "settings.benchmark");
	const security = requireRecord(raw.security, "settings.security");

	const port = requirePort(web.port, "settings.web.port");

	return {
		web: {
			host: requireString(web.host, "settings.web.host"),
			port,
			sessionHours: requirePositiveInt(web.sessionHours, "settings.web.sessionHours"),
		},
		gpus: resolveGpus(raw.gpus, options.detectedGpuIds),
		sglang: {
			ports: {
				fl2va: requirePort(ports.fl2va, "settings.sglang.ports.fl2va"),
				ref2va: requirePort(ports.ref2va, "settings.sglang.ports.ref2va"),
			},
			image: requireString(sglang.image, "settings.sglang.image"),
			healthTimeoutSec: requirePositiveInt(sglang.healthTimeoutSec, "settings.sglang.healthTimeoutSec"),
			requestTimeoutSec: requirePositiveInt(sglang.requestTimeoutSec, "settings.sglang.requestTimeoutSec"),
			mediaMount: requireString(sglang.mediaMount, "settings.sglang.mediaMount"),
		},
		benchmark: {
			runsPerCase: requirePositiveInt(benchmark.runsPerCase, "settings.benchmark.runsPerCase"),
			seed: requireNumber(benchmark.seed, "settings.benchmark.seed"),
			defaultShortEdge: requireNumber(benchmark.defaultShortEdge, "settings.benchmark.defaultShortEdge"),
			defaultDurationSec: requireNumber(benchmark.defaultDurationSec, "settings.benchmark.defaultDurationSec"),
			defaultAspect: requireString(benchmark.defaultAspect, "settings.benchmark.defaultAspect"),
			vramSampleMs: requirePositiveInt(benchmark.vramSampleMs, "settings.benchmark.vramSampleMs"),
		},
		security: {
			maxLoginAttempts: requirePositiveInt(security.maxLoginAttempts, "settings.security.maxLoginAttempts"),
			lockoutMinutes: requirePositiveInt(security.lockoutMinutes, "settings.security.lockoutMinutes"),
			trustProxy: security.trustProxy === undefined ? false : requireBoolean(security.trustProxy, "settings.security.trustProxy"),
		},
	};
}

function parseLora(value: unknown, where: string): LoraSpec | null {
	if (value === null || value === undefined) return null;
	const rec = requireRecord(value, where);
	return {
		path: requireString(rec.path, `${where}.path`),
		weightName: requireString(rec.weightName, `${where}.weightName`),
		scale: requireNumber(rec.scale, `${where}.scale`),
		alpha: requireNumber(rec.alpha, `${where}.alpha`),
	};
}

function parsePartitionParams(value: unknown, where: string): PartitionParams {
	const rec = requireRecord(value, where);
	return {
		flowShift: requireNumber(rec.flowShift, `${where}.flowShift`),
		audioFlowShift: requireNumber(rec.audioFlowShift, `${where}.audioFlowShift`),
	};
}

function parseArm(value: unknown, index: number): Arm {
	const where = `arms[${index}]`;
	const rec = requireRecord(value, where);
	const loraRaw = rec.lora;
	let lora: Record<Partition, LoraSpec> | null = null;
	if (loraRaw !== null && loraRaw !== undefined) {
		const loraRec = requireRecord(loraRaw, `${where}.lora`);
		const fl2va = parseLora(loraRec.fl2va, `${where}.lora.fl2va`);
		const ref2va = parseLora(loraRec.ref2va, `${where}.lora.ref2va`);
		if (fl2va === null || ref2va === null) throw new Error(`${where}.lora must define both fl2va and ref2va`);
		lora = { fl2va, ref2va };
	}
	const partitions = requireRecord(rec.partitions, `${where}.partitions`);
	return {
		id: requireString(rec.id, `${where}.id`),
		label: requireString(rec.label, `${where}.label`),
		quantization: requireEnum(rec.quantization, ["none", "fp8"] as const, `${where}.quantization`),
		textEncoderFp8: requireBoolean(rec.textEncoderFp8, `${where}.textEncoderFp8`),
		numInferenceSteps: requireNumber(rec.numInferenceSteps, `${where}.numInferenceSteps`),
		lora,
		partitions: {
			fl2va: parsePartitionParams(partitions.fl2va, `${where}.partitions.fl2va`),
			ref2va: parsePartitionParams(partitions.ref2va, `${where}.partitions.ref2va`),
		},
	};
}

export function loadArms(root: string): Arm[] {
	const path = join(root, "config", "arms.json");
	const raw = requireRecord(readJson(path), "arms.json");
	if (!Array.isArray(raw.arms)) throw new Error("arms.json.arms must be an array");
	const arms = raw.arms.map((arm, index) => parseArm(arm, index));
	const ids = new Set<string>();
	for (const arm of arms) {
		if (ids.has(arm.id)) throw new Error(`duplicate arm id: ${arm.id}`);
		ids.add(arm.id);
	}
	return arms;
}

function parseConditions(value: unknown, where: string): CaseOverride["conditions"] {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`${where}.conditions must be an array`);
	return value.map((entry, index) => {
		const condWhere = `${where}.conditions[${index}]`;
		const rec = requireRecord(entry, condWhere);
		const parsed: NonNullable<CaseOverride["conditions"]>[number] = {
			type: requireEnum(rec.type, ["image", "video", "video_audio", "audio"] as const, `${condWhere}.type`) as ConditionType,
			file: requireString(rec.file, `${condWhere}.file`),
			role: requireEnum(rec.role, ["keyframe", "reference"] as const, `${condWhere}.role`) as ConditionRole,
		};
		if (rec.frameIndex !== undefined) parsed.frameIndex = requireNumber(rec.frameIndex, `${condWhere}.frameIndex`);
		if (rec.startTimeSeconds !== undefined) parsed.startTimeSeconds = requireNumber(rec.startTimeSeconds, `${condWhere}.startTimeSeconds`);
		return parsed;
	});
}

function parseOverride(value: unknown, where: string): CaseOverride {
	const rec = requireRecord(value, where);
	const override: CaseOverride = {};
	if (rec.partition !== undefined) override.partition = requireEnum(rec.partition, ["fl2va", "ref2va"] as const, `${where}.partition`) as Partition;
	if (rec.task !== undefined) override.task = requireEnum(rec.task, ["t2va", "fl2va", "ref2va"] as const, `${where}.task`) as Task;
	if (rec.durationSeconds !== undefined) override.durationSeconds = requireNumber(rec.durationSeconds, `${where}.durationSeconds`);
	if (rec.aspectRatio !== undefined) override.aspectRatio = requireString(rec.aspectRatio, `${where}.aspectRatio`);
	if (rec.shortEdge !== undefined) override.shortEdge = requireNumber(rec.shortEdge, `${where}.shortEdge`);
	if (rec.numInferenceSteps !== undefined) override.numInferenceSteps = requireNumber(rec.numInferenceSteps, `${where}.numInferenceSteps`);
	if (rec.conditions !== undefined) override.conditions = parseConditions(rec.conditions, where);
	if (rec.notes !== undefined) override.notes = requireString(rec.notes, `${where}.notes`);
	return override;
}

export function loadOverrides(root: string): CasesOverrides {
	const path = join(root, "config", "cases.overrides.json");
	const raw = requireRecord(readJson(path), "cases.overrides.json");
	const casesRaw = requireRecord(raw.cases, "cases.overrides.json.cases");
	const cases: Record<string, CaseOverride> = {};
	for (const [id, value] of Object.entries(casesRaw)) {
		cases[id] = parseOverride(value, `cases.${id}`);
	}
	return { cases };
}
