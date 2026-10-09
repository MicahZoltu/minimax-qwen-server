export type Partition = "fl2va" | "ref2va";

export type Task = "t2va" | "fl2va" | "ref2va";

export type ConditionType = "image" | "video" | "video_audio" | "audio";

export type ConditionRole = "keyframe" | "reference";

export interface Settings {
	web: {
		host: string;
		port: number;
		sessionHours: number;
	};
	gpus: {
		h3: string;
		ngpus: number;
	};
	sglang: {
		ports: Record<Partition, number>;
		image: string;
		healthTimeoutSec: number;
		requestTimeoutSec: number;
		mediaMount: string;
	};
	benchmark: {
		runsPerCase: number;
		seed: number;
		defaultShortEdge: number;
		defaultDurationSec: number;
		defaultAspect: string;
		vramSampleMs: number;
	};
	security: {
		maxLoginAttempts: number;
		lockoutMinutes: number;
		trustProxy?: boolean;
	};
}

export interface LoraSpec {
	path: string;
	weightName: string;
	scale: number;
	alpha: number;
}

export interface PartitionParams {
	flowShift: number;
	audioFlowShift: number;
}

export interface Arm {
	id: string;
	label: string;
	quantization: "none" | "fp8";
	textEncoderFp8: boolean;
	numInferenceSteps: number;
	lora: Record<Partition, LoraSpec> | null;
	partitions: Record<Partition, PartitionParams>;
}

export interface ArmsConfig {
	arms: Arm[];
}

export interface MediaFile {
	name: string;
	type: ConditionType;
	relPath: string;
}

export interface Condition {
	type: ConditionType;
	uri: string;
	role: ConditionRole;
	frameIndex?: number;
	startTimeSeconds?: number;
	tag?: string;
}

export interface OverrideCondition {
	type: ConditionType;
	file: string;
	role: ConditionRole;
	frameIndex?: number;
	startTimeSeconds?: number;
}

export interface CaseOverride {
	partition?: Partition;
	task?: Task;
	durationSeconds?: number;
	aspectRatio?: string;
	shortEdge?: number;
	numInferenceSteps?: number;
	conditions?: OverrideCondition[];
	notes?: string;
}

export interface CasesOverrides {
	cases: Record<string, CaseOverride>;
}

export interface Case {
	id: string;
	label: string;
	zip: string;
	partition: Partition;
	task: Task;
	promptFile: string;
	promptText: string;
	durationSeconds: number;
	aspectRatio: string;
	shortEdge: number;
	numInferenceSteps: number | null;
	media: MediaFile[];
	conditions: Condition[];
	notes: string;
}

export interface CaseManifest {
	generatedAt: string;
	cases: Case[];
}

export type JobKind = "setup-host" | "setup-models" | "setup-image" | "benchmark";

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface JobProgress {
	current: number;
	total: number | null;
	step: string | null;
}

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface Job {
	id: string;
	kind: JobKind;
	status: JobStatus;
	params: Record<string, unknown>;
	error: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	createdAt: string;
}

export interface Run {
	id: number;
	armId: string;
	caseId: string;
	partition: Partition;
	runIndex: number;
	seed: number;
	status: RunStatus;
	durationMs: number | null;
	vramPeakMb: number | null;
	loadMs: number | null;
	outputPath: string | null;
	error: string | null;
	startedAt: string | null;
	finishedAt: string | null;
}

export interface SglangLaunchSpec {
	armId: string;
	partition: Partition;
	port: number;
	modelVariant: Partition;
	quantization: "none" | "fp8";
	textEncoderFp8: boolean;
	lora: LoraSpec | null;
	arm?: Arm;
}

export interface BenchmarkRequest {
	model: string;
	prompt: string;
	seconds: number;
	task: Task;
	conditions: Condition[];
	target: {
		short_edge: number;
		aspect_ratio: string;
		duration_seconds: number;
	};
	num_inference_steps: number;
	flow_shift: number;
	audio_flow_shift: number;
	seed: number;
	num_outputs_per_prompt: number;
	quality: string;
}

export interface BenchmarkSelection {
	arms?: string[];
	cases?: string[];
	runs?: number;
	force?: boolean;
}

export interface RunSummary {
	armId: string;
	caseId: string;
	partition: Partition;
	runs: number;
	completed: number;
	failed: number;
	medianMs: number | null;
	minMs: number | null;
	maxMs: number | null;
	vramPeakMb: number | null;
}

export interface GpuStatus {
	index: number;
	name: string;
	usedMb: number;
	totalMb: number;
	utilization: number;
	memoryUtilization: number;
	temperatureC: number | null;
	powerDrawW: number | null;
	powerLimitW: number | null;
}

export interface HostStatus {
	docker: boolean;
	nvidia: boolean;
	bun: string;
	cpuPercent: number | null;
	cpuCores: number;
	load1: number;
	memUsedMb: number;
	memTotalMb: number;
}

export interface StatusSnapshot {
	web: { authenticated: boolean };
	host: HostStatus;
	gpus: GpuStatus[];
	models: Record<string, boolean>;
	image: { present: boolean };
	hfTokenSet: boolean;
	activeJob: { id: string; kind: JobKind; status: JobStatus; startedAt: string | null; progress: JobProgress | null } | null;
}

export type SseEvent =
	| { type: "log"; jobId: string; stream: "stdout" | "stderr"; line: string }
	| {
			type: "job";
			jobId: string;
			kind: JobKind;
			status: JobStatus;
			startedAt: string | null;
			finishedAt: string | null;
			error: string | null;
			progress: JobProgress | null;
		}
	| { type: "run"; runId: number; armId: string; caseId: string; partition: Partition; runIndex: number; status: RunStatus; durationMs: number | null }
	| {
			type: "status";
			gpus: GpuStatus[];
			host: HostStatus;
			models: Record<string, boolean>;
			hfTokenSet: boolean;
			activeJob: StatusSnapshot["activeJob"];
		};
