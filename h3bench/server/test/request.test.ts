import { describe, expect, test } from "bun:test";
import { buildRequest, buildSglangArgs, runSeed } from "../src/pipeline/request.ts";
import type { Arm, Case, SglangLaunchSpec, Settings } from "../src/types.ts";
import { startMockSglang } from "./mock-sglang.ts";

function testSettings(): Settings {
	return {
		web: { host: "0.0.0.0", port: 8443, sessionHours: 12 },
		gpus: { h3: "0,1", ngpus: 2 },
		sglang: {
			ports: { fl2va: 30010, ref2va: 30011 },
			image: "h3bench/sglang:h3",
			healthTimeoutSec: 1200,
			requestTimeoutSec: 3600,
			mediaMount: "/data/media",
		},
		benchmark: {
			runsPerCase: 3,
			seed: 1101,
			defaultShortEdge: 768,
			defaultDurationSec: 5.0,
			defaultAspect: "auto",
			vramSampleMs: 500,
		},
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	};
}

const bf16: Arm = {
	id: "bf16",
	label: "H3 BF16 (native)",
	quantization: "none",
	textEncoderFp8: false,
	numInferenceSteps: 50,
	lora: null,
	partitions: {
		fl2va: { flowShift: 12.0, audioFlowShift: 3.0 },
		ref2va: { flowShift: 12.0, audioFlowShift: 3.0 },
	},
};

const fp8: Arm = {
	id: "fp8",
	label: "H3 FP8 (near-lossless)",
	quantization: "fp8",
	textEncoderFp8: true,
	numInferenceSteps: 50,
	lora: null,
	partitions: {
		fl2va: { flowShift: 12.0, audioFlowShift: 3.0 },
		ref2va: { flowShift: 12.0, audioFlowShift: 3.0 },
	},
};

const fp8_8step: Arm = {
	id: "fp8_8step",
	label: "H3 FP8 @ 8 steps",
	quantization: "fp8",
	textEncoderFp8: true,
	numInferenceSteps: 9,
	lora: null,
	partitions: {
		fl2va: { flowShift: 12.0, audioFlowShift: 3.0 },
		ref2va: { flowShift: 12.0, audioFlowShift: 3.0 },
	},
};

const lightx2v: Arm = {
	id: "lightx2v_8step",
	label: "LightX2V Turbo 8-step",
	quantization: "none",
	textEncoderFp8: false,
	numInferenceSteps: 9,
	lora: {
		fl2va: {
			path: "lightx2v/Minimax-h3-Turbo",
			weightName: "minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors",
			scale: 1.0,
			alpha: 8,
		},
		ref2va: {
			path: "lightx2v/Minimax-h3-Turbo",
			weightName: "minimax_h3_ref2v_turbo_8step_v1.0_768p_bf16.safetensors",
			scale: 1.0,
			alpha: 8,
		},
	},
	partitions: {
		fl2va: { flowShift: 6.0, audioFlowShift: 3.0 },
		ref2va: { flowShift: 12.0, audioFlowShift: 3.0 },
	},
};

function makeCase(overrides: Partial<Case> = {}): Case {
	return {
		id: "jellyfish_02",
		label: "JellyFish_02",
		zip: "JellyFish_02.zip",
		partition: "ref2va",
		task: "ref2va",
		promptFile: "Jellyfish_Minimax_H3_Prompt.txt",
		promptText: "The jellyfish descends.",
		durationSeconds: 10.7,
		aspectRatio: "1:1",
		shortEdge: 768,
		numInferenceSteps: null,
		media: [{ name: "Picture 1.png", type: "image", relPath: "jellyfish_02/Picture 1.png" }],
		conditions: [
			{ type: "image", uri: "file:///data/media/jellyfish_02/Picture 1.png", role: "reference", tag: "<Picture 1>" },
		],
		notes: "",
		...overrides,
	};
}

function spec(
	armId: string,
	partition: "fl2va" | "ref2va",
	port: number,
	lora: SglangLaunchSpec["lora"],
	quantization: "none" | "fp8" = "none",
	textEncoderFp8 = false,
): SglangLaunchSpec {
	return { armId, partition, port, modelVariant: partition, quantization, textEncoderFp8, lora };
}

