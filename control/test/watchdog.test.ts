import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { Logger } from "../src/logger.ts";
import { MassedNotFoundError } from "../src/massed/types.ts";
import { ProvisionError } from "../src/provisioner/instance.ts";
import {
	IdleWatchdog,
	storeActivity,
	TeardownGate,
	type ActivitySource,
	type WatchdogEventSink,
	type WatchdogProvisioner,
} from "../src/provisioner/watchdog.ts";
import type {
	ActivityKind,
	ExecOptions,
	ExecResult,
	InstanceRecord,
	Job,
	JobFilter,
	JobStatus,
	ModelId,
	NewJob,
	QueueStore,
	Settings,
	SseEvent,
	SshTarget,
	SshTransport,
} from "../src/types.ts";

class FakeClock {
	now = 1_700_000_000_000;
	clock = (): number => this.now;
	sleep = async (ms: number): Promise<void> => {
		this.now += ms;
	};
}

class FakeHub implements WatchdogEventSink {
	events: SseEvent[] = [];
	emit(event: SseEvent): void {
		this.events.push(event);
	}
	reminders(): Array<{ minutesRemaining: number; deadline: string }> {
		const out: Array<{ minutesRemaining: number; deadline: string }> = [];
		for (const event of this.events) {
			if (event.type === "watchdog.reminder") out.push(event);
		}
		return out;
	}
}

class FakeActivity implements ActivitySource {
	global: number | null = null;
	perUser = new Map<number, number>();
	recorded: Array<[number, ActivityKind]> = [];
	now: () => number = () => 0;

	lastActivityAt(): number | null {
		return this.global;
	}
	lastActivityPerUser(): Map<number, number> {
		return this.perUser;
	}
	record(userId: number, kind: ActivityKind): void {
		this.recorded.push([userId, kind]);
		this.global = this.now();
		this.perUser.set(userId, this.global);
	}
}

class FakeProvisioner implements WatchdogProvisioner {
	record: InstanceRecord | null = null;
	terminateCalls: string[] = [];
	terminateError: Error | null = null;
	idleUpdates: Array<string | null> = [];

	current(): InstanceRecord | null {
		return this.record;
	}
	async terminate(reason: string): Promise<void> {
		this.terminateCalls.push(reason);
		if (this.terminateError !== null) throw this.terminateError;
		this.record = null;
	}
	markIdle(idleSince: string | null): void {
		this.idleUpdates.push(idleSince);
		if (this.record !== null) this.record = { ...this.record, idleSince };
	}
}

class FakeTeardownSsh implements SshTransport {
	execCalls: string[] = [];
	teardownResults: ExecResult[] = [];
	statusJson: string | null = null;
	onExec: (() => void) | null = null;

	async connect(_target: SshTarget): Promise<void> {}
	async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		const hook = this.onExec;
		this.onExec = null;
		hook?.();
		if (command.includes("status.sh") && this.statusJson !== null) {
			return { code: 0, stdout: this.statusJson, stderr: "" };
		}
		const result = this.teardownResults.shift();
		return result ?? { code: 0, stdout: "", stderr: "" };
	}
	async push(): Promise<void> {}
	async copyFrom(): Promise<void> {}
	async close(): Promise<void> {}
	on(): void {}
}

class FakeQueue implements QueueStore {
	jobs: Job[] = [];
	enqueue(input: NewJob): Job {
		const job = makeJob(input.model, "queued", `job-${this.jobs.length + 1}`, input.ownerUserId);
		this.jobs.push(job);
		return job;
	}
	list(filter: JobFilter = {}): Job[] {
		return this.jobs.filter((job) => {
			if (filter.status !== undefined && job.status !== filter.status) return false;
			if (filter.model !== undefined && job.model !== filter.model) return false;
			if (filter.ownerUserId !== undefined && job.ownerUserId !== filter.ownerUserId) return false;
			return true;
		});
	}
	get(id: string): Job | null {
		return this.jobs.find((job) => job.id === id) ?? null;
	}
	next(): Job | null {
		return this.list({ status: "queued" })[0] ?? null;
	}
	claimNext(): Job | null {
		const job = this.next();
		if (job !== null) job.status = "running";
		return job;
	}
	reorder(): void {}
	setStatus(id: string, status: JobStatus, patch: Partial<Job> = {}): void {
		const job = this.get(id);
		if (job !== null) Object.assign(job, patch, { status });
	}
	cancel(id: string): boolean {
		const job = this.get(id);
		if (job === null || job.status !== "queued") return false;
		job.status = "cancelled";
		return true;
	}
	depth(): number {
		return this.list({ status: "queued" }).length;
	}
	username(userId: number): string {
		return `user-${userId}`;
	}
}

