import type { Store } from "../db.ts";
import type { Job, JobFilter, JobStatus, NewJob, QueueStore } from "../types.ts";

export class DbQueueStore implements QueueStore {
	private readonly db: Store;

	constructor(db: Store) {
		this.db = db;
	}

	enqueue(input: NewJob): Job {
		return this.db.enqueue(input);
	}

	list(filter: JobFilter = {}): Job[] {
		return this.db.listJobs(filter);
	}

	get(id: string): Job | null {
		return this.db.getJob(id);
	}

	next(): Job | null {
		const queued = this.db.listJobs({ status: "queued" });
		return queued[0] ?? null;
	}

	reorder(id: string, position: number): void {
		this.db.reorder(id, position);
	}

	setStatus(id: string, status: JobStatus, patch: Partial<Job> = {}): void {
		this.db.updateJob(id, { ...patch, status });
	}

	cancel(id: string): boolean {
		return this.db.cancel(id);
	}

	depth(): number {
		return this.db.depth();
	}

	claimNext(): Job | null {
		return this.db.claimNext();
	}

	username(userId: number): string {
		return this.db.getUser(userId)?.username ?? `user-${userId}`;
	}

	markRunningInterrupted(): number {
		return this.db.markRunningJobsInterrupted();
	}
}
