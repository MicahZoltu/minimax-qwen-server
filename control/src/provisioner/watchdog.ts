import { hostScriptPath } from "../config.ts";
import type { ControlConstants } from "../constants.ts";
import { Logger, errorMessage } from "../logger.ts";
import { MassedNotFoundError } from "../massed/types.ts";
import { hostScriptCommand, isSshError, shellQuote, type Sleep } from "../remote/ssh.ts";
import type {
	ActivityKind,
	ExclusiveGate,
	HostDeliveryReconcile,
	InstanceRecord,
	QueueStore,
	SseEvent,
	SshTransport,
	TeardownOutcome,
	Watchdog,
	WatchdogDecision,
} from "../types.ts";
import { ProvisionError } from "./instance.ts";

export interface WatchdogEventSink {
	emit(event: SseEvent): void;
}

export interface ActivitySource {
	lastActivityAt(): number | null;
	lastActivityPerUser(): Map<number, number>;
	record?(userId: number, kind: ActivityKind, detail?: string): void;
}

export interface WatchdogProvisioner {
	current(): InstanceRecord | null;
	terminate(reason: string): Promise<void>;
	// Tears the instance down and keeps the reason on the row, for a record nothing could finish; the watchdog reads nothing back from it, so the port promises none.
	terminateAndFail(reason: string): Promise<unknown>;
	markIdle(idleSince: string | null): void;
	// Reports whether this process is driving the current record's launch or boot, which is what tells a record still making progress from one nothing advances.
	bootInFlight(): boolean;
	// Asks the instance what it holds and pushes again when it lost what it was given, bounded; an abandoned outcome means the instance cannot be made to serve and is to be torn down with the reason recorded.
	reconcileHostDelivery(): Promise<HostDeliveryReconcile>;
}

export interface WatchdogDeps {
	queue: QueueStore;
	activity: ActivitySource;
	hub: WatchdogEventSink;
	provisioner: WatchdogProvisioner;
	constants: ControlConstants;
	gate: ExclusiveGate;
	ssh: SshTransport | null;
	logger: Logger;
	clock: () => number;
	sleep: Sleep;
	maxTeardownAttempts?: number;
}

const MAX_BACKOFF_MS = 60_000;
const DEFAULT_MAX_TEARDOWN_ATTEMPTS = 5;
const DRAIN_POLL_INTERVAL_MS = 1000;

// The payload may never have reached the instance, and an instance with none has no containers to stop, so the guard ends the host teardown successfully instead of failing it and leaving the vendor terminate blocked behind a retry that can never succeed.
function hostTeardownCommand(script: string): string {
	return `if [ -f ${shellQuote(script)} ]; then ${hostScriptCommand(script)}; fi`;
}

// The host teardown stops the containers before the vendor instance goes, and an instance the control plane cannot reach has no containers it can stop: the attempt ends with the reason instead of holding the vendor terminate back and leaving a paid instance billing.
type HostTeardownOutcome = { kind: "done" } | { kind: "busy" } | { kind: "failed"; reason: string };

export class TeardownGate implements ExclusiveGate {
	private held = false;

	exclusive(): boolean {
		return this.held;
	}

	acquire(): boolean {
		if (this.held) return false;
		this.held = true;
		return true;
	}

	release(): void {
		this.held = false;
	}
}

export class IdleWatchdog implements Watchdog {
	private readonly queue: QueueStore;
	private readonly activity: ActivitySource;
	private readonly hub: WatchdogEventSink;
	private readonly provisioner: WatchdogProvisioner;
	private readonly constants: ControlConstants;
	private readonly gate: ExclusiveGate;
	private readonly ssh: SshTransport | null;
	private readonly log: Logger;
	private readonly clock: () => number;
	private readonly sleep: Sleep;
	private readonly maxTeardownAttempts: number;

	private timer: ReturnType<typeof setInterval> | null = null;
	private retryingTermination = false;
	private reconciling = false;
	private lastTouchAt = 0;
	private readonly lastTouchByUser = new Map<number, number>();
	private readonly emitted = new Set<number>();
	private lastSeenActivityAt = -1;

	constructor(deps: WatchdogDeps) {
		this.queue = deps.queue;
		this.activity = deps.activity;
		this.hub = deps.hub;
		this.provisioner = deps.provisioner;
		this.constants = deps.constants;
		this.gate = deps.gate;
		this.ssh = deps.ssh;
		this.log = deps.logger;
		this.clock = deps.clock;
		this.sleep = deps.sleep;
		this.maxTeardownAttempts = deps.maxTeardownAttempts ?? DEFAULT_MAX_TEARDOWN_ATTEMPTS;
	}

