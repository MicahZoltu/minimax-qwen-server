import { Logger, errorMessage } from "../logger.ts";
import { AdapterError, isRetryableError } from "../models/support.ts";
import { ProvisionError } from "../provisioner/instance.ts";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	Admission,
	AdmissionResult,
	Dispatcher,
	DispatcherPhase,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobStatus,
	JobView,
	ModelAdapter,
	ModelId,
	OutputRef,
	QueueStore,
	SseEvent,
} from "../types.ts";

export interface EventSink {
	emit(event: SseEvent): void;
}

export interface AdapterRegistry {
	get(model: ModelId): ModelAdapter | undefined;
}

export interface InstanceState {
	status(): InstanceStatus | "absent";
	exclusive(): boolean;
	ensureInstance(): Promise<InstanceRecord>;
}

export interface QueuePresenter {
	queue(): JobView[];
}

export interface DispatcherConfig {
	pollIntervalMs: number;
	jobTimeoutMs: number;
	backoffBaseMs: number;
	backoffMaxMs: number;
	resumeInterrupted: boolean;
	maxAttempts: number;
	baseUrl(port: number): string;
	mediaMount: string;
	outputsDir: string;
}

export interface DispatcherDeps {
	store: QueueStore;
	admission: Admission;
	adapters: AdapterRegistry;
	instance: InstanceState;
	hub: EventSink;
	presenter: QueuePresenter;
	logger: Logger;
	fetch: typeof fetch;
	clock: () => number;
	config?: Partial<DispatcherConfig>;
}

const DEFAULT_CONFIG: DispatcherConfig = {
	pollIntervalMs: 1000,
	jobTimeoutMs: 30 * 60_000,
	backoffBaseMs: 1000,
	backoffMaxMs: 60_000,
	resumeInterrupted: true,
	maxAttempts: 5,
	baseUrl: (port) => `http://127.0.0.1:${port}`,
	mediaMount: "/media",
	outputsDir: "./outputs",
};

interface ActiveRun {
	job: Job;
	adapter: ModelAdapter;
	handle: AdapterHandle;
	ctx: AdapterContext;
	controller: AbortController;
	progress: AdapterProgress;
	deadlineAt: number;
	cancelled: boolean;
}

export class QueueDispatcher implements Dispatcher {
	private readonly store: QueueStore;
	private readonly admission: Admission;
	private readonly adapters: AdapterRegistry;
	private readonly instance: InstanceState;
	private readonly hub: EventSink;
	private readonly presenter: QueuePresenter;
	private readonly log: Logger;
	private readonly fetchImpl: typeof fetch;
	private readonly clock: () => number;
	private readonly config: DispatcherConfig;

	private active: ActiveRun | null = null;
	private phase: DispatcherPhase = { phase: "idle", instance: "absent" };
	private pumping = false;
	private timer: ReturnType<typeof setInterval> | null = null;
	private failures = 0;
	private retryAt: number | null = null;
	private waitReason = "";
	private readonly preflighted = new Set<ModelId>();

	constructor(deps: DispatcherDeps) {
		this.store = deps.store;
		this.admission = deps.admission;
		this.adapters = deps.adapters;
		this.instance = deps.instance;
		this.hub = deps.hub;
		this.presenter = deps.presenter;
		this.log = deps.logger;
		this.fetchImpl = deps.fetch;
		this.clock = deps.clock;
		this.config = { ...DEFAULT_CONFIG, ...deps.config };
	}

	private jobTimeoutMs(): number {
		return this.config.jobTimeoutMs;
	}

	private maxAttempts(): number {
		return this.config.maxAttempts;
	}

	start(): void {
		if (this.timer !== null) return;
		if (this.config.resumeInterrupted) this.resumeInterruptedJobs();
		this.timer = setInterval(() => {
			void this.runTick();
		}, this.config.pollIntervalMs);
		void this.runTick();
	}

