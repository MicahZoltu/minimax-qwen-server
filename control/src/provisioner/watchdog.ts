import { hostScriptPath } from "../config.ts";
import type { Store } from "../db.ts";
import { Logger, errorMessage } from "../logger.ts";
import { MassedNotFoundError } from "../massed/types.ts";
import { isSshError, shellQuote, type Sleep } from "../remote/ssh.ts";
import type { SettingsProvider } from "../settings.ts";
import type {
	ActivityKind,
	ExclusiveGate,
	InstanceRecord,
	QueueStore,
	Settings,
	SseEvent,
	SshTransport,
	TeardownOutcome,
	Watchdog,
	WatchdogDecision,
} from "../types.ts";
import { parseHostState, ProvisionError, type HostState } from "./instance.ts";

export interface WatchdogEventSink {
	emit(event: SseEvent): void;
}

export interface ActivitySource {
	lastActivityAt(): number | null;
	lastActivityPerUser(): Map<number, number>;
	record?(userId: number, kind: ActivityKind): void;
}

export interface WatchdogProvisioner {
	current(): InstanceRecord | null;
	terminate(reason: string): Promise<void>;
	markIdle(idleSince: string | null): void;
}

export interface WatchdogDeps {
	queue: QueueStore;
	activity: ActivitySource;
	hub: WatchdogEventSink;
	provisioner: WatchdogProvisioner;
	settings: Settings;
	settingsProvider: SettingsProvider | null;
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

interface HostTeardownOutcome {
	synced: boolean;
	detail: string;
}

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

export function storeActivity(store: Store): ActivitySource {
	return {
		lastActivityAt(): number | null {
			const latest = store.recentActivity(1)[0];
			return latest === undefined ? null : Date.parse(latest.ts);
		},
		lastActivityPerUser(): Map<number, number> {
			const out = new Map<number, number>();
			for (const [userId, ts] of store.lastActivityPerUser()) {
				out.set(userId, Date.parse(ts));
			}
			return out;
		},
		record(userId: number, kind: ActivityKind): void {
			store.appendActivity(userId, kind);
		},
	};
}

export class IdleWatchdog implements Watchdog {
	private readonly queue: QueueStore;
	private readonly activity: ActivitySource;
	private readonly hub: WatchdogEventSink;
	private readonly provisioner: WatchdogProvisioner;
	private readonly baseSettings: Settings;
	private readonly settingsProvider: SettingsProvider | null;
	private readonly gate: ExclusiveGate;
	private readonly ssh: SshTransport | null;
	private readonly log: Logger;
	private readonly clock: () => number;
	private readonly sleep: Sleep;
	private readonly maxTeardownAttempts: number;

	private timer: ReturnType<typeof setInterval> | null = null;
	private retryingTermination = false;
	private lastTouchAt = 0;
	private readonly lastTouchByUser = new Map<number, number>();
	private readonly emitted = new Set<number>();
	private lastSeenActivityAt = -1;

	constructor(deps: WatchdogDeps) {
		this.queue = deps.queue;
		this.activity = deps.activity;
		this.hub = deps.hub;
		this.provisioner = deps.provisioner;
		this.baseSettings = deps.settings;
		this.settingsProvider = deps.settingsProvider;
		this.gate = deps.gate;
		this.ssh = deps.ssh;
		this.log = deps.logger;
		this.clock = deps.clock;
		this.sleep = deps.sleep;
		this.maxTeardownAttempts = deps.maxTeardownAttempts ?? DEFAULT_MAX_TEARDOWN_ATTEMPTS;
	}

	private get settings(): Settings {
		return this.settingsProvider !== null ? this.settingsProvider.get() : this.baseSettings;
	}