	touch(userId: number, kind: ActivityKind, detail?: string): void {
		const now = this.clock();
		this.lastTouchAt = Math.max(this.lastTouchAt, now);
		this.lastTouchByUser.set(userId, now);
		this.emitted.clear();
		this.lastSeenActivityAt = -1;
		this.activity.record?.(userId, kind, detail);
		const record = this.provisioner.current();
		if (record !== null && record.idleSince !== null) this.provisioner.markIdle(null);
		this.emitDeadline();
	}

	// The idle decision terminates a ready instance at the last activity plus the idle window, and this is that moment: a record the control plane is not serving has no idle window, so it has no deadline to report.
	idleDeadline(): number | null {
		const record = this.provisioner.current();
		if (record === null || record.status !== "ready") return null;
		return this.deadlineFor(record);
	}

	evaluate(now: number): WatchdogDecision {
		const queueDepth = this.queue.depth();
		const running = this.queue.list({ status: "running" }).length > 0;
		const record = this.provisioner.current();
		if (record === null || record.status === "terminated" || record.status === "tearing-down") {
			return { action: "none", idleMs: 0, queueDepth, reason: "no ready instance" };
		}
		const ready = record.status === "ready";
		const failed = record.status === "error";
		if (!ready && !failed) {
			return { action: "none", idleMs: 0, queueDepth, reason: "instance not ready" };
		}
		const lastActivityAt = this.lastActivityAt(record);
		if (lastActivityAt !== this.lastSeenActivityAt) {
			this.emitted.clear();
			this.lastSeenActivityAt = lastActivityAt;
		}
		const idleMs = Math.max(0, now - lastActivityAt);
		if (running || queueDepth > 0) {
			return {
				action: "none",
				idleMs,
				queueDepth,
				reason: running ? "job running" : "queue non-empty",
			};
		}
		if (failed) {
			if (record.uuid.length === 0) {
				return { action: "none", idleMs, queueDepth, reason: "no live instance" };
			}
			return { action: "teardown", idleMs, queueDepth, reason: "error cleanup" };
		}
		const idleMinutes = this.constants.watchdog.idleMinutes;
		if (idleMs >= idleMinutes * 60_000) {
			return {
				action: "teardown",
				idleMs,
				queueDepth,
				reason: `idle ${Math.floor(idleMs / 60_000)}m >= ${idleMinutes}m`,
			};
		}
		const crossed = this.constants.watchdog.reminderMinutes.filter(
			(minutes) => idleMs >= minutes * 60_000,
		);
		const unemitted = crossed.filter((minutes) => !this.emitted.has(minutes));
		if (unemitted.length > 0) {
			const threshold = Math.max(...unemitted);
			for (const minutes of crossed) this.emitted.add(minutes);
			const deadline = new Date(this.deadlineFor(record)).toISOString();
			const minutesRemaining = Math.max(0, idleMinutes - Math.floor(idleMs / 60_000));
			this.hub.emit({ type: "watchdog.reminder", minutesRemaining, deadline });
			return {
				action: "remind",
				idleMs,
				queueDepth,
				reason: `idle ${Math.floor(idleMs / 60_000)}m (reminder ${threshold}m)`,
			};
		}
		return { action: "none", idleMs, queueDepth, reason: "within idle window" };
	}

	start(): void {
		if (this.timer !== null) return;
		const intervalMs = this.constants.watchdog.pollIntervalSec * 1000;
		this.timer = setInterval(() => {
			void this.runOnce(this.clock()).catch((error) => {
				if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
				this.log.warn("watchdog tick failed", { error: errorMessage(error) });
			});
		}, intervalMs);
	}

