import { MAX_RETAINED_SETTLED_JOBS } from "./constants.ts";
import { createIdGenerator, randomIdBits } from "./ids.ts";
import type {
	Job,
	JobFilter,
	JobPatch,
	JobStatus,
	NewJob,
	NonTerminalJobStatus,
	QueueStore,
	TerminalJobStatus,
} from "./types.ts";
import { isTerminalJobStatus } from "./types.ts";

// The job and queue store holds every job in memory only: a control-plane restart clears the queue and the jobs it held, which the design accepts, and nothing about a job is written to the control plane's disk.
export interface JobStore extends QueueStore {
	// The writer of a job's fields other than its status. A job the store does not hold fails fast, because every caller reads the job before it writes; the guarded writers below refuse to move a job that reached a terminal status, so a late settlement, cancel, or retry cannot resurrect one.
	updateJob(id: string, patch: JobPatch): void;
	// Marks a job deleted and reclaims it in the same step: a deleted job retains neither its request nor its staged-input references, and the queue never runs it again.
	markJobDeleted(id: string): Job | null;
	// Interrupts every job the process holds as running, through the guarded writer, so a job that reached a terminal status in between keeps its outcome.
	markRunningJobsInterrupted(): number;
}

function compareOrder(left: Job, right: Job): number {
	if (left.position !== right.position) return left.position - right.position;
	if (left.id === right.id) return 0;
	return left.id < right.id ? -1 : 1;
}

// The oldest settled job goes first, and two settled in the same moment keep the order their ids were minted in.
function compareSettlement(left: Job, right: Job): number {
	const leftAt = left.finishedAt ?? left.submittedAt;
	const rightAt = right.finishedAt ?? right.submittedAt;
	if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
	if (left.id === right.id) return 0;
	return left.id < right.id ? -1 : 1;
}

// A caller receives a job as a snapshot, so mutating what it read cannot change what the store holds.
function snapshot(job: Job): Job {
	return structuredClone(job);
}