function makeJob(model: ModelId, status: JobStatus, id: string, ownerUserId = 1): Job {
	return {
		id,
		ownerUserId,
		model,
		kind: "op",
		status,
		position: 0,
		params: {},
		remoteId: null,
		outputId: null,
		error: null,
		attempt: 0,
		submittedAt: "2026-01-01T00:00:00.000Z",
		admittedAt: null,
		startedAt: null,
		finishedAt: null,
	};
}

function readyRecord(readyAt: string): InstanceRecord {
	return {
		uuid: "uuid-1",
		name: "comfy-control-test",
		productName: "gpu_1x_h200_nvl",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
		status: "ready",
		osBooted: true,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
		volumeIds: ["vol-1"],
		launchWarning: null,
		launchedAt: readyAt,
		readyAt,
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: readyAt,
		updatedAt: readyAt,
	};
}

function makeSettings(): Settings {
	return {
		web: {
			host: "0.0.0.0",
			port: 8443,
			sessionHours: 168,
			publicOrigin: "https://control.example:8443",
			trustProxy: false,
		},
		massed: {
			baseUrl: "https://vm.example/api/v1",
			token: null,
			regionName: "any",
			productName: "gpu_1x_h200_nvl",
			imageId: null,
			imageName: "comfyui-runtime",
			volumeName: "comfy-artifacts",
			instanceNamePrefix: "comfy-control",
			sshKeyName: "control",
			inventoryPollSec: 60,
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 240, sshTimeoutSec: 300, teardownTimeoutSec: 600 },
		watchdog: {
			idleMinutes: 20,
			reminderMinutes: [15, 10, 5],
			pollIntervalSec: 30,
			activityDebounceSec: 30,
		},
		storage: {
			localRoot: "/scratch",
			persistentMount: "/persistent",
			artifactsDir: "/tmp/control-test/artifacts",
		},
		artifacts: {
			models: { source: "massed-persistent" },
			image: { source: "massed-persistent" },
		},
		queue: { concurrency: 1, maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
		ssh: {
			user: "root",
			port: 22,
			privateKeyPath: "/keys/id_ed25519",
			knownHostsPath: null,
			connectTimeoutSec: 20,
			keepaliveSec: 15,
			tunnels: { comfyui: 8188 },
		},
		host: {
			payloadDir: "/opt/massed",
			bootstrapScript: "host/bootstrap.sh",
			upScript: "host/up.sh",
			teardownScript: "host/teardown.sh",
			statusScript: "host/status.sh",
		},
	};
}

let clock: FakeClock;
let hub: FakeHub;
let activity: FakeActivity;
let provisioner: FakeProvisioner;
let queue: FakeQueue;
let settings: Settings;

function makeWatchdog(ssh?: FakeTeardownSsh): IdleWatchdog {
	return new IdleWatchdog({
		queue,
		activity,
		hub,
		provisioner,
		settings,
		settingsProvider: null,
		gate: new TeardownGate(),
		ssh: ssh ?? null,
		logger: new Logger("error", () => {}),
		clock: clock.clock,
		sleep: clock.sleep,
	});
}

const MINUTE = 60_000;

beforeEach(() => {
	clock = new FakeClock();
	hub = new FakeHub();
	activity = new FakeActivity();
	activity.now = clock.clock;
	provisioner = new FakeProvisioner();
	queue = new FakeQueue();
	settings = makeSettings();
});

afterEach(() => {});

describe("IdleWatchdog reminders", () => {
	test("emits escalating reminders once per threshold", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();

		expect(watchdog.evaluate(base + 4 * MINUTE).action).toBe("none");

		expect(watchdog.evaluate(base + 6 * MINUTE).action).toBe("remind");
		expect(watchdog.evaluate(base + 6 * MINUTE).action).toBe("none");

		expect(watchdog.evaluate(base + 11 * MINUTE).action).toBe("remind");
		expect(watchdog.evaluate(base + 16 * MINUTE).action).toBe("remind");

		const reminders = hub.reminders();
		expect(reminders).toHaveLength(3);
		expect(reminders[0]?.minutesRemaining).toBe(14);
		expect(reminders[1]?.minutesRemaining).toBe(9);
		expect(reminders[2]?.minutesRemaining).toBe(4);
		expect(reminders[0]?.deadline).toBe(new Date(base + 20 * MINUTE).toISOString());
	});

	test("does not remind within the idle window", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();
		const decision = watchdog.evaluate(base + 4 * MINUTE);
		expect(decision.action).toBe("none");
		expect(hub.reminders()).toHaveLength(0);
	});

	test("resets pending reminders after new activity", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();

		watchdog.evaluate(base + 11 * MINUTE);
		expect(hub.reminders()).toHaveLength(1);

		activity.global = base + 11 * MINUTE;
		expect(watchdog.evaluate(base + 11 * MINUTE).action).toBe("none");

		const again = watchdog.evaluate(base + 22 * MINUTE);
		expect(again.action).toBe("remind");
		expect(hub.reminders()).toHaveLength(2);
	});

	test("touch resets idle time and records activity", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		clock.now = base + 19 * MINUTE;
		const watchdog = makeWatchdog();

		watchdog.touch(7, "ui");

		const decision = watchdog.evaluate(base + 19 * MINUTE);
		expect(decision.action).toBe("none");
		expect(decision.idleMs).toBe(0);
		expect(activity.recorded).toEqual([[7, "ui"]]);
	});
});

