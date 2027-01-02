import { Logger, errorMessage } from "../logger.ts";
import { AdapterError, isRetryableError } from "../models/support.ts";
import { ProvisionError } from "../provisioner/instance.ts";
import { redactText } from "../redaction.ts";
import { outputView } from "../sse.ts";
import type { StagedInputDiscard } from "../staged-inputs.ts";
import { isTerminalJobStatus } from "../types.ts";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	Admission,
	AdmissionResult,
	CancelOutcome,
	Dispatcher,
	DispatcherPhase,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobPatch,
	JobView,
	ModelAdapter,
	ModelId,
	OutputRef,
	QueueStore,
	RequeueOutcome,
	SseEvent,
	TerminalJobStatus,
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
}

export interface DispatcherDeps {
	store: QueueStore;
	// The account directory an output event names its owner from.
	accounts: { username(userId: number): string };
	admission: Admission;
	adapters: AdapterRegistry;
	instance: InstanceState;
	hub: EventSink;
	presenter: QueuePresenter;
	logger: Logger;
	// The composition root owns the outputs directory: a default here would write collected media outside the directory every confinement check guards.
	outputsDir: string;
	fetch: typeof fetch;
	clock: () => number;
	discardStaged: (job: Job) => Promise<StagedInputDiscard>;
	discardOutputs: (jobId: string) => Promise<void>;
	config?: Partial<DispatcherConfig>;
}