	touch(userId: number, kind: ActivityKind): void {
		const now = this.clock();
		this.lastTouchAt = Math.max(this.lastTouchAt, now);
		this.lastTouchByUser.set(userId, now);
		this.emitted.clear();
		this.lastSeenActivityAt = -1;
		this.activity.record?.(userId, kind);
		const record = this.provisioner.current();
		if (record !== null && record.idleSince !== null) this.provisioner.markIdle(null);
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
		const idleMinutes = this.settings.watchdog.idleMinutes;
		if (idleMs >= idleMinutes * 60_000) {
			return {
				action: "teardown",
				idleMs,
				queueDepth,
				reason: `idle ${Math.floor(idleMs / 60_000)}m >= ${idleMinutes}m`,
			};
		}
		const crossed = this.settings.watchdog.reminderMinutes.filter(
			(minutes) => idleMs >= minutes * 60_000,
		);
		const unemitted = crossed.filter((minutes) => !this.emitted.has(minutes));
		if (unemitted.length > 0) {
			const threshold = Math.max(...unemitted);
			for (const minutes of crossed) this.emitted.add(minutes);
			const deadline = new Date(lastActivityAt + idleMinutes * 60_000).toISOString();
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
		const intervalMs = this.settings.watchdog.pollIntervalSec * 1000;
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
		this.reconcileIdle(now);
		const decision = this.evaluate(now);
		if (decision.action === "teardown") await this.drainAndTeardown(decision.reason, false);
		return decision;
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
		if (!this.gate.acquire()) {
			return {
				kind: "busy",
				reason: "already-tearing-down",
				detail: "a teardown is already in progress",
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
						detail: `the running job did not finish within ${this.settings.provision.teardownTimeoutSec}s`,
					};
				}
			}
			const record = this.provisioner.current();
			if (record !== null && record.ip !== null && this.ssh !== null) {
				const outcome = await this.runHostTeardown(force);
				if (outcome === null) {
					return {
						kind: "busy",
						reason: "work-admitted",
						detail: "work was admitted before host teardown",
					};
				}
				if (!outcome.synced) {
					this.log.warn("host teardown finished without durable sync", {
						detail: outcome.detail,
					});
				}
				this.hub.emit({
					type: "instance.teardown",
					synced: outcome.synced,
					detail: outcome.detail,
				});
			}
			await this.provisioner.terminate(reason);
			return { kind: "terminated" };
		} finally {
			this.gate.release();
		}
	}

	private async waitForRunningJob(): Promise<boolean> {
		const timeoutMs = this.settings.provision.teardownTimeoutSec * 1000;
		const deadline = this.clock() + timeoutMs;
		while (this.hasRunningJob()) {
			const remainingMs = deadline - this.clock();
			if (remainingMs <= 0) return false;
			await this.sleep(Math.min(remainingMs, DRAIN_POLL_INTERVAL_MS));
		}
		return true;
	}

	private async runHostTeardown(force: boolean): Promise<HostTeardownOutcome | null> {
		if (this.ssh === null) return { synced: true, detail: "" };
		const script = hostScriptPath(
			this.settings.host.payloadDir,
			this.settings.host.teardownScript,
		);
		const timeoutMs = this.settings.provision.teardownTimeoutSec * 1000;
		let attempt = 0;
		for (;;) {
			// Work is checked only before the first host attempt. Once teardown has begun the containers may already be stopped, so returning busy would leave a non-serving instance billing forever; queued jobs persist and run on the next provision.
			if (attempt === 0) {
				if (this.hasRunningJob()) return null;
				if (!force && this.hasWork()) return null;
			}
			try {
				const result = await this.ssh.exec(shellQuote(script), { timeoutMs });
				if (result.code === 0) return this.verifyTeardown();
			} catch (error) {
				if (!isSshError(error)) throw error;
				this.log.warn("host teardown attempt failed", {
					attempt: attempt + 1,
					error: errorMessage(error),
				});
			}
			attempt += 1;
			if (attempt >= this.maxTeardownAttempts) {
				throw new ProvisionError("teardown", "host teardown failed");
			}
			await this.sleep(this.backoff(attempt));
		}
	}

	private async verifyTeardown(): Promise<HostTeardownOutcome> {
		if (this.ssh === null) return { synced: true, detail: "" };
		const script = hostScriptPath(
			this.settings.host.payloadDir,
			this.settings.host.statusScript,
		);
		const timeoutMs = this.settings.provision.teardownTimeoutSec * 1000;
		let state: HostState;
		try {
			const result = await this.ssh.exec(`${shellQuote(script)} --json`, { timeoutMs });
			if (result.code !== 0) {
				return { synced: false, detail: `status.sh exit ${result.code}` };
			}
			state = parseHostState(result.stdout);
		} catch (error) {
			if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
			return { synced: false, detail: `could not read host status: ${errorMessage(error)}` };
		}
		const volume = state.volume;
		if (volume === undefined || volume === null) return { synced: true, detail: "" };
		if (volume.syncedAt !== null) return { synced: true, detail: volume.syncedAt };
		if (!volume.mounted) return { synced: false, detail: "persistent volume not mounted" };
		return { synced: false, detail: "volume mounted but sync was not recorded" };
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