describe("IdleWatchdog teardown", () => {
	test("runs host teardown then terminates after idleMinutes", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.teardownResults.push({ code: 0, stdout: "", stderr: "" });
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + 21 * MINUTE);

		expect(decision.action).toBe("teardown");
		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toHaveLength(1);
		expect(provisioner.terminateCalls[0]).toContain("idle");
	});

	test("never tears down while the queue is non-empty", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.enqueue({ ownerUserId: 1, model: "comfy", kind: "op", params: {} });
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + 30 * MINUTE);

		expect(decision.action).toBe("none");
		expect(decision.reason).toBe("queue non-empty");
		expect(ssh.execCalls).toHaveLength(0);
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("never tears down while a job is running", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.jobs.push(makeJob("comfy", "running", "job-running"));
		const watchdog = makeWatchdog(new FakeTeardownSsh());

		const decision = await watchdog.runOnce(base + 30 * MINUTE);

		expect(decision.action).toBe("none");
		expect(decision.reason).toBe("job running");
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("retries host teardown before giving up", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.teardownResults.push({ code: 1, stdout: "", stderr: "failed" });
		ssh.teardownResults.push({ code: 0, stdout: "", stderr: "" });
		const watchdog = makeWatchdog(ssh);

		await watchdog.runOnce(base + 21 * MINUTE);

		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("surfaces a teardown failure without terminating", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		for (let i = 0; i < 5; i += 1) {
			ssh.teardownResults.push({ code: 1, stdout: "", stderr: "failed" });
		}
		const watchdog = makeWatchdog(ssh);

		await expect(watchdog.runOnce(base + 21 * MINUTE)).rejects.toThrow(/host teardown failed/);
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("verifies the durable sync marker before terminating", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.statusJson = JSON.stringify({
			host: {
				phase: "torn_down",
				ready: false,
				error: null,
				volume: { name: "comfy-artifacts", mounted: true, populated: true, synced_at: "2026-01-01T00:20:00Z" },
			},
			models: [],
		});
		const watchdog = makeWatchdog(ssh);

		await watchdog.runOnce(base + 21 * MINUTE);

		const events = hub.events.filter((event) => event.type === "instance.teardown");
		expect(events).toHaveLength(1);
		const event = events[0];
		if (event === undefined || event.type !== "instance.teardown") {
			throw new Error("no teardown event");
		}
		expect(event.synced).toBe(true);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("surfaces an unsynced teardown but still terminates", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.statusJson = JSON.stringify({
			host: {
				phase: "torn_down",
				ready: false,
				error: null,
				volume: { name: "comfy-artifacts", mounted: true, populated: true, synced_at: null },
			},
			models: [],
		});
		const watchdog = makeWatchdog(ssh);

		await watchdog.runOnce(base + 21 * MINUTE);

		const events = hub.events.filter((event) => event.type === "instance.teardown");
		expect(events).toHaveLength(1);
		const event = events[0];
		if (event === undefined || event.type !== "instance.teardown") {
			throw new Error("no teardown event");
		}
		expect(event.synced).toBe(false);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("does nothing without a ready instance", async () => {
		provisioner.record = null;
		const watchdog = makeWatchdog();
		const decision = await watchdog.runOnce(clock.now + 60 * MINUTE);
		expect(decision.action).toBe("none");
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("holds the shared gate for the duration of teardown", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const gate = new TeardownGate();
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner,
			settings,
			settingsProvider: null,
			ssh: new FakeTeardownSsh(),
			gate,
			logger: new Logger("error", () => {}),
			clock: clock.clock,
			sleep: clock.sleep,
		});
		expect(watchdog.isTearingDown()).toBe(false);
		await watchdog.runOnce(base + 21 * MINUTE);
		expect(watchdog.isTearingDown()).toBe(false);
		expect(gate.exclusive()).toBe(false);
	});

	test("finishes terminate when work arrives during host teardown and preserves the queued job", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.teardownResults.push({ code: 1, stdout: "", stderr: "failed" });
		ssh.onExec = () => {
			queue.enqueue({ ownerUserId: 1, model: "comfy", kind: "op", params: {} });
		};
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + 21 * MINUTE);

		expect(decision.action).toBe("teardown");
		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toHaveLength(1);
		expect(queue.depth()).toBe(1);
	});

	test("tears down a failed instance with a live uuid", async () => {
		const base = clock.now;
		provisioner.record = { ...readyRecord(new Date(base).toISOString()), status: "error" };
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("teardown");
		expect(decision.reason).toBe("error cleanup");
		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("does not tear down a failed instance without a uuid", async () => {
		provisioner.record = { ...readyRecord(new Date(clock.now).toISOString()), status: "error", uuid: "" };
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);
		const decision = await watchdog.runOnce(clock.now + MINUTE);
		expect(decision.action).toBe("none");
		expect(provisioner.terminateCalls).toHaveLength(0);
	});
});

describe("IdleWatchdog drain semantics", () => {
	function watchdogWithSleep(ssh: FakeTeardownSsh, sleep: (ms: number) => Promise<void>): IdleWatchdog {
		return new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner,
			settings,
			settingsProvider: null,
			gate: new TeardownGate(),
			ssh,
			logger: new Logger("error", () => {}),
			clock: clock.clock,
			sleep,
		});
	}

	test("manual terminate drains a running job before host teardown", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const job = makeJob("comfy", "running", "job-running");
		queue.jobs.push(job);
		const ssh = new FakeTeardownSsh();
		let sleeps = 0;
		const sleep = async (ms: number): Promise<void> => {
			sleeps += 1;
			clock.now += ms;
			if (sleeps === 1) queue.setStatus(job.id, "completed");
		};
		const watchdog = watchdogWithSleep(ssh, sleep);

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome).toEqual({ kind: "terminated" });
		expect(queue.get(job.id)?.status).toBe("completed");
		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toEqual(["manual terminate"]);
	});

	test("force does not tear down a running job that exceeds the drain timeout", async () => {
		const base = clock.now;
		settings = { ...settings, provision: { ...settings.provision, teardownTimeoutSec: 3 } };
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const job = makeJob("comfy", "running", "job-stuck");
		queue.jobs.push(job);
		const ssh = new FakeTeardownSsh();
		const sleep = async (ms: number): Promise<void> => {
			clock.now += ms;
		};
		const watchdog = watchdogWithSleep(ssh, sleep);

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome.kind).toBe("drain-timeout");
		expect(queue.get(job.id)?.status).toBe("running");
		expect(ssh.execCalls).toHaveLength(0);
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("force bypasses the queued-jobs check", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.enqueue({ ownerUserId: 1, model: "comfy", kind: "op", params: {} });
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome).toEqual({ kind: "terminated" });
		expect(ssh.execCalls).toEqual([
			"'/opt/massed/host/teardown.sh'",
			"'/opt/massed/host/status.sh' --json",
		]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("auto teardown aborts when work is admitted", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.enqueue({ ownerUserId: 1, model: "comfy", kind: "op", params: {} });
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const outcome = await watchdog.drainAndTeardown("idle", false);

		expect(outcome.kind).toBe("busy");
		if (outcome.kind !== "busy") throw new Error("expected busy");
		expect(outcome.reason).toBe("queued-work");
		expect(ssh.execCalls).toHaveLength(0);
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	test("retries terminate for a tearing-down record on later ticks", async () => {
		const base = clock.now;
		provisioner.record = {
			...readyRecord(new Date(base).toISOString()),
			status: "tearing-down",
		};
		provisioner.terminateError = new ProvisionError("teardown", "retry failed", {
			retryable: true,
		});
		const watchdog = makeWatchdog(new FakeTeardownSsh());

		const first = await watchdog.runOnce(base + MINUTE);
		expect(first.reason).toBe("retrying terminate");
		expect(provisioner.terminateCalls).toHaveLength(1);
		expect(provisioner.record?.status).toBe("tearing-down");

		provisioner.terminateError = null;
		const second = await watchdog.runOnce(base + 2 * MINUTE);
		expect(second.reason).toBe("retrying terminate");
		expect(provisioner.terminateCalls).toHaveLength(2);
		expect(provisioner.record).toBeNull();
	});

	test("watchdog retry treats MassedNotFoundError as confirmed gone without throwing", async () => {
		const base = clock.now;
		let record: InstanceRecord | null = {
			...readyRecord(new Date(base).toISOString()),
			status: "tearing-down",
		};
		const calls: string[] = [];
		const provisionerWithNotFound: WatchdogProvisioner = {
			current: () => record,
			async terminate(reason: string): Promise<void> {
				calls.push(reason);
				record = null;
				throw new MassedNotFoundError(404, "not_found", "instance is gone");
			},
			markIdle(): void {},
		};
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner: provisionerWithNotFound,
			settings,
			settingsProvider: null,
			gate: new TeardownGate(),
			ssh: new FakeTeardownSsh(),
			logger: new Logger("error", () => {}),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.reason).toBe("retrying terminate");
		expect(calls).toEqual(["retry teardown"]);
		expect(record).toBeNull();
	});
});

