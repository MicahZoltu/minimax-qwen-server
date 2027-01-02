import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Logger } from "../src/logger.ts";
import { MassedNotFoundError } from "../src/massed/types.ts";
import { ProvisionError } from "../src/provisioner/instance.ts";
import type { ControlConstants } from "../src/constants.ts";
import {
	IdleWatchdog,
	TeardownGate,
	type ActivitySource,
	type WatchdogEventSink,
	type WatchdogProvisioner,
} from "../src/provisioner/watchdog.ts";
import type {
	ActivityKind,
	ExecOptions,
	ExecResult,
	HostDeliveryReconcile,
	InstanceRecord,
	Job,
	JobFilter,
	JobPatch,
	JobStatus,
	ModelId,
	NewJob,
	NonTerminalJobStatus,
	QueueStore,
	SseEvent,
	SshTarget,
	SshTransport,
	TerminalJobStatus,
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
	deadlines(): string[] {
		const out: string[] = [];
		for (const event of this.events) {
			if (event.type === "instance.deadline") out.push(event.deadline);
		}
		return out;
	}
}

class FakeActivity implements ActivitySource {
	global: number | null = null;
	perUser = new Map<number, number>();
	recorded: Array<{ userId: number; kind: ActivityKind; detail: string | null }> = [];
	now: () => number = () => 0;

	lastActivityAt(): number | null {
		return this.global;
	}
	lastActivityPerUser(): Map<number, number> {
		return this.perUser;
	}
	record(userId: number, kind: ActivityKind, detail?: string): void {
		this.recorded.push({ userId, kind, detail: detail ?? null });
		this.global = this.now();
		this.perUser.set(userId, this.global);
	}
}

class FakeProvisioner implements WatchdogProvisioner {
	record: InstanceRecord | null = null;
	terminateCalls: string[] = [];
	// The reason a record torn down with the failure kept on it settled with, kept apart from a deliberate terminate.
	failureCalls: string[] = [];
	terminateError: Error | null = null;
	idleUpdates: Array<string | null> = [];
	bootInFlightValue = false;
	// What the instance reports it holds, and how many times the reconcile asked.
	reconcileOutcome: HostDeliveryReconcile = { kind: "none", reason: "the instance holds its payload" };
	reconcileCalls = 0;

	current(): InstanceRecord | null {
		return this.record;
	}
	async terminate(reason: string): Promise<void> {
		this.terminateCalls.push(reason);
		if (this.terminateError !== null) throw this.terminateError;
		this.record = null;
	}
	async terminateAndFail(reason: string): Promise<void> {
		this.failureCalls.push(reason);
		if (this.terminateError !== null) throw this.terminateError;
		this.record = null;
	}
	bootInFlight(): boolean {
		return this.bootInFlightValue;
	}
	async reconcileHostDelivery(): Promise<HostDeliveryReconcile> {
		this.reconcileCalls += 1;
		return this.reconcileOutcome;
	}
	markIdle(idleSince: string | null): void {
		this.idleUpdates.push(idleSince);
		if (this.record !== null) this.record = { ...this.record, idleSince };
	}
}

class FakeTeardownSsh implements SshTransport {
	execCalls: string[] = [];
	teardownResults: ExecResult[] = [];
	onExec: (() => void) | null = null;

	async connect(_target: SshTarget): Promise<void> {}
	async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		const hook = this.onExec;
		this.onExec = null;
		hook?.();
		const result = this.teardownResults.shift();
		return result ?? { code: 0, stdout: "", stderr: "" };
	}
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
	setStatus(id: string, status: NonTerminalJobStatus, patch: JobPatch = {}): boolean {
		return this.moveJob(id, status, patch);
	}
	settle(id: string, status: TerminalJobStatus, patch: JobPatch = {}): boolean {
		return this.moveJob(id, status, patch);
	}
	private moveJob(id: string, status: JobStatus, patch: JobPatch = {}): boolean {
		const job = this.get(id);
		if (job === null || job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
			return false;
		}
		Object.assign(job, patch, { status });
		return true;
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
		deletedAt: null,
	};
}

