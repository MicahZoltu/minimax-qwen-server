import { MAX_MEDIA_BYTES, MAX_RETAINED_OUTPUT_BYTES } from "../constants.ts";
import { confinedOutputPath } from "../path-guard.ts";
import type { Output } from "../types.ts";

// The cap counts bytes on disk, so the module asks the filesystem for a size rather than reading media it never inspects.
export interface RetainedOutputFiles {
	fileSize(path: string): number | null;
}

export type RetainedOutputBudget = { kind: "ok" } | { kind: "over-cap"; description: string };

// A stored path names a file in the outputs directory only while it lies inside it, so the accounting uses the same confinement check as every other reader of that path.
function retainedBytes(files: RetainedOutputFiles, outputsDir: string, outputs: readonly Output[]): number {
	let total = 0;
	for (const output of outputs) {
		const path = confinedOutputPath(outputsDir, output);
		if (path === null) continue;
		total += files.fileSize(path) ?? 0;
	}
	return total;
}

// Outputs are retained on the control-data volume until the client deletes them, so one user's stored media plus the media a new job may still add must fit under the cap; both submission paths consult this before a job is enqueued, so a link cannot fill the volume with outputs no client ever deletes.
export function checkRetainedOutputs(
	files: RetainedOutputFiles,
	outputsDir: string,
	ownerUserId: number,
	outputs: readonly Output[],
): RetainedOutputBudget {
	const owned = outputs.filter((output) => output.ownerUserId === ownerUserId);
	if (retainedBytes(files, outputsDir, owned) + MAX_MEDIA_BYTES > MAX_RETAINED_OUTPUT_BYTES) {
		return {
			kind: "over-cap",
			description: `retained outputs would exceed the ${MAX_RETAINED_OUTPUT_BYTES / (1024 * 1024)} MiB one user may keep`,
		};
	}
	return { kind: "ok" };
}
