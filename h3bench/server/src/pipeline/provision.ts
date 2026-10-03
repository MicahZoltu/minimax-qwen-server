import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../config.ts";
import type { Arm } from "../types.ts";

const FETCH_MODELS_SCRIPT = "scripts/02-fetch-models.sh";

const LORA_PARTITIONS = ["fl2va", "ref2va"] as const;

export async function assertPrerequisites(paths: Paths, arms: Arm[]): Promise<void> {
	const required: { label: string; path: string }[] = [
		{ label: "MiniMax-H3 model index", path: join(paths.models, "MiniMax-H3", "model_index.json") },
		{ label: "MiniMax-H3 FL2VA weights", path: join(paths.models, "MiniMax-H3", "FL2VA") },
		{ label: "MiniMax-H3 Ref2VA weights", path: join(paths.models, "MiniMax-H3", "Ref2VA") },
		{ label: "case manifest", path: paths.manifestPath },
	];
	if (arms.some((arm) => arm.textEncoderFp8)) {
		required.push({ label: "FP8 text encoder", path: join(paths.models, "Qwen3-VL-32B-FP8") });
	}
	for (const arm of arms) {
		if (arm.lora === null) continue;
		for (const partition of LORA_PARTITIONS) {
			required.push({ label: `${arm.id}/${partition} LoRA`, path: join(paths.models, arm.lora[partition].path) });
		}
	}
	for (const item of required) {
		if (!existsSync(item.path)) {
			throw new Error(`${item.label} is missing at ${item.path}; run ${FETCH_MODELS_SCRIPT}`);
		}
	}
}

export async function imagePresent(image: string): Promise<boolean> {
	try {
		const proc = Bun.spawn(["docker", "image", "inspect", image], { stdout: "ignore", stderr: "ignore" });
		const code = await proc.exited;
		return code === 0;
	} catch {
		return false;
	}
}