describe("buildRequest", () => {
	test("builds the full bf16 request with rounded seconds", () => {
		const request = buildRequest(makeCase(), bf16, 1101);

		expect(request).toEqual({
			model: "MiniMaxAI/MiniMax-H3",
			prompt: "The jellyfish descends.",
			seconds: 11,
			task: "ref2va",
			conditions: [
				{ type: "image", uri: "file:///data/media/jellyfish_02/Picture 1.png", role: "reference", tag: "<Picture 1>" },
			],
			target: { short_edge: 768, aspect_ratio: "1:1", duration_seconds: 10.7 },
			num_inference_steps: 50,
			flow_shift: 12.0,
			audio_flow_shift: 3.0,
			seed: 1101,
			num_outputs_per_prompt: 1,
			quality: "lossless",
		});
	});

	test("uses the case step override when present", () => {
		const request = buildRequest(makeCase({ numInferenceSteps: 8 }), bf16, 42);
		expect(request.num_inference_steps).toBe(8);
		expect(request.seed).toBe(42);
	});

	test("uses partition-specific flow shifts for lightx2v", () => {
		const fl2va = buildRequest(makeCase({ partition: "fl2va" }), lightx2v, 7);
		const ref2va = buildRequest(makeCase({ partition: "ref2va" }), lightx2v, 7);

		expect(fl2va.flow_shift).toBe(6.0);
		expect(fl2va.audio_flow_shift).toBe(3.0);
		expect(fl2va.num_inference_steps).toBe(9);
		expect(ref2va.flow_shift).toBe(12.0);
	});

	test("uses the arm steps for the fp8 8-step scenario", () => {
		const request = buildRequest(makeCase(), fp8_8step, 1101);
		expect(request.num_inference_steps).toBe(9);
		expect(request.flow_shift).toBe(12.0);
		expect(request.audio_flow_shift).toBe(3.0);
	});

	test("runSeed adds the run index to the benchmark base seed", () => {
		expect(runSeed(testSettings(), 0)).toBe(1101);
		expect(runSeed(testSettings(), 2)).toBe(1103);
	});

	test("rejects a case whose conditions violate the server rules", () => {
		const bad = makeCase({
			partition: "fl2va",
			conditions: [{ type: "image", uri: "file:///x.png", role: "keyframe", frameIndex: 5 }],
		});
		expect(() => buildRequest(bad, bf16, 1101)).toThrow(/signature/);
	});
});

