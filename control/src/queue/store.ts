import type { Store } from "../db.ts";
import type {
	Job,
	JobFilter,
	JobPatch,
	NewJob,
	NonTerminalJobStatus,
	QueueStore,
	TerminalJobStatus,
} from "../types.ts";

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

	// A deleted job never runs again, so the runnable queue skips it even when a crash left its status reading queued.
	next(): Job | null {
		const queued = this.db.listJobs({ status: "queued" });
		return queued.find((job) => job.deletedAt === null) ?? null;
	}

	reorder(id: string, position: number): void {
		this.db.reorder(id, position);
	}

	setStatus(id: string, status: NonTerminalJobStatus, patch: JobPatch = {}): boolean {
		return this.db.moveJob(id, status, patch);
	}

	settle(id: string, status: TerminalJobStatus, patch: JobPatch = {}): boolean {
		return this.db.moveJob(id, status, patch);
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
		return this.db.username(userId);
	}
}
