import type { LogFields } from "../logger.ts";
import { confinedOutputPath } from "../path-guard.ts";
import type { Job, JobPatch, Output, OutputFilter } from "../types.ts";

export interface OutputRemovalFiles {
	exists(path: string): boolean;
	removeTree(path: string): Promise<{ kind: "ok" } | { kind: "failed"; description: string }>;
}

export interface OutputRemovalStore {
	listOutputs(filter: OutputFilter): Output[];
	deleteOutput(id: number): boolean;
}

// The job that collected an output lives in the in-memory job store, so removing the output clears the job's reference to it through this port.
export interface OutputRemovalJobStore {
	get(id: string): Job | null;
	updateJob(id: string, patch: JobPatch): void;
}

export interface OutputRemovalDeps {
	store: OutputRemovalStore;
	jobs: OutputRemovalJobStore;
	files: OutputRemovalFiles;
	outputsDir: string;
	logger: { warn(message: string, fields?: LogFields): void };
}

export type OutputRemovalResult =
	| { kind: "removed" }
	| { kind: "not-found" }
	| { kind: "failed"; description: string };

// The row is the only thing that finds a stored file again, so a failed file removal keeps the row: the result reports that failure instead of leaving a file on disk with nothing naming it.
export async function removeStoredOutput(
	deps: OutputRemovalDeps,
	output: Output,
): Promise<OutputRemovalResult> {
	const confined = confinedOutputPath(deps.outputsDir, output);
	if (confined !== null && deps.files.exists(confined)) {
		const removed = await deps.files.removeTree(confined);
		if (removed.kind === "failed") {
			deps.logger.warn("stored output removal failed", {
				outputId: output.id,
				error: removed.description,
			});
			return removed;
		}
	}
	if (!deps.store.deleteOutput(output.id)) return { kind: "not-found" };
	if (output.jobId !== null) {
		const job = deps.jobs.get(output.jobId);
		if (job !== null && job.outputId === output.id) {
			deps.jobs.updateJob(job.id, { outputId: null });
		}
	}
	return { kind: "removed" };
}

export async function removeJobOutputs(deps: OutputRemovalDeps, jobId: string): Promise<void> {
	for (const output of deps.store.listOutputs({ jobId })) {
		await removeStoredOutput(deps, output);
	}
}