describe("buildSglangArgs", () => {
	test("builds base bf16 args", () => {
		const args = buildSglangArgs(spec("bf16", "fl2va", 30010, null), bf16, testSettings());

		expect(args).toEqual([
			"sglang",
			"serve",
			"--model-path",
			"/models/MiniMax-H3",
			"--model-variant",
			"fl2va",
			"--num-gpus",
			"2",
			"--ulysses-degree",
			"2",
			"--performance-mode",
			"speed",
			"--encoder-parallel",
			"auto",
			"--host",
			"0.0.0.0",
			"--port",
			"30010",
		]);
	});

	test("adds fp8 quantization and FP8 text encoder flags", () => {
		const args = buildSglangArgs(spec("fp8", "ref2va", 30011, null, "fp8", true), fp8, testSettings());

		expect(args).toContain("--quantization");
		expect(args[args.indexOf("--quantization") + 1]).toBe("fp8");
		expect(args).toContain("--component-paths.text_encoder");
		expect(args[args.indexOf("--component-paths.text_encoder") + 1]).toBe("/models/Qwen3-VL-32B-FP8");
		expect(args[args.indexOf("--port") + 1]).toBe("30011");
	});

	test("omits ulysses-degree for a single GPU", () => {
		const single = { ...testSettings(), gpus: { h3: "0", ngpus: 1 } };
		const args = buildSglangArgs(spec("bf16", "fl2va", 30010, null), bf16, single);

		expect(args[args.indexOf("--num-gpus") + 1]).toBe("1");
		expect(args).not.toContain("--ulysses-degree");
	});

	test("builds fp8 8-step args with quantization and no LoRA", () => {
		const args = buildSglangArgs(spec("fp8_8step", "fl2va", 30010, null, "fp8", true), fp8_8step, testSettings());

		expect(args[args.indexOf("--quantization") + 1]).toBe("fp8");
		expect(args[args.indexOf("--component-paths.text_encoder") + 1]).toBe("/models/Qwen3-VL-32B-FP8");
		expect(args).not.toContain("--lora-path");
		expect(args[args.indexOf("--port") + 1]).toBe("30010");
	});

	test("adds LoRA flags per partition", () => {
		const args = buildSglangArgs(spec("lightx2v_8step", "fl2va", 30010, lightx2v.lora!.fl2va), lightx2v, testSettings());

		expect(args[args.indexOf("--lora-path") + 1]).toBe("/models/lightx2v/Minimax-h3-Turbo");
		expect(args[args.indexOf("--lora-weight-name") + 1]).toBe(
			"minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors",
		);
		expect(args[args.indexOf("--lora-scale") + 1]).toBe("1");
		expect(args[args.indexOf("--lora-alpha") + 1]).toBe("8");
		expect(args[args.indexOf("--lora-merge-mode") + 1]).toBe("auto");
	});

	test("mounts the LoRA path under /models for the fallback arm", () => {
		const args = buildSglangArgs(spec("lightx2v_8step", "ref2va", 30011, null), lightx2v, testSettings());
		expect(args[args.indexOf("--lora-path") + 1]).toBe("/models/lightx2v/Minimax-h3-Turbo");
	});

	test("prefers the spec quantization and text encoder over the arm", () => {
		const specFp8 = spec("bf16", "fl2va", 30010, null);
		specFp8.quantization = "fp8";
		specFp8.textEncoderFp8 = true;
		const args = buildSglangArgs(specFp8, bf16, testSettings());
		expect(args[args.indexOf("--quantization") + 1]).toBe("fp8");
		expect(args[args.indexOf("--component-paths.text_encoder") + 1]).toBe("/models/Qwen3-VL-32B-FP8");
	});

	test("falls back to the arm quantization when the spec omits it", () => {
		const bare = { ...spec("bf16", "fl2va", 30010, null) } as unknown as SglangLaunchSpec;
		delete (bare as { quantization?: unknown }).quantization;
		delete (bare as { textEncoderFp8?: unknown }).textEncoderFp8;
		const args = buildSglangArgs(bare, fp8, testSettings());
		expect(args[args.indexOf("--quantization") + 1]).toBe("fp8");
		expect(args[args.indexOf("--component-paths.text_encoder") + 1]).toBe("/models/Qwen3-VL-32B-FP8");
	});

	test("falls back to the arm LoRA when the spec omits it", () => {
		const args = buildSglangArgs(spec("lightx2v_8step", "ref2va", 30011, null), lightx2v, testSettings());
		expect(args[args.indexOf("--lora-weight-name") + 1]).toBe(
			"minimax_h3_ref2v_turbo_8step_v1.0_768p_bf16.safetensors",
		);
	});
});

describe("startMockSglang", () => {
	test("serves health, records requests, and completes after latency", async () => {
		const mock = startMockSglang({ latencyMs: 5 });
		try {
			const health = await fetch(`${mock.url}/health`);
			expect(health.status).toBe(200);
			expect(await health.json()).toEqual({ status: "ok" });

			const body = buildRequest(makeCase(), bf16, 1101);
			const submitted = await fetch(`${mock.url}/v1/videos`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			const { id } = (await submitted.json()) as { id: string };
			expect(mock.requests).toHaveLength(1);
			expect(mock.requests[0]!.prompt).toBe(body.prompt);

			await new Promise((resolve) => setTimeout(resolve, 10));
			const polled = await fetch(`${mock.url}/v1/videos/${id}`);
			expect(await polled.json()).toEqual({ status: "completed" });

			const content = await fetch(`${mock.url}/v1/videos/${id}/content`);
			expect(content.headers.get("content-type")).toBe("video/mp4");
			expect((await content.arrayBuffer()).byteLength).toBeGreaterThan(0);
		} finally {
			mock.stop();
		}
	});

	test("fails submissions when fail is set", async () => {
		const mock = startMockSglang({ fail: true });
		try {
			const response = await fetch(`${mock.url}/v1/videos`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(response.status).toBe(500);
			expect(mock.requests).toHaveLength(0);
		} finally {
			mock.stop();
		}
	});
});
