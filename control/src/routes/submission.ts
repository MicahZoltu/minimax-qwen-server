import type { AppContext } from "../context.ts";
import { checkRetainedOutputs } from "../outputs/retention.ts";
import { stageInputs, type StagedInputRecord } from "../staged-inputs.ts";
import type { StagedInputDraft } from "../tela-request.ts";
import type { Job, NewJob } from "../types.ts";
import { emitQueue } from "./shared.ts";

export type SubmissionOutcome =
	| { kind: "enqueued"; job: Job }
	| { kind: "over-cap"; message: string }
	| { kind: "stage-failed" };

// Both submission paths do this work in one place; the retention cap runs before staging, so a refusal writes no files.
export async function submitJob(
	ctx: AppContext,
	ownerUserId: number,
	drafts: readonly StagedInputDraft[],
	buildJob: (stagedInputs: StagedInputRecord[]) => NewJob,
): Promise<SubmissionOutcome> {
	const budget = checkRetainedOutputs(
		ctx.files,
		ctx.paths.outputs,
		ownerUserId,
		ctx.store.listOutputs({ ownerUserId }),
	);
	if (budget.kind === "over-cap") return { kind: "over-cap", message: budget.description };
	const staged = await stageInputs(
		ctx.files,
		ctx.paths.inputs,
		ownerUserId,
		drafts,
		ctx.store.listJobs({ ownerUserId }),
	);
	if (staged.kind === "over-cap") return { kind: "over-cap", message: staged.description };
	if (staged.kind === "failed") {
		ctx.logger.warn("staged input write failed", { error: staged.description });
		return { kind: "stage-failed" };
	}
	const job = ctx.queue.enqueue(buildJob(staged.inputs));
	ctx.watchdog.touch(ownerUserId, "submit");
	emitQueue(ctx);
	void ctx.dispatcher.pump();
	return { kind: "enqueued", job };
}