	stop(): void {
		if (this.timer === null) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	async runOnce(now: number): Promise<WatchdogDecision> {
		const record = this.provisioner.current();
		if (record !== null && record.status === "tearing-down") {
			await this.retryTermination();
			return {
				action: "none",
				idleMs: 0,
				queueDepth: this.queue.depth(),
				reason: "retrying terminate",
			};
		}
		// A launching or booting record nothing is driving can never become ready on its own, so the paid instance is torn down with the reason kept on the row rather than left billing in a state nothing advances.
		if (record !== null && (record.status === "launching" || record.status === "booting") && !this.provisioner.bootInFlight()) {
			const reason = `the instance was ${record.status} with nothing driving it`;
			return this.teardownDecision(await this.teardown({ reason, force: false, recordFailure: true }), 0, reason);
		}
		this.reconcileIdle(now);
		const decision = this.evaluate(now);
		if (decision.action === "teardown") {
			return this.teardownDecision(
				await this.drainAndTeardown(decision.reason, false),
				decision.idleMs,
				decision.reason,
			);
		}
		return (await this.reconcileHost(decision.idleMs)) ?? decision;
	}

	// An instance that lost the payload archive or the secrets document it was given cannot come back on its own, so every tick asks the provisioner to read the instance's own state record and push both again when nothing is installed. A running job holds the engine a re-delivered payload brings back, and another instance operation holds the shared gate, so both leave the instance alone until they settle; a payload that cannot be made to land ends in teardown with the reason recorded.
	// A read and two pushes can outlast the poll interval, so a tick that arrives while a reconcile runs leaves it to finish rather than counting a second attempt against the same instance.
	private async reconcileHost(idleMs: number): Promise<WatchdogDecision | null> {
		if (this.reconciling) return null;
		const record = this.provisioner.current();
		if (record === null || record.status !== "ready") return null;
		if (this.hasRunningJob() || this.gate.exclusive()) return null;
		this.reconciling = true;
		try {
			const outcome = await this.provisioner.reconcileHostDelivery();
			if (outcome.kind !== "abandoned") return null;
			return this.teardownDecision(
				await this.teardown({ reason: outcome.reason, force: true, recordFailure: true }),
				idleMs,
				outcome.reason,
			);
		} finally {
			this.reconciling = false;
		}
	}

	private async retryTermination(): Promise<void> {
		if (this.retryingTermination) return;
		this.retryingTermination = true;
		try {
			await this.provisioner.terminate("retry teardown");
		} catch (error) {
			if (error instanceof MassedNotFoundError) return;
			if (!(error instanceof ProvisionError)) throw error;
			this.log.warn("terminate retry failed", { error: errorMessage(error) });
		} finally {
			this.retryingTermination = false;
		}
	}

	isTearingDown(): boolean {
		return this.gate.exclusive();
	}

	private hasRunningJob(): boolean {
		return this.queue.list({ status: "running" }).length > 0;
	}

	private hasWork(): boolean {
		return this.queue.depth() > 0 || this.hasRunningJob();
	}

	private reconcileIdle(now: number): void {
		const record = this.provisioner.current();
		if (record === null || record.status !== "ready") return;
		const next = this.hasWork()
			? null
			: new Date(this.lastActivityAt(record) || now).toISOString();
		if (record.idleSince !== next) this.provisioner.markIdle(next);
	}

	async drainAndTeardown(reason: string, force = false): Promise<TeardownOutcome> {
		return this.teardown({ reason, force, recordFailure: false });
	}

	// A deliberate teardown clears an error the record no longer has, while one the watchdog ended because nothing could finish the record keeps the reason on the row the way a failed boot's does; the host teardown runs first either way so the containers stop before the vendor instance goes, and a host that cannot run it is terminated at the vendor anyway with that failure kept beside the reason the record settled with.
	private async teardown(options: { reason: string; force: boolean; recordFailure: boolean }): Promise<TeardownOutcome> {
		const { reason, force, recordFailure } = options;
		if (!this.gate.acquire()) {
			return {
				kind: "busy",
				reason: "already-tearing-down",
				detail: "a teardown or restart is already in progress",
			};
		}
		try {
			if (!force && this.hasWork()) {
				return {
					kind: "busy",
					reason: "queued-work",
					detail: this.hasRunningJob() ? "a job is running" : "the queue is non-empty",
				};
			}
			if (force) {
				const drained = await this.waitForRunningJob();
				if (!drained) {
					return {
						kind: "drain-timeout",
						detail: `the running job did not finish within ${this.constants.provision.teardownTimeoutSec}s`,
					};
				}
			}
			let hostTeardownFailure: string | null = null;
			const record = this.provisioner.current();
			if (record !== null && record.ip !== null && this.ssh !== null) {
				const hostTeardown = await this.runHostTeardown(force);
				if (hostTeardown.kind === "busy") {
					return {
						kind: "busy",
						reason: "work-admitted",
						detail: "work was admitted before host teardown",
					};
				}
				if (hostTeardown.kind === "failed") hostTeardownFailure = hostTeardown.reason;
			}
			const hostTeardownNote =
				hostTeardownFailure === null ? null : `host teardown could not run: ${hostTeardownFailure}`;
			const settledReason = hostTeardownNote === null ? reason : `${reason}; ${hostTeardownNote}`;
			if (recordFailure) {
				await this.provisioner.terminateAndFail(settledReason);
			} else {
				if (hostTeardownFailure !== null) {
					this.log.warn("host teardown could not run; terminating at the vendor anyway", {
						error: hostTeardownFailure,
					});
				}
				await this.provisioner.terminate(settledReason);
			}
			return { kind: "terminated" };
		} finally {
			this.gate.release();
		}
	}

	// A teardown another instance operation holds, or queued work blocks, leaves the record where it is for the next tick to try again, so the decision a tick reports names the teardown that happened rather than the one it asked for.
	private teardownDecision(outcome: TeardownOutcome, idleMs: number, reason: string): WatchdogDecision {
		const queueDepth = this.queue.depth();
		if (outcome.kind !== "terminated") return { action: "none", idleMs, queueDepth, reason: outcome.detail };
		return { action: "teardown", idleMs, queueDepth, reason };
	}

	private async waitForRunningJob(): Promise<boolean> {
		const timeoutMs = this.constants.provision.teardownTimeoutSec * 1000;
		const deadline = this.clock() + timeoutMs;
		while (this.hasRunningJob()) {
			const remainingMs = deadline - this.clock();
			if (remainingMs <= 0) return false;
			await this.sleep(Math.min(remainingMs, DRAIN_POLL_INTERVAL_MS));
		}
		return true;
	}

	private async runHostTeardown(force: boolean): Promise<HostTeardownOutcome> {
		const ssh = this.ssh;
		if (ssh === null) return { kind: "done" };
		const script = hostScriptPath(
			this.constants.host.payloadDir,
			this.constants.host.teardownScript,
		);
		const timeoutMs = this.constants.provision.teardownTimeoutSec * 1000;
		let attempt = 0;
		let reason = "the host teardown did not answer";
		for (;;) {
			// Work is checked only before the first host attempt. Once teardown has begun the containers may already be stopped, so returning busy would leave a non-serving instance billing forever; queued jobs persist and run on the next provision.
			if (attempt === 0) {
				if (this.hasRunningJob()) return { kind: "busy" };
				if (!force && this.hasWork()) return { kind: "busy" };
			}
			try {
				const result = await ssh.exec(hostTeardownCommand(script), { timeoutMs });
				if (result.code === 0) return { kind: "done" };
				reason = `exit ${result.code}`;
			} catch (error) {
				if (!isSshError(error)) throw error;
				reason = errorMessage(error);
			}
			attempt += 1;
			this.log.warn("host teardown attempt failed", { attempt, error: reason });
			if (attempt >= this.maxTeardownAttempts) return { kind: "failed", reason };
			await this.sleep(this.backoff(attempt));
		}
	}

	// The one reading of the moment the idle window runs out, shared by the reminder, the deadline the instance view reports, and the deadline an activity announces, so the countdown the dashboard shows and the deadline the watchdog acts on cannot drift apart.
	private deadlineFor(record: InstanceRecord): number {
		return this.lastActivityAt(record) + this.constants.watchdog.idleMinutes * 60_000;
	}

	// Activity moves the deadline the dashboard counts down to, so the stream carries the deadline the touch produced instead of leaving a running countdown to discover it on its next read.
	private emitDeadline(): void {
		const deadline = this.idleDeadline();
		if (deadline === null) return;
		this.hub.emit({ type: "instance.deadline", deadline: new Date(deadline).toISOString() });
	}

	private lastActivityAt(record: InstanceRecord): number {
		const candidates: number[] = [];
		const fromTable = this.activity.lastActivityAt();
		if (fromTable !== null && Number.isFinite(fromTable)) candidates.push(fromTable);
		if (this.lastTouchAt > 0) candidates.push(this.lastTouchAt);
		for (const value of this.lastTouchByUser.values()) candidates.push(value);
		const fallback = record.readyAt ?? record.launchedAt ?? record.createdAt;
		const parsed = Date.parse(fallback);
		if (Number.isFinite(parsed)) candidates.push(parsed);
		return candidates.length > 0 ? Math.max(...candidates) : 0;
	}

	private backoff(attempt: number): number {
		return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
	}
}

export function createWatchdog(deps: WatchdogDeps): IdleWatchdog {
	return new IdleWatchdog(deps);
}
