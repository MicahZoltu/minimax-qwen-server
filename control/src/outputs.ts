import type { JobStore } from "./jobs.ts";
import type { Job, JobFilter, Output, OutputFilter } from "./types.ts";

// An output is a completed job that still carries its engine video id: the control plane holds no video bytes, so the output list is derived from the job store and lives and dies with it.
// The store mints a job's output id only for a job that settled completed, was not deleted, and holds an engine video id, so the id alone is the proof that a job is an output.
export function outputOfJob(job: Job): Output | null {
	const outputId = job.outputId;
	if (outputId === null) return null;
	const videoId = job.remoteId;
	if (videoId === null) {
		throw new Error(`job ${job.id} holds output ${outputId} without the video id it was minted for`);
	}
	return {
		id: outputId,
		jobId: job.id,
		ownerUserId: job.ownerUserId,
		model: job.model,
		filename: `${job.id}.mp4`,
		mime: "video/mp4",
		sizeBytes: null,
		state: "available",
		createdAt: job.finishedAt ?? job.submittedAt,
		videoId,
	};
}

function compareOutputs(left: Output, right: Output): number {
	if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
	return right.id - left.id;
}

export function listOutputs(jobs: JobStore, filter: OutputFilter = {}): Output[] {
	const jobFilter: JobFilter = {};
	if (filter.ownerUserId !== undefined) jobFilter.ownerUserId = filter.ownerUserId;
	if (filter.model !== undefined) jobFilter.model = filter.model;
	const matching: Output[] = [];
	for (const job of jobs.list(jobFilter)) {
		const output = outputOfJob(job);
		if (output === null) continue;
		if (filter.jobId !== undefined && output.jobId !== filter.jobId) continue;
		if (filter.state !== undefined && output.state !== filter.state) continue;
		matching.push(output);
	}
	return matching.sort(compareOutputs);
}

export function getOutput(jobs: JobStore, id: number): Output | null {
	for (const job of jobs.list()) {
		const output = outputOfJob(job);
		if (output !== null && output.id === id) return output;
	}
	return null;
}

// Deleting an output clears the job's output id and keeps the job itself, so the job stays in the list with its outcome while no output is listed or served for it.
export function deleteOutput(jobs: JobStore, id: number): boolean {
	for (const job of jobs.list()) {
		const output = outputOfJob(job);
		if (output === null || output.id !== id) continue;
		jobs.updateJob(job.id, { outputId: null });
		return true;
	}
	return false;
}
