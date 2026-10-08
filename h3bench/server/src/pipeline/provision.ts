import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../config.ts";
import type { Arm } from "../types.ts";

const FETCH_MODELS_SCRIPT = "scripts/02-fetch-models.sh";

const LORA_PARTITIONS = ["fl2va", "ref2va"] as const;

interface Requirement {
	label: string;
	path: string;
	hint: string;
}

const MODELS_HINT = `run ${FETCH_MODELS_SCRIPT}`;
const CASES_HINT = "upload case .zip files in the Test cases panel";

export async function assertPrerequisites(paths: Paths, arms: Arm[]): Promise<void> {
	const required: Requirement[] = [
		{ label: "MiniMax-H3 model index", path: join(paths.models, "MiniMax-H3", "model_index.json"), hint: MODELS_HINT },
		{ label: "MiniMax-H3 FL2VA weights", path: join(paths.models, "MiniMax-H3", "FL2VA"), hint: MODELS_HINT },
		{ label: "MiniMax-H3 Ref2VA weights", path: join(paths.models, "MiniMax-H3", "Ref2VA"), hint: MODELS_HINT },
		{ label: "case manifest", path: paths.manifestPath, hint: CASES_HINT },
	];
	if (arms.some((arm) => arm.textEncoderFp8)) {
		required.push({ label: "FP8 text encoder", path: join(paths.models, "Qwen3-VL-32B-FP8"), hint: MODELS_HINT });
	}
	for (const arm of arms) {
		if (arm.lora === null) continue;
		for (const partition of LORA_PARTITIONS) {
			required.push({
				label: `${arm.id}/${partition} LoRA`,
				path: join(paths.models, arm.lora[partition].path),
				hint: MODELS_HINT,
			});
		}
	}
	for (const item of required) {
		if (!existsSync(item.path)) {
			throw new Error(`${item.label} is missing at ${item.path}; ${item.hint}`);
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
