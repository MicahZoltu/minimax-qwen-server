import type { Arm, BenchmarkRequest, Case, SglangLaunchSpec, Settings } from "../types.ts";
import { validateConditions } from "./cases.ts";

export function buildRequest(c: Case, arm: Arm, settings: Settings, seed: number, runIndex: number): BenchmarkRequest {
	validateConditions(c);
	const partition = arm.partitions[c.partition];
	const baseSeed = settings.benchmark.seed;
	const requestSeed = seed === baseSeed ? baseSeed + runIndex : seed;
	return {
		model: "MiniMaxAI/MiniMax-H3",
		prompt: c.promptText,
		seconds: Math.round(c.durationSeconds),
		task: c.task,
		conditions: c.conditions,
		target: {
			short_edge: c.shortEdge,
			aspect_ratio: c.aspectRatio,
			duration_seconds: c.durationSeconds,
		},
		num_inference_steps: c.numInferenceSteps ?? arm.numInferenceSteps,
		flow_shift: partition.flowShift,
		audio_flow_shift: partition.audioFlowShift,
		seed: requestSeed,
		num_outputs_per_prompt: 1,
		quality: "lossless",
	};
}

export function buildSglangArgs(spec: SglangLaunchSpec, arm: Arm, settings: Settings): string[] {
	const quantization = spec.quantization ?? arm.quantization;
	const textEncoderFp8 = spec.textEncoderFp8 ?? arm.textEncoderFp8;
	const args: string[] = [
		"sglang",
		"serve",
		"--model-path",
		"/models/MiniMax-H3",
		"--model-variant",
		spec.modelVariant,
		"--num-gpus",
		String(settings.gpus.ngpus),
		"--ulysses-degree",
		String(settings.gpus.ngpus),
		"--performance-mode",
		"speed",
		"--encoder-parallel",
		"auto",
	];
	if (quantization === "fp8") {
		args.push("--quantization", "fp8");
	}
	if (textEncoderFp8) {
		args.push("--component-paths.text_encoder", "/models/Qwen3-VL-32B-FP8");
	}
	const lora = spec.lora ?? (arm.lora ? arm.lora[spec.partition] : null);
	if (lora) {
		args.push(
			"--lora-path",
			`/models/${lora.path}`,
			"--lora-weight-name",
			lora.weightName,
			"--lora-scale",
			String(lora.scale),
			"--lora-alpha",
			String(lora.alpha),
			"--lora-merge-mode",
			"auto",
		);
	}
	args.push("--host", "0.0.0.0", "--port", String(spec.port));
	return args;
}