function readyRecord(readyAt: string): InstanceRecord {
	return {
		uuid: "uuid-1",
		name: "tela-control-test",
		productName: "gpu_1x_pro_6000_blackwell",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
		status: "ready",
		osBooted: true,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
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

function makeConstants(): ControlConstants {
	return {
		web: { sessionHours: 168 },
		massed: {
			baseUrl: "https://vm.example/api/v1",
			regionName: "any",
			productNames: ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"],
			launchImageId: 184,
			instanceNamePrefix: "tela-control",
			controlKeyName: "tela control",
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 240, sshTimeoutSec: 300, teardownTimeoutSec: 600 },
		watchdog: { idleMinutes: 20, reminderMinutes: [15, 10, 5], pollIntervalSec: 30 },
		queue: { maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
		ssh: {
			user: "root",
			port: 22,
			knownHostsPath: "/data/known_hosts",
			connectTimeoutSec: 20,
			keepaliveSec: 15,
			tunnels: { tela: 8765 },
		},
		host: {
			payloadDir: "/opt/tela-control",
			bootstrapScript: "host/bootstrap.sh",
			upScript: "host/up.sh",
			teardownScript: "host/teardown.sh",
			statusScript: "host/status.sh",
			telaImage: "ghcr.io/micahzoltu/tela:latest@sha256:11f079c045065fb80f914c9e609122c0ddeb9487a4561f6ad66706a919711d93",
			modelRepositories: ["ideogram-ai/Ideogram-4.6-dev-Comfy", "Comfy-Org/MiniMax-H3"],
		},
	};
}

let clock: FakeClock;
let hub: FakeHub;
let activity: FakeActivity;
let provisioner: FakeProvisioner;
let queue: FakeQueue;
let constants: ControlConstants;

function makeWatchdog(ssh?: FakeTeardownSsh): IdleWatchdog {
	return new IdleWatchdog({
		queue,
		activity,
		hub,
		provisioner,
		constants,
		gate: new TeardownGate(),
		ssh: ssh ?? null,
		logger: new Logger("error", () => {}, null),
		clock: clock.clock,
		sleep: clock.sleep,
	});
}

const MINUTE = 60_000;
const HOST_TEARDOWN_COMMAND = "if [ -f '/opt/tela-control/host/teardown.sh' ]; then bash '/opt/tela-control/host/teardown.sh'; fi";

beforeEach(() => {
	clock = new FakeClock();
	hub = new FakeHub();
	activity = new FakeActivity();
	activity.now = clock.clock;
	provisioner = new FakeProvisioner();
	queue = new FakeQueue();
	constants = makeConstants();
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
		expect(activity.recorded).toEqual([{ userId: 7, kind: "ui", detail: null }]);
	});

	test("records the operation a touch names", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		const watchdog = makeWatchdog();

		watchdog.touch(7, "instance-op", "terminate");

		expect(activity.recorded).toEqual([{ userId: 7, kind: "instance-op", detail: "terminate" }]);
	});
});