	// The dispatcher is a background loop; expected adapter failures are classified and retried inside pump, so only a typed adapter error is logged here and any other error propagates rather than being swallowed.
	private async runTick(): Promise<void> {
		try {
			await this.pump();
		} catch (error) {
			if (!(error instanceof AdapterError)) throw error;
			this.log.error("dispatcher tick failed", { error: errorMessage(error) });
		}
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async pump(): Promise<void> {
		if (this.pumping) return;
		this.pumping = true;
		try {
			if (this.active !== null) {
				await this.advance(this.active);
				return;
			}
			await this.tick();
		} finally {
			this.pumping = false;
		}
	}

	cancel(id: string): boolean {
		const active = this.active;
		if (active !== null && active.job.id === id) {
			active.cancelled = true;
			active.controller.abort();
			// Adapter cancellation is best-effort because the abort signal is the authoritative cancellation channel; a typed adapter failure is logged, while any other error propagates as an unhandled rejection rather than being mislabeled as a cancel failure.
			void active.adapter.cancel(active.handle).catch((error: unknown) => {
				if (!(error instanceof AdapterError)) throw error;
				this.log.debug("adapter cancel failed", { jobId: id, error: errorMessage(error) });
			});
			return true;
		}
		return this.store.cancel(id);
	}

	isBusy(): boolean {
		return this.active !== null;
	}

	progress(jobId: string): number {
		const active = this.active;
		if (active === null || active.job.id !== jobId) return 0;
		const current = active.progress.current;
		const total = active.progress.total;
		if (current === null || total === null) return 0;
		if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return 0;
		return Math.min(100, Math.max(0, Math.round((current / total) * 100)));
	}

	currentPhase(): DispatcherPhase {
		return this.phase;
	}

	resumeInterruptedJobs(): number {
		const interrupted = this.store.list({ status: "interrupted" });
		if (interrupted.length === 0) return 0;
		const ready = this.instance.status() === "ready";
		let changed = 0;
		for (const job of interrupted) {
			if (!ready) continue;
			const adapter = this.adapters.get(job.model);
			if (this.active === null && adapter !== undefined && this.resumable(job)) {
				const run = this.buildResumeRun(job, adapter);
				if (run !== null) {
					this.active = run;
					changed += 1;
					continue;
				}
			}
			this.requeue(job, job.error, "resume");
			changed += 1;
		}
		if (changed > 0) this.emitQueue();
		return changed;
	}

	private resumable(job: Job): boolean {
		return job.remoteId !== null;
	}

	private buildResumeRun(job: Job, adapter: ModelAdapter): ActiveRun | null {
		const controller = new AbortController();
		const progress: AdapterProgress = { status: "running", current: null, total: null, step: null };
		const ctx = this.makeContext(job, controller, progress);
		const handle =
			adapter.resume !== undefined
				? adapter.resume(job, ctx)
				: { jobId: job.id, model: job.model, remoteId: job.remoteId };
		if (handle === null || handle.remoteId === null) return null;
		this.store.setStatus(job.id, "running", { remoteId: handle.remoteId, error: null, finishedAt: null });
		const updated = this.store.get(job.id) ?? job;
		this.setPhase({ phase: "awaiting", jobId: job.id, remoteId: handle.remoteId });
		this.emitJob(updated);
		return {
			job: updated,
			adapter,
			handle,
			ctx,
			controller,
			progress,
			deadlineAt: this.clock() + this.jobTimeoutMs(),
			cancelled: false,
		};
	}

	private async tick(): Promise<void> {
		const status = this.instance.status();
		if (status !== "ready") this.preflighted.clear();
		if (this.instance.exclusive()) {
			this.setPhase({ phase: "idle", instance: status });
			return;
		}
		const job = this.store.next();
		if (job === null) {
			this.setPhase({ phase: "idle", instance: status });
			return;
		}
		if (status !== "ready") {
			this.setPhase({ phase: "idle", instance: status });
			if (status === "absent" || status === "terminated" || status === "error") {
				if (this.retryAt !== null && this.clock() < this.retryAt) {
					this.setPhase({
						phase: "admission_wait",
						jobId: job.id,
						reason: this.waitReason,
						retryAt: new Date(this.retryAt).toISOString(),
					});
					return;
				}
				await this.ensureInstance();
				if (this.retryAt !== null && this.clock() < this.retryAt) {
					this.setPhase({
						phase: "admission_wait",
						jobId: job.id,
						reason: this.waitReason,
						retryAt: new Date(this.retryAt).toISOString(),
					});
				}
			}
			return;
		}
		if (this.retryAt !== null && this.clock() < this.retryAt) {
			this.setPhase({
				phase: "admission_wait",
				jobId: job.id,
				reason: this.waitReason,
				retryAt: new Date(this.retryAt).toISOString(),
			});
			return;
		}
		const result = await this.admission.admit(job);
		this.emitAdmission(job.id, result);
		if (!result.ok) {
			if (result.reason === "instance-down") await this.ensureInstance();
			this.failures += 1;
			this.waitReason = result.reason;
			this.retryAt = this.clock() + this.backoffDelay();
			this.setPhase({
				phase: "admission_wait",
				jobId: job.id,
				reason: result.reason,
				retryAt: new Date(this.retryAt).toISOString(),
			});
			return;
		}
		this.failures = 0;
		this.retryAt = null;
		// Admission awaits, so a teardown can acquire the exclusive gate while this tick is in flight; re-check before claiming so a manual terminate cannot have a job start underneath it.
		if (this.instance.exclusive()) {
			this.setPhase({ phase: "idle", instance: this.instance.status() });
			return;
		}
		const claimed = this.store.claimNext();
		if (claimed === null) return;
		if (claimed.id !== job.id) {
			this.store.setStatus(claimed.id, "queued", { admittedAt: null, startedAt: null });
			return;
		}
		await this.dispatch(claimed);
	}

	private async dispatch(job: Job): Promise<void> {
		const adapter = this.adapters.get(job.model);
		if (adapter === undefined) {
			this.finish(job.id, "failed", `no adapter registered for model ${job.model}`);
			return;
		}
		const controller = new AbortController();
		const progress: AdapterProgress = { status: "running", current: null, total: null, step: null };
		const ctx = this.makeContext(job, controller, progress);
		const run: ActiveRun = {
			job,
			adapter,
			handle: { jobId: job.id, model: job.model, remoteId: job.remoteId },
			ctx,
			controller,
			progress,
			deadlineAt: this.clock() + this.jobTimeoutMs(),
			cancelled: false,
		};
		try {
			await this.preflight(adapter);
		} catch (error) {
			if (!(error instanceof AdapterError)) {
				this.failUnexpected(run, error);
				throw error;
			}
			this.requeue(job, errorMessage(error), "model-down");
			return;
		}
		this.setPhase({ phase: "dispatching", jobId: job.id });
		this.active = run;
		let handle: AdapterHandle;
		try {
			handle = await adapter.submit(job, ctx);
		} catch (error) {
			if (run.cancelled || controller.signal.aborted) {
				this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				this.failUnexpected(run, error);
				throw error;
			}
			if (isRetryableError(error)) {
				this.release(run);
				this.active = null;
				this.requeue(run.job, errorMessage(error), "submit");
				return;
			}
			this.complete(run, "failed", errorMessage(error));
			return;
		}
		run.handle = handle;
		this.store.setStatus(job.id, "running", { remoteId: handle.remoteId });
		const updated = this.store.get(job.id) ?? job;
		run.job = updated;
		this.setPhase({ phase: "awaiting", jobId: job.id, remoteId: handle.remoteId });
		this.emitJob(updated);
		this.emitQueue();
		await this.advance(run);
	}

	private async advance(run: ActiveRun): Promise<void> {
		if (run.cancelled) {
			this.complete(run, "cancelled", null);
			return;
		}
		let progress: AdapterProgress;
		try {
			progress = await run.adapter.poll(run.handle);
		} catch (error) {
			if (run.cancelled || run.controller.signal.aborted) {
				this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				this.failUnexpected(run, error);
				throw error;
			}
			this.complete(run, "failed", errorMessage(error));
			return;
		}
		if (run.cancelled) {
			this.complete(run, "cancelled", null);
			return;
		}
		Object.assign(run.progress, progress);
		this.emit({
			type: "job.progress",
			jobId: run.job.id,
			current: run.progress.current,
			total: run.progress.total,
			step: run.progress.step,
		});
		if (progress.status === "completed") {
			await this.collect(run);
			return;
		}
		if (progress.status === "failed") {
			this.complete(run, "failed", run.job.error ?? "adapter reported failure");
			return;
		}
		if (progress.status === "cancelled") {
			this.complete(run, "cancelled", null);
			return;
		}
		if (this.clock() >= run.deadlineAt) {
			this.complete(run, "failed", "job timeout");
		}
	}

	private async collect(run: ActiveRun): Promise<void> {
		this.setPhase({ phase: "collecting", jobId: run.job.id });
		let outputs: OutputRef[];
		try {
			outputs = await run.adapter.collect(run.handle);
		} catch (error) {
			if (run.cancelled || run.controller.signal.aborted) {
				this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				this.failUnexpected(run, error);
				throw error;
			}
			this.complete(run, "failed", errorMessage(error));
			return;
		}
		for (const output of outputs) {
			this.emit({
				type: "output.updated",
				output: { ...output, owner: this.store.username(output.ownerUserId) },
			});
		}
		this.store.setStatus(run.job.id, "completed", {
			outputId: outputs[0]?.id ?? null,
			error: null,
			finishedAt: this.nowIso(),
		});
		this.release(run);
		this.active = null;
		const job = this.store.get(run.job.id);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
	}

	private complete(run: ActiveRun, status: JobStatus, error: string | null): void {
		this.release(run);
		this.store.setStatus(run.job.id, status, { error, finishedAt: this.nowIso() });
		this.active = null;
		const job = this.store.get(run.job.id);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
	}

	private release(run: ActiveRun): void {
		run.adapter.release?.(run.handle);
	}

	// A programming error still propagates, but the job and permit must be finalized first so the row cannot remain running forever and block the watchdog from tearing the instance down.
	private failUnexpected(run: ActiveRun, error: unknown): void {
		this.complete(run, "failed", `unexpected adapter error: ${errorMessage(error)}`);
	}

	private finish(id: string, status: JobStatus, error: string | null): void {
		this.store.setStatus(id, status, { error, finishedAt: this.nowIso() });
		const job = this.store.get(id);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
	}

	private requeue(job: Job, error: string | null, reason: string): void {
		const attempt = job.attempt + 1;
		if (attempt >= this.maxAttempts()) {
			this.store.setStatus(job.id, "failed", {
				attempt,
				remoteId: null,
				finishedAt: this.nowIso(),
				error: error ?? `attempt cap (${this.maxAttempts()}) reached`,
			});
			const failed = this.store.get(job.id);
			if (failed !== null) this.emitJob(failed);
			this.emitQueue();
			return;
		}
		this.store.setStatus(job.id, "queued", {
			attempt,
			remoteId: null,
			admittedAt: null,
			startedAt: null,
			finishedAt: null,
			error,
		});
		this.failures += 1;
		this.waitReason = reason;
		this.retryAt = this.clock() + this.backoffDelay();
		const updated = this.store.get(job.id);
		if (updated !== null) this.emitJob(updated);
		this.emitQueue();
		this.setPhase({
			phase: "admission_wait",
			jobId: job.id,
			reason,
			retryAt: new Date(this.retryAt).toISOString(),
		});
	}

	private async preflight(adapter: ModelAdapter): Promise<void> {
		if (this.preflighted.has(adapter.model)) return;
		await adapter.preflight();
		this.preflighted.add(adapter.model);
	}

	private async ensureInstance(): Promise<void> {
		this.preflighted.clear();
		try {
			const record = await this.instance.ensureInstance();
			if (record.status === "error") {
				this.failures += 1;
				this.waitReason = "provision";
				this.retryAt = this.clock() + this.backoffDelay();
				return;
			}
			this.failures = 0;
			this.retryAt = null;
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			this.log.warn("provision request failed", { error: errorMessage(error) });
			if (!error.retryable) {
				this.failures += 1;
				this.waitReason = "provision";
				this.retryAt = this.clock() + this.backoffDelay();
			}
		}
	}

	private makeContext(
		job: Job,
		controller: AbortController,
		progress: AdapterProgress,
	): AdapterContext {
		return {
			baseUrl: this.config.baseUrl,
			mediaMount: this.config.mediaMount,
			outputsDir: this.config.outputsDir,
			fetch: this.fetchImpl,
			now: () => this.nowIso(),
			signal: controller.signal,
			log: (stream, line) => this.log.debug("adapter output", { jobId: job.id, stream, line }),
			progress: (patch) => {
				Object.assign(progress, patch);
				this.emit({
					type: "job.progress",
					jobId: job.id,
					current: progress.current,
					total: progress.total,
					step: progress.step,
				});
			},
		};
	}

	private backoffDelay(): number {
		const exponent = Math.max(0, this.failures - 1);
		return Math.min(this.config.backoffMaxMs, this.config.backoffBaseMs * 2 ** exponent);
	}

	private nowIso(): string {
		return new Date(this.clock()).toISOString();
	}

	private setPhase(phase: DispatcherPhase): void {
		this.phase = phase;
	}

	private emitAdmission(jobId: string, result: AdmissionResult): void {
		this.emit({
			type: "admission",
			jobId,
			ok: result.ok,
			reason: result.ok ? "" : result.reason,
			detail: result.ok ? "" : result.detail,
		});
	}

	private emitJob(job: Job): void {
		this.emit({
			type: "job.updated",
			jobId: job.id,
			status: job.status,
			admittedAt: job.admittedAt,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			error: job.error,
		});
	}

	private emitQueue(): void {
		this.emit({ type: "queue.updated", jobs: this.presenter.queue(), depth: this.store.depth() });
	}

	private emit(event: SseEvent): void {
		this.hub.emit(event);
	}
}
