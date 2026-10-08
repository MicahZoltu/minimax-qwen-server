import { randomUUID } from "node:crypto";
import type { Store } from "../db.ts";
import type { SseHub } from "../sse.ts";
import type { Job, JobKind, JobProgress, JobStatus } from "../types.ts";

export class CancelledError extends Error {
	constructor() {
		super("job cancelled");
		this.name = "CancelledError";
	}
}

export interface JobHandle {
	id: string;
	log(stream: "stdout" | "stderr", line: string): void;
	progress(patch: Partial<JobProgress>): void;
	throwIfCancelled(): void;
}

const INITIAL_PROGRESS: JobProgress = { current: 0, total: null, step: null };

export type JobRunner = (handle: JobHandle) => Promise<void>;

function nowIso(): string {
	return new Date().toISOString();
}

export class JobManager {
	private readonly store: Store;
	private readonly sse: SseHub;
	private readonly cancelled = new Set<string>();
	private readonly progress = new Map<string, JobProgress>();
	private runningId: string | null = null;

	constructor(store: Store, sse: SseHub) {
		this.store = store;
		this.sse = sse;
	}

	start(kind: JobKind, params: Record<string, unknown>, runner: JobRunner): string {
		if (this.runningId !== null) throw new Error("a job is already running");
		const job: Job = {
			id: randomUUID(),
			kind,
			status: "queued",
			params,
			error: null,
			startedAt: null,
			finishedAt: null,
			createdAt: nowIso(),
		};
		this.store.createJob(job);
		this.runningId = job.id;
		this.progress.set(job.id, { ...INITIAL_PROGRESS });
		this.emitJob(job);
		void this.run(job, runner);
		return job.id;
	}

	progressOf(id: string): JobProgress | null {
		return this.progress.get(id) ?? null;
	}

	cancel(id: string): void {
		const job = this.store.getJob(id);
		if (job === null) return;
		if (job.status === "queued" || job.status === "running") this.cancelled.add(id);
	}

	active(): Job | null {
		if (this.runningId === null) return null;
		return this.store.getJob(this.runningId);
	}

	isRunning(): boolean {
		return this.runningId !== null;
	}

	resumeOnBoot(): void {
		this.store.markRunningInterrupted();
		this.store.markRunningRunsInterrupted();
	}

	private async run(job: Job, runner: JobRunner): Promise<void> {
		this.patch(job.id, { status: "running", startedAt: nowIso() });
		const handle: JobHandle = {
			id: job.id,
			log: (stream, line) => {
				this.store.appendJobLog(job.id, stream, line);
				this.sse.emit({ type: "log", jobId: job.id, stream, line });
			},
			progress: (patch) => {
				const current = this.progress.get(job.id) ?? { ...INITIAL_PROGRESS };
				this.progress.set(job.id, { ...current, ...patch });
				const fresh = this.store.getJob(job.id);
				if (fresh !== null) this.emitJob(fresh);
			},
			throwIfCancelled: () => {
				if (this.cancelled.has(job.id)) throw new CancelledError();
			},
		};
		try {
			await runner(handle);
			this.finish(job.id, this.cancelled.has(job.id) ? "cancelled" : "completed", null);
		} catch (err) {
			if (err instanceof CancelledError || this.cancelled.has(job.id)) {
				handle.log("stdout", "job cancelled");
				this.finish(job.id, "cancelled", null);
			} else {
				const message = err instanceof Error ? err.message : String(err);
				handle.log("stderr", `job failed: ${message}`);
				this.finish(job.id, "failed", message);
			}
		} finally {
			this.cancelled.delete(job.id);
			this.progress.delete(job.id);
			this.runningId = null;
		}
	}

	private finish(id: string, status: JobStatus, error: string | null): void {
		this.patch(id, { status, error, finishedAt: nowIso() });
	}

	private patch(id: string, patch: Partial<Job>): void {
		this.store.updateJob(id, patch);
		const job = this.store.getJob(id);
		if (job !== null) this.emitJob(job);
	}

	private emitJob(job: Job): void {
		this.sse.emit({
			type: "job",
			jobId: job.id,
			kind: job.kind,
			status: job.status,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			error: job.error,
			progress: this.progress.get(job.id) ?? null,
		});
	}
}