export function createJobStore(options: { now: () => number }): JobStore {
	const jobs = new Map<string, Job>();
	const ids = createIdGenerator({ now: options.now, randomBits: randomIdBits });
	const nowIso = (): string => new Date(options.now()).toISOString();
	let lastOutputId = 0;
	const nextOutputId = (): number => {
		lastOutputId += 1;
		return lastOutputId;
	};

	const ordered = (matching: readonly Job[]): Job[] => [...matching].sort(compareOrder);

	const listJobs = (filter: JobFilter): Job[] => {
		const matching: Job[] = [];
		for (const job of jobs.values()) {
			if (filter.status !== undefined && job.status !== filter.status) continue;
			if (filter.model !== undefined && job.model !== filter.model) continue;
			if (filter.ownerUserId !== undefined && job.ownerUserId !== filter.ownerUserId) continue;
			matching.push(job);
		}
		return ordered(matching);
	};

	const nextPosition = (): number => {
		let highest = -1;
		for (const job of jobs.values()) {
			if (job.position > highest) highest = job.position;
		}
		return highest + 1;
	};

	const write = (job: Job, patch: JobPatch, status: JobStatus | null): void => {
		if (status !== null) job.status = status;
		if (patch.ownerUserId !== undefined) job.ownerUserId = patch.ownerUserId;
		if (patch.model !== undefined) job.model = patch.model;
		if (patch.kind !== undefined) job.kind = patch.kind;
		if (patch.position !== undefined) job.position = patch.position;
		if (patch.params !== undefined) job.params = structuredClone(patch.params);
		if (patch.remoteId !== undefined) job.remoteId = patch.remoteId;
		if (patch.outputId !== undefined) job.outputId = patch.outputId;
		if (patch.error !== undefined) job.error = patch.error;
		if (patch.attempt !== undefined) job.attempt = patch.attempt;
		if (patch.submittedAt !== undefined) job.submittedAt = patch.submittedAt;
		if (patch.admittedAt !== undefined) job.admittedAt = patch.admittedAt;
		if (patch.startedAt !== undefined) job.startedAt = patch.startedAt;
		if (patch.finishedAt !== undefined) job.finishedAt = patch.finishedAt;
		if (patch.deletedAt !== undefined) job.deletedAt = patch.deletedAt;
	};

	const move = (id: string, status: JobStatus, patch: JobPatch): boolean => {
		const job = jobs.get(id);
		if (job === undefined || isTerminalJobStatus(job.status)) return false;
		write(job, patch, status);
		return true;
	};

	// Settled jobs are held for the list and their outputs, so the count is capped and the oldest whole row evicted: stripping fields off a row would leave a job that reads as one thing and answers as another, so the whole job goes, and a video whose job was evicted is gone by design.
	const enforceRetainedCap = (): void => {
		const settled: Job[] = [];
		for (const job of jobs.values()) {
			if (isTerminalJobStatus(job.status)) settled.push(job);
		}
		if (settled.length <= MAX_RETAINED_SETTLED_JOBS) return;
		settled.sort(compareSettlement);
		for (const job of settled.slice(0, settled.length - MAX_RETAINED_SETTLED_JOBS)) {
			jobs.delete(job.id);
		}
	};

	const nextRunnable = (): Job | null => {
		for (const job of listJobs({ status: "queued" })) {
			if (job.deletedAt === null) return job;
		}
		return null;
	};

	return {
		enqueue(input: NewJob): Job {
			const id = ids.next();
			const params: Record<string, unknown> = {
				...input.params,
				priority: input.priority ?? 0,
			};
			if (input.tag !== undefined && input.tag !== null) params.tag = input.tag;
			const job: Job = {
				id,
				ownerUserId: input.ownerUserId,
				model: input.model,
				kind: input.kind,
				status: "queued",
				position: nextPosition(),
				params,
				remoteId: null,
				outputId: null,
				error: null,
				attempt: 0,
				submittedAt: nowIso(),
				admittedAt: null,
				startedAt: null,
				finishedAt: null,
				deletedAt: null,
			};
			jobs.set(job.id, job);
			return snapshot(job);
		},

		list(filter: JobFilter = {}): Job[] {
			return listJobs(filter).map(snapshot);
		},

		get(id: string): Job | null {
			const job = jobs.get(id);
			return job === undefined ? null : snapshot(job);
		},

		// A deleted job never runs again, so the runnable queue skips it.
		next(): Job | null {
			const job = nextRunnable();
			return job === null ? null : snapshot(job);
		},

		claimNext(): Job | null {
			const job = nextRunnable();
			if (job === null) return null;
			const now = nowIso();
			write(job, { admittedAt: job.admittedAt ?? now, startedAt: now }, "running");
			return snapshot(job);
		},

		reorder(id: string, position: number): void {
			if (!Number.isInteger(position) || position < 0) {
				throw new Error("position must be a non-negative integer");
			}
			const job = jobs.get(id);
			if (job === undefined) throw new Error(`job not found: ${id}`);
			if (job.status !== "queued") {
				throw new Error(`only queued jobs can be reordered: ${id}`);
			}
			const queued = listJobs({ status: "queued" });
			const rest = queued.filter((entry) => entry.id !== id);
			const target = Math.min(position, rest.length);
			rest.splice(target, 0, job);
			const base = queued[0]?.position ?? 0;
			rest.forEach((entry, index) => {
				entry.position = base + index;
			});
		},

		setStatus(id: string, status: NonTerminalJobStatus, patch: JobPatch = {}): boolean {
			return move(id, status, patch);
		},

		// A completed job holding an engine video id is an output, so the job receives the listing id the output is derived under unless the caller named one itself.
		settle(id: string, status: TerminalJobStatus, patch: JobPatch = {}): boolean {
			const job = jobs.get(id);
			if (job === undefined || isTerminalJobStatus(job.status)) return false;
			const remoteId = patch.remoteId !== undefined ? patch.remoteId : job.remoteId;
			const assigned = status === "completed" && patch.outputId === undefined && job.deletedAt === null && remoteId !== null ? { outputId: nextOutputId() } : {};
			const settled = move(id, status, { ...assigned, ...patch });
			if (settled) enforceRetainedCap();
			return settled;
		},

		// A queued or interrupted job is cancelled outright, while a running one belongs to the dispatcher and is refused here: the dispatcher is asked to stop it before this writer is reached.
		cancel(id: string): boolean {
			const job = jobs.get(id);
			if (job === undefined || job.status === "running") return false;
			const cancelled = move(id, "cancelled", { finishedAt: nowIso() });
			if (cancelled) enforceRetainedCap();
			return cancelled;
		},

		depth(): number {
			let queued = 0;
			for (const job of jobs.values()) {
				if (job.status === "queued") queued += 1;
			}
			return queued;
		},

		updateJob(id: string, patch: JobPatch): void {
			const job = jobs.get(id);
			if (job === undefined) throw new Error(`job not found: ${id}`);
			write(job, patch, null);
		},

		markJobDeleted(id: string): Job | null {
			const job = jobs.get(id);
			if (job === undefined) return null;
			const now = nowIso();
			const reclaim = !isTerminalJobStatus(job.status);
			write(
				job,
				{
					deletedAt: job.deletedAt ?? now,
					params: {},
					outputId: null,
					remoteId: null,
					...(reclaim ? { error: null, finishedAt: now } : {}),
				},
				reclaim ? "cancelled" : null,
			);
			enforceRetainedCap();
			return snapshot(job);
		},

		markRunningJobsInterrupted(): number {
			const now = nowIso();
			let changed = 0;
			for (const job of listJobs({ status: "running" })) {
				if (move(job.id, "interrupted", { finishedAt: now })) changed += 1;
			}
			return changed;
		},
	};
}