describe("IdleWatchdog idle_since tracking", () => {
	test("writes idle_since when the queue drains and clears it while busy", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();

		await watchdog.runOnce(base + MINUTE);
		expect(provisioner.idleUpdates).toEqual([new Date(base).toISOString()]);

		queue.enqueue({ ownerUserId: 1, model: "comfy", kind: "op", params: {} });
		await watchdog.runOnce(base + 2 * MINUTE);
		expect(provisioner.idleUpdates.at(-1)).toBeNull();
	});

	test("clears idle_since on activity", () => {
		const base = clock.now;
		provisioner.record = {
			...readyRecord(new Date(base).toISOString()),
			idleSince: new Date(base).toISOString(),
		};
		const watchdog = makeWatchdog();
		watchdog.touch(1, "ui");
		expect(provisioner.idleUpdates).toContain(null);
	});
});

describe("storeActivity", () => {
	test("reads the latest global and per-user activity", () => {
		const db = Store.open(":memory:");
		const user = db.createUser({ username: "alice", passwordHash: "h" });
		db.appendActivity(user.id, "login");
		const source = storeActivity(db);
		const global = source.lastActivityAt();
		expect(global).not.toBeNull();
		if (global === null) throw new Error("expected recorded activity");
		expect(source.lastActivityPerUser().get(user.id)).toBe(global);
		source.record?.(user.id, "ui");
		expect(source.lastActivityAt()).not.toBeNull();
		db.close();
	});
});