describe("IdleWatchdog deadline", () => {
	test("reports the deadline the idle decision terminates at", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();

		expect(watchdog.idleDeadline()).toBe(base + 20 * MINUTE);
		expect(watchdog.evaluate(base + 19 * MINUTE).action).not.toBe("teardown");

		clock.now = base + 11 * MINUTE;
		watchdog.touch(7, "ui");

		// The deadline moved with the activity the idle decision reads, so the moment it names is the moment the decision tears down at.
		expect(watchdog.idleDeadline()).toBe(base + 31 * MINUTE);
		expect(watchdog.evaluate(base + 31 * MINUTE).action).toBe("teardown");
	});

	test("reads the idle window an adopted instance began at its boot", () => {
		const launchedAt = new Date(clock.now - 3 * 60 * MINUTE).toISOString();
		const adoptedAt = new Date(clock.now).toISOString();
		provisioner.record = { ...readyRecord(adoptedAt), launchedAt };
		// A restarted control plane holds an empty activity ring and has touched nothing yet, so the adoption the record carries is the last activity there is to read.
		expect(activity.global).toBeNull();
		const watchdog = makeWatchdog();

		expect(watchdog.idleDeadline()).toBe(clock.now + 20 * MINUTE);
	});

	test("reports no deadline for an instance the idle window does not cover", () => {
		expect(makeWatchdog().idleDeadline()).toBeNull();

		provisioner.record = { ...readyRecord(new Date(clock.now).toISOString()), status: "booting" };

		expect(makeWatchdog().idleDeadline()).toBeNull();
	});

	test("announces the deadline a touch moved to", () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		const watchdog = makeWatchdog();

		clock.now = base + 5 * MINUTE;
		watchdog.touch(7, "ui");

		expect(hub.deadlines()).toEqual([new Date(base + 25 * MINUTE).toISOString()]);

		// A record the idle window does not cover has no deadline to announce.
		provisioner.record = null;
		watchdog.touch(7, "ui");

		expect(hub.deadlines()).toHaveLength(1);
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
		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(provisioner.terminateCalls).toHaveLength(1);
		expect(provisioner.terminateCalls[0]).toContain("idle");
	});

	test("never tears down while the queue is non-empty", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });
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
		queue.jobs.push(makeJob("tela", "running", "job-running"));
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

		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND, HOST_TEARDOWN_COMMAND]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	// A host teardown that keeps failing never holds the vendor terminate back: the paid instance is terminated anyway, with the reason its containers were not stopped carried beside the reason the record settled with.
	test("terminates at the vendor when the host teardown keeps failing, keeping that failure on the reason", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		for (let i = 0; i < 5; i += 1) {
			ssh.teardownResults.push({ code: 1, stdout: "", stderr: "failed" });
		}
		const watchdog = makeWatchdog(ssh);

		await watchdog.runOnce(base + 21 * MINUTE);

		expect(ssh.execCalls).toHaveLength(5);
		expect(provisioner.terminateCalls).toEqual([`${"idle 21m >= 20m"}; host teardown could not run: exit 1`]);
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
			constants,
			ssh: new FakeTeardownSsh(),
			gate,
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep: clock.sleep,
		});
		expect(watchdog.isTearingDown()).toBe(false);
		await watchdog.runOnce(base + 21 * MINUTE);
		expect(watchdog.isTearingDown()).toBe(false);
		expect(gate.exclusive()).toBe(false);
	});

	test("reports a gate held by another operation as a teardown or restart in progress", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const gate = new TeardownGate();
		expect(gate.acquire()).toBe(true);
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner,
			constants,
			ssh: new FakeTeardownSsh(),
			gate,
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome).toMatchObject({ kind: "busy", reason: "already-tearing-down" });
		expect(provisioner.terminateCalls).toHaveLength(0);
	});

	// A restart holds the gate the idle tick asks its teardown through, so nothing is torn down and the decision says so instead of reporting a teardown that never happened.
	test("reports no teardown when another instance operation holds the gate the idle tick asked through", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const gate = new TeardownGate();
		expect(gate.acquire()).toBe(true);
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner,
			constants,
			ssh: new FakeTeardownSsh(),
			gate,
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		const decision = await watchdog.runOnce(base + 21 * MINUTE);

		expect(decision.action).toBe("none");
		expect(provisioner.terminateCalls).toEqual([]);
		expect(provisioner.failureCalls).toEqual([]);
	});

	test("finishes terminate when work arrives during host teardown and preserves the queued job", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		ssh.teardownResults.push({ code: 1, stdout: "", stderr: "failed" });
		ssh.onExec = () => {
			queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });
		};
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + 21 * MINUTE);

		expect(decision.action).toBe("teardown");
		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND, HOST_TEARDOWN_COMMAND]);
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
		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	// A payload-less instance has no teardown script, so the host teardown asks whether the payload is there instead of failing on a file the instance never received and leaving the vendor instance running behind it.
	test("asks whether the payload is installed before running the host teardown", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		await watchdog.runOnce(base + 21 * MINUTE);

		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND]);
	});

	test("tears down a launching record nothing is driving and keeps the reason on the row", async () => {
		const base = clock.now;
		provisioner.record = { ...readyRecord(new Date(base).toISOString()), status: "launching" };
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("teardown");
		expect(decision.reason).not.toBe("");
		// The reason the tick decided on is the one kept on the row.
		expect(provisioner.failureCalls).toEqual([decision.reason]);
		expect(provisioner.terminateCalls).toEqual([]);
	});

	test("tears down a booting record nothing is driving and keeps the reason on the row", async () => {
		const base = clock.now;
		provisioner.record = { ...readyRecord(new Date(base).toISOString()), status: "booting" };
		const watchdog = makeWatchdog(new FakeTeardownSsh());

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("teardown");
		expect(decision.reason).not.toBe("");
		// The reason the tick decided on is the one kept on the row.
		expect(provisioner.failureCalls).toEqual([decision.reason]);
	});

	// Queued work holds the teardown the orphaned record asked for, so nothing is torn down and the decision says so instead of reporting a teardown that never happened.
	test("reports no teardown when queued work holds the one an orphaned record asked for", async () => {
		const base = clock.now;
		provisioner.record = { ...readyRecord(new Date(base).toISOString()), status: "booting" };
		queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });

		const decision = await makeWatchdog(new FakeTeardownSsh()).runOnce(base + MINUTE);

		expect(decision.action).toBe("none");
		expect(provisioner.failureCalls).toEqual([]);
		expect(provisioner.terminateCalls).toEqual([]);
	});

	test("leaves a booting record alone while the control plane is driving its boot", async () => {
		const base = clock.now;
		provisioner.record = { ...readyRecord(new Date(base).toISOString()), status: "booting" };
		provisioner.bootInFlightValue = true;
		const watchdog = makeWatchdog(new FakeTeardownSsh());

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("none");
		expect(decision.reason).toBe("instance not ready");
		expect(provisioner.failureCalls).toEqual([]);
		expect(provisioner.terminateCalls).toEqual([]);
		// A booting record is not the reconcile's to read: the launch chain owns the payload while it runs.
		expect(provisioner.reconcileCalls).toBe(0);
	});

	test("asks the provisioner to reconcile the payload on a ready instance", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const watchdog = makeWatchdog();

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("none");
		expect(provisioner.reconcileCalls).toBe(1);
		expect(provisioner.terminateCalls).toEqual([]);
	});

	test("leaves the instance alone while a job is running", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.jobs.push(makeJob("tela", "running", "job-running"));
		const watchdog = makeWatchdog();

		await watchdog.runOnce(base + MINUTE);

		expect(provisioner.reconcileCalls).toBe(0);
	});

	test("leaves the instance alone while another instance operation holds the shared gate", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const gate = new TeardownGate();
		expect(gate.acquire()).toBe(true);
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner,
			constants,
			gate,
			ssh: null,
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep: clock.sleep,
		});

		await watchdog.runOnce(base + MINUTE);

		expect(provisioner.reconcileCalls).toBe(0);
		expect(provisioner.terminateCalls).toEqual([]);
	});

	// A payload that cannot be made to land leaves an instance that cannot serve, so the tick stops paying for it and keeps the reason on the row.
	test("tears the instance down when the reconcile abandons the payload", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		// The reconcile's reason is the test's own here, so the case shows the tick keeping it on the decision and on the row; how many deliveries the bound allows is the reconcile's own case.
		const abandonedReason = "the payload never landed in three attempts";
		provisioner.reconcileOutcome = { kind: "abandoned", reason: abandonedReason };
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const decision = await watchdog.runOnce(base + MINUTE);

		expect(decision.action).toBe("teardown");
		expect(decision.reason).toBe(abandonedReason);
		expect(provisioner.failureCalls).toEqual([abandonedReason]);
		expect(provisioner.terminateCalls).toEqual([]);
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
			constants,
			gate: new TeardownGate(),
			ssh,
			logger: new Logger("error", () => {}, null),
			clock: clock.clock,
			sleep,
		});
	}

	test("manual terminate drains a running job before host teardown", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const job = makeJob("tela", "running", "job-running");
		queue.jobs.push(job);
		const ssh = new FakeTeardownSsh();
		let sleeps = 0;
		const sleep = async (ms: number): Promise<void> => {
			sleeps += 1;
			clock.now += ms;
			if (sleeps === 1) queue.settle(job.id, "completed");
		};
		const watchdog = watchdogWithSleep(ssh, sleep);

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome).toEqual({ kind: "terminated" });
		expect(queue.get(job.id)?.status).toBe("completed");
		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(provisioner.terminateCalls).toEqual(["manual terminate"]);
	});

	test("force does not tear down a running job that exceeds the drain timeout", async () => {
		const base = clock.now;
		constants = { ...constants, provision: { ...constants.provision, teardownTimeoutSec: 3 } };
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		const job = makeJob("tela", "running", "job-stuck");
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
		queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });
		const ssh = new FakeTeardownSsh();
		const watchdog = makeWatchdog(ssh);

		const outcome = await watchdog.drainAndTeardown("manual terminate", true);

		expect(outcome).toEqual({ kind: "terminated" });
		expect(ssh.execCalls).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(provisioner.terminateCalls).toHaveLength(1);
	});

	test("auto teardown aborts when work is admitted", async () => {
		const base = clock.now;
		provisioner.record = readyRecord(new Date(base).toISOString());
		activity.global = base;
		queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });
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
			async terminateAndFail(): Promise<void> {},
			bootInFlight: () => false,
			reconcileHostDelivery: async () => ({ kind: "none", reason: "" }),
			markIdle(): void {},
		};
		const watchdog = new IdleWatchdog({
			queue,
			activity,
			hub,
			provisioner: provisionerWithNotFound,
			constants,
			gate: new TeardownGate(),
			ssh: new FakeTeardownSsh(),
			logger: new Logger("error", () => {}, null),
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

		queue.enqueue({ ownerUserId: 1, model: "tela", kind: "op", params: {} });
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