const DEFAULT_CONFIG: DispatcherConfig = {
	pollIntervalMs: 1000,
	jobTimeoutMs: 30 * 60_000,
	backoffBaseMs: 1000,
	backoffMaxMs: 60_000,
	resumeInterrupted: true,
	maxAttempts: 5,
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
	private readonly accounts: { username(userId: number): string };
	private readonly admission: Admission;
	private readonly adapters: AdapterRegistry;
	private readonly instance: InstanceState;
	private readonly hub: EventSink;
	private readonly presenter: QueuePresenter;
	private readonly log: Logger;
	private readonly outputsDir: string;
	private readonly fetchImpl: typeof fetch;
	private readonly clock: () => number;
	private readonly discard: (job: Job) => Promise<StagedInputDiscard>;
	private readonly discardOutputs: (jobId: string) => Promise<void>;
	private readonly config: DispatcherConfig;

	private active: ActiveRun | null = null;
	private phase: DispatcherPhase = { phase: "idle", instance: "absent" };
	private pumping = false;
	private resumePending = false;
	private timer: ReturnType<typeof setInterval> | null = null;
	private failures = 0;
	private retryAt: number | null = null;
	private waitReason = "";
	private readonly preflighted = new Set<ModelId>();

	constructor(deps: DispatcherDeps) {
		this.store = deps.store;
		this.accounts = deps.accounts;
		this.admission = deps.admission;
		this.adapters = deps.adapters;
		this.instance = deps.instance;
		this.hub = deps.hub;
		this.presenter = deps.presenter;
		this.log = deps.logger;
		this.outputsDir = deps.outputsDir;
		this.fetchImpl = deps.fetch;
		this.clock = deps.clock;
		this.discard = deps.discardStaged;
		this.discardOutputs = deps.discardOutputs;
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
		if (this.config.resumeInterrupted) this.resumePending = true;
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

	cancel(id: string): CancelOutcome {
		const active = this.active;
		if (active !== null && active.job.id === id) {
			active.cancelled = true;
			void this.cancelEngineRun(active);
			return "stopping";
		}
		const job = this.store.get(id);
		if (job === null || isTerminalJobStatus(job.status)) return "finished";
		if (this.store.cancel(id)) return "cancelled";
		// A running row no active run owns is a leftover no writer finalized, so it is settled here rather than left impossible to cancel.
		const settled = this.store.settle(id, "cancelled", { error: null, finishedAt: this.nowIso() });
		if (settled) return "cancelled";
		const current = this.store.get(id);
		return current !== null && current.status === "cancelled" ? "cancelled" : "finished";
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

	async resumeInterruptedJobs(): Promise<number> {
		const interrupted = this.store.list({ status: "interrupted" });
		if (interrupted.length === 0) return 0;
		let changed = 0;
		for (const candidate of interrupted) {
			// The list is a snapshot taken before this loop's awaits, so each job is decided from a fresh read: a cancel or delete that landed on a later row leaves it no longer runnable, and it is skipped instead of resumed.
			const job = this.store.get(candidate.id);
			if (job === null) continue;
			// A deleted job never runs again, so a row the delete left reading interrupted is settled as cancelled here instead of being resumed.
			if (job.deletedAt !== null) {
				this.store.settle(job.id, "cancelled", { error: null, finishedAt: this.nowIso() });
				const reclaimed = this.store.get(job.id) ?? job;
				this.emitJob(reclaimed);
				await this.discardStaged(reclaimed);
				changed += 1;
				continue;
			}
			if (job.status !== "interrupted") continue;
			if (this.instance.status() !== "ready") continue;
			const adapter = this.adapters.get(job.model);
			if (this.active === null && adapter !== undefined && this.resumable(job)) {
				const run = this.buildResumeRun(job, adapter);
				if (run !== null) {
					this.active = run;
					changed += 1;
					continue;
				}
				// The guarded write refused the resume, so the row left interrupted while the handle was being re-established and no retry is scheduled for a job that can no longer run.
				const current = this.store.get(job.id);
				if (current === null || current.status !== "interrupted") continue;
			}
			await this.retryLater(job, job.error, "resume");
			changed += 1;
		}
		if (changed > 0) this.emitQueue();
		return changed;
	}

	private resumable(job: Job): boolean {
		return job.remoteId !== null && job.deletedAt === null;
	}

	private resumeDue(): boolean {
		return this.retryAt === null || this.clock() >= this.retryAt;
	}

	private buildResumeRun(job: Job, adapter: ModelAdapter): ActiveRun | null {
		const controller = new AbortController();
		const progress: AdapterProgress = { status: "running", current: null, total: null, step: null };
		const ctx = this.makeContext(controller);
		const handle =
			adapter.resume !== undefined
				? adapter.resume(job, ctx)
				: { jobId: job.id, model: job.model, remoteId: job.remoteId };
		if (handle === null || handle.remoteId === null) return null;
		const scheduled = this.store.setStatus(job.id, "running", { remoteId: handle.remoteId, error: null, finishedAt: null });
		// A refused write means the row reached a terminal status while the handle was being re-established, so the run is not published and the session the resume opened is released instead of polling a job the client was told is gone.
		if (!scheduled) {
			adapter.release?.(handle);
			return null;
		}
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
		const pendingResume = this.resumePending;
		if (pendingResume) this.resumePending = false;
		// A boot resume and the poll loop share the pump's single flight, so an interrupted job keeps advancing even when the instance was not ready at boot or a restart interrupted the same job twice without the resume loop running twice.
		if (this.config.resumeInterrupted && (pendingResume || (status === "ready" && this.resumeDue()))) {
			await this.resumeInterruptedJobs();
			if (this.active !== null) return;
		}
		const job = this.store.next();
		if (job === null) {
			this.setPhase({ phase: "idle", instance: status });
			return;
		}
		if (status !== "ready") {
			this.setPhase({ phase: "idle", instance: status });
			if (this.needsProvisioning(status)) {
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
		// Admission awaits, so a teardown can acquire the exclusive gate or a restart can move the instance off ready while this tick is in flight; re-check before claiming so a manual terminate cannot have a job start underneath it and another member's job is not submitted to a rebooting instance.
		const currentStatus = this.instance.status();
		if (this.instance.exclusive() || currentStatus !== "ready") {
			this.setPhase({ phase: "idle", instance: currentStatus });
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
			await this.finish(job.id, "failed", `no adapter registered for model ${job.model}`);
			return;
		}
		const controller = new AbortController();
		const progress: AdapterProgress = { status: "running", current: null, total: null, step: null };
		const ctx = this.makeContext(controller);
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
		// The run is published before the health probe awaits, so a cancel that lands during the probe is seen by the dispatcher instead of finding nothing active while the row reads running.
		this.active = run;
		this.setPhase({ phase: "dispatching", jobId: job.id });
		try {
			await this.preflight(adapter);
		} catch (error) {
			if (run.cancelled || controller.signal.aborted) {
				await this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				await this.failUnexpected(run, error);
				throw error;
			}
			this.release(run);
			this.active = null;
			await this.retryLater(job, errorMessage(error), "model-down");
			return;
		}
		if (run.cancelled || controller.signal.aborted) {
			await this.complete(run, "cancelled", null);
			return;
		}
		let handle: AdapterHandle;
		try {
			handle = await adapter.submit(job, ctx);
		} catch (error) {
			if (run.cancelled || controller.signal.aborted) {
				await this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				await this.failUnexpected(run, error);
				throw error;
			}
			if (isRetryableError(error)) {
				this.release(run);
				this.active = null;
				await this.retryLater(run.job, errorMessage(error), "submit");
				return;
			}
			await this.complete(run, "failed", errorMessage(error));
			return;
		}
		run.handle = handle;
		const published = this.store.setStatus(job.id, "running", { remoteId: handle.remoteId });
		// A refused write means the row reached a terminal status while the engine request was in flight, so the submitted run is stopped instead of polled, downloaded, and announced for a job the client was told is gone.
		if (!published) {
			this.stopSubmitted(run);
			return;
		}
		const updated = this.store.get(job.id) ?? job;
		run.job = updated;
		this.setPhase({ phase: "awaiting", jobId: job.id, remoteId: handle.remoteId });
		this.emitJob(updated);
		this.emitQueue();
		this.log.info("job dispatched to the engine", {
			jobId: updated.id,
			model: updated.model,
			remoteId: handle.remoteId,
		});
		await this.advance(run);
	}

	// The refused write left the row owned by the writer that finalized it, so nothing of this submit stays live: the engine cancel is issued before the handle is released and not awaited, so a hung engine cannot hold the queue behind it.
	private stopSubmitted(run: ActiveRun): void {
		void this.cancelEngineRun(run);
		this.release(run);
		this.active = null;
		this.setPhase({ phase: "idle", instance: this.instance.status() });
	}

	private async advance(run: ActiveRun): Promise<void> {
		if (run.cancelled) {
			await this.complete(run, "cancelled", null);
			return;
		}
		let progress: AdapterProgress;
		try {
			progress = await run.adapter.poll(run.handle);
		} catch (error) {
			if (run.cancelled || run.controller.signal.aborted) {
				await this.complete(run, "cancelled", null);
				return;
			}
			if (!(error instanceof AdapterError)) {
				await this.failUnexpected(run, error);
				throw error;
			}
			await this.complete(run, "failed", errorMessage(error));
			return;
		}
		if (run.cancelled) {
			await this.complete(run, "cancelled", null);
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
			await this.complete(run, "failed", run.job.error ?? "adapter reported failure");
			return;
		}
		if (progress.status === "cancelled") {
			await this.complete(run, "cancelled", null);
			return;
		}
		if (this.clock() >= run.deadlineAt) {
			await this.complete(run, "failed", "job timeout");
		}
	}

	private async collect(run: ActiveRun): Promise<void> {
		this.setPhase({ phase: "collecting", jobId: run.job.id });
		let outputs: OutputRef[];
		try {
			outputs = await run.adapter.collect(run.handle);
		} catch (error) {
			if (run.cancelled || run.controller.signal.aborted) {
				await this.abandonCollect(run);
				return;
			}
			if (!(error instanceof AdapterError)) {
				await this.failUnexpected(run, error);
				throw error;
			}
			await this.complete(run, "failed", errorMessage(error));
			return;
		}
		// A cancel or delete that lands while the bytes download owns the job's outcome, so this late collect drops what it recorded and lets the settled job stand.
		if (run.cancelled || run.controller.signal.aborted) {
			await this.abandonCollect(run);
			return;
		}
		const settled = this.store.settle(run.job.id, "completed", {
			outputId: outputs[0]?.id ?? null,
			error: null,
			finishedAt: this.nowIso(),
		});
		// A refused settle means another writer already finalized the job — a cancel or delete that raced the download — so the outputs this collect recorded are removed instead of being announced.
		if (!settled) {
			await this.abandonCollect(run);
			return;
		}
		this.log.info("job completed", {
			jobId: run.job.id,
			model: run.job.model,
			outputs: outputs.map((output) => ({
				id: output.id,
				filename: output.filename,
				sizeBytes: output.sizeBytes,
				state: output.state,
			})),
		});
		for (const output of outputs) {
			this.emit({
				type: "output.updated",
				output: outputView(output, this.accounts.username(output.ownerUserId)),
			});
		}
		this.release(run);
		this.active = null;
		const job = this.store.get(run.job.id);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
		if (job !== null) await this.discardStaged(job);
	}

	// The bytes an abandoned collect downloaded are removed together with their rows, so a video the client was told is gone is not still listed and served; a failed removal is logged rather than escaping, because the job's fate is already settled.
	private async abandonCollect(run: ActiveRun): Promise<void> {
		try {
			await this.discardOutputs(run.job.id);
		} catch (error) {
			this.log.warn("discarded output cleanup failed", {
				jobId: run.job.id,
				error: errorMessage(error),
			});
		}
		await this.complete(run, "cancelled", null);
	}

	private async complete(run: ActiveRun, status: TerminalJobStatus, error: string | null): Promise<void> {
		this.release(run);
		const recorded = this.jobError(error);
		const settled = this.store.settle(run.job.id, status, {
			error: recorded,
			finishedAt: this.nowIso(),
			...this.terminalPatch(status),
		});
		this.active = null;
		// A refused settle means another writer already finalized the row, so this run does not announce its outcome.
		if (settled) this.logTerminal(run.job.id, run.job.model, status, recorded);
		const job = this.store.get(run.job.id);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
		if (job !== null) await this.discardStaged(job);
	}

	// The abort signal is the authoritative cancellation channel, so the engine cancel is best-effort: a typed adapter failure is logged, while any other error propagates as an unhandled rejection rather than being mislabeled as a cancel failure.
	private async cancelEngineRun(run: ActiveRun): Promise<void> {
		run.controller.abort();
		try {
			await run.adapter.cancel(run.handle);
		} catch (error) {
			if (!(error instanceof AdapterError)) throw error;
			this.log.debug("adapter cancel failed", { jobId: run.job.id, error: errorMessage(error) });
		}
	}

	private release(run: ActiveRun): void {
		run.adapter.release?.(run.handle);
	}

	// A programming error still propagates, but the job must be finalized first so the row cannot remain running forever and block the watchdog from tearing the instance down.
	private async failUnexpected(run: ActiveRun, error: unknown): Promise<void> {
		await this.complete(run, "failed", `unexpected adapter error: ${errorMessage(error)}`);
	}

	private async finish(id: string, status: TerminalJobStatus, error: string | null): Promise<void> {
		const settled = this.store.settle(id, status, {
			error: this.jobError(error),
			finishedAt: this.nowIso(),
			...this.terminalPatch(status),
		});
		const job = this.store.get(id);
		if (settled && job !== null) this.logTerminal(job.id, job.model, status, job.error);
		if (job !== null) this.emitJob(job);
		this.emitQueue();
		if (job !== null) await this.discardStaged(job);
	}

	// A failed completion is terminal — the dispatcher never runs that job again — so it spends the remaining attempt budget instead of leaving a retry count on a job that will not be retried.
	private terminalPatch(status: TerminalJobStatus): JobPatch {
		return status === "failed" ? { attempt: this.maxAttempts() } : {};
	}

	// A manual requeue from the API shares the attempt-cap decision with the automatic retry path, but skips its backoff and clears the recorded error.
	requeue(job: Job): Promise<RequeueOutcome> {
		return this.applyRequeue(job, null);
	}

	private async retryLater(job: Job, error: string | null, reason: string): Promise<void> {
		const outcome = await this.applyRequeue(job, error);
		if (outcome.kind !== "requeued") return;
		this.failures += 1;
		this.waitReason = reason;
		this.retryAt = this.clock() + this.backoffDelay();
		this.setPhase({
			phase: "admission_wait",
			jobId: job.id,
			reason,
			retryAt: new Date(this.retryAt).toISOString(),
		});
	}

	// Every dispatched job gets a terminal log line here, whether it settles through complete, through finish, or through the attempt-cap settle in applyRequeue; a deliberate cancel logs at info because it is not a failure while a failed job logs at warn.
	private logTerminal(jobId: string, model: ModelId, status: TerminalJobStatus, error: string | null): void {
		const fields = { jobId, model, status, error };
		if (status === "cancelled") {
			this.log.info("job cancelled", fields);
		} else {
			this.log.warn("job did not complete", fields);
		}
	}

	// An engine or vendor message can echo a credential and the job error reaches the UI and the Tela error envelope, so it is scrubbed at the one place the dispatcher sets it rather than in the store that persists it.
	private jobError(error: string | null): string | null {
		return error === null ? null : redactText(error);
	}

	// The single attempt-cap decision: a job with no attempts left is failed for good and its staged inputs are released before the outcome is returned, otherwise it returns to the queue for another run.
	private async applyRequeue(job: Job, error: string | null): Promise<RequeueOutcome> {
		const attempt = job.attempt + 1;
		if (attempt >= this.maxAttempts()) {
			const settled = this.store.settle(job.id, "failed", {
				attempt,
				remoteId: null,
				finishedAt: this.nowIso(),
				error: this.jobError(error ?? `attempt cap (${this.maxAttempts()}) reached`),
			});
			const failed = this.store.get(job.id) ?? job;
			if (settled) this.logTerminal(failed.id, failed.model, "failed", failed.error);
			this.emitJob(failed);
			this.emitQueue();
			await this.discardStaged(failed);
			// The caller reports this job, so it is re-read after the release instead of naming staged inputs that are already gone.
			return { kind: "exhausted", job: this.store.get(job.id) ?? failed };
		}
		const scheduled = this.store.setStatus(job.id, "queued", {
			attempt,
			remoteId: null,
			admittedAt: null,
			startedAt: null,
			finishedAt: null,
			error: this.jobError(error),
		});
		const updated = this.store.get(job.id) ?? job;
		// The guarded write refuses a job that reached a terminal status, so the caller is told that no retry was scheduled instead of being promised one.
		if (!scheduled) return { kind: "refused", job: updated };
		this.emitJob(updated);
		this.emitQueue();
		return { kind: "requeued", job: updated };
	}

	// The cleanup runs after the job's fate is settled, so its failure is logged rather than escaping: the rejection reaches the process-level handler from the retry path and would restart the control plane over a cleanup.
	private async discardStaged(job: Job): Promise<void> {
		try {
			const result = await this.discard(job);
			if (result.kind === "failed") {
				this.log.warn("staged input cleanup failed", { jobId: job.id, error: result.description });
			}
		} catch (error) {
			this.log.warn("staged input cleanup failed", { jobId: job.id, error: errorMessage(error) });
		}
	}

	private async preflight(adapter: ModelAdapter): Promise<void> {
		if (this.preflighted.has(adapter.model)) return;
		await adapter.preflight();
		this.preflighted.add(adapter.model);
	}

	// A record left booting by an earlier process is only refreshed at startup, so a queued job drives that boot to completion here instead of waiting for an operator to post a launch; a record still launching or tearing down is another writer's work and idles.
	private needsProvisioning(status: InstanceStatus | "absent"): boolean {
		return status === "absent" || status === "terminated" || status === "error" || status === "booting";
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

	private makeContext(controller: AbortController): AdapterContext {
		return {
			outputsDir: this.outputsDir,
			fetch: this.fetchImpl,
			now: () => this.nowIso(),
			signal: controller.signal,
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
			// The detail carries the host guard's stderr or an SSH failure message and it lands in the browser notice, so it is scrubbed where the event is built.
			detail: result.ok ? "" : redactText(result.detail),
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
