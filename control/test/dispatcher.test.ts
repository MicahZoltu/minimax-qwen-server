import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { Logger } from "../src/logger.ts";
import { ProvisionError } from "../src/provisioner/instance.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import {
	QueueDispatcher,
	type AdapterRegistry,
	type EventSink,
	type InstanceState,
	type QueuePresenter,
} from "../src/queue/dispatcher.ts";
import {
	AdapterError,
	adapterError,
	collectOutput,
	type OutputRecorder,
	type OutputWriter,
} from "../src/models/support.ts";
import { removeJobOutputs } from "../src/outputs/removal.ts";
import { createStagedInputDiscarder, type StagedInputDiscard } from "../src/staged-inputs.ts";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	Admission,
	AdmissionResult,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobPatch,
	JobStatus,
	ModelAdapter,
	ModelId,
	NonTerminalJobStatus,
	OutputRef,
	QueueStore,
	SseEvent,
} from "../src/types.ts";
import { FakeFileAccess, defineFetch, makeInstanceRecord } from "./fakes.ts";

const throwingFetch = defineFetch(async () => {
	throw new Error("network is not available in dispatcher tests");
});

interface RunTracker {
	active: number;
	maxActive: number;
	events: string[];
	preflights: string[];
	releases: string[];
}

interface ScriptedOptions {
	preflightError?: unknown;
	submitError?: unknown;
	pollError?: unknown;
	collectError?: unknown;
	onResume?: (job: Job) => void;
}

class ScriptedAdapter implements ModelAdapter {
	readonly model: ModelId;
	private readonly tracker: RunTracker;
	private readonly plan: Map<string, JobStatus[]>;
	private readonly options: ScriptedOptions;

	constructor(
		model: ModelId,
		tracker: RunTracker,
		plan: Map<string, JobStatus[]>,
		options: ScriptedOptions = {},
	) {
		this.model = model;
		this.tracker = tracker;
		this.plan = plan;
		this.options = options;
	}

	async preflight(): Promise<void> {
		if (this.options.preflightError !== undefined) throw this.options.preflightError;
		this.tracker.preflights.push(this.model);
	}

	async submit(job: Job, _ctx: AdapterContext): Promise<AdapterHandle> {
		if (this.options.submitError !== undefined) throw this.options.submitError;
		this.tracker.active += 1;
		this.tracker.maxActive = Math.max(this.tracker.maxActive, this.tracker.active);
		this.tracker.events.push(`submit:${job.id}`);
		return { jobId: job.id, model: this.model, remoteId: `remote-${job.id}` };
	}

	resume(job: Job, _ctx: AdapterContext): AdapterHandle | null {
		if (job.remoteId === null) return null;
		this.options.onResume?.(job);
		this.tracker.active += 1;
		this.tracker.maxActive = Math.max(this.tracker.maxActive, this.tracker.active);
		this.tracker.events.push(`resume:${job.id}`);
		return { jobId: job.id, model: this.model, remoteId: job.remoteId };
	}

	release(handle: AdapterHandle): void {
		this.tracker.releases.push(handle.jobId);
	}

	async poll(handle: AdapterHandle): Promise<AdapterProgress> {
		if (this.options.pollError !== undefined) throw this.options.pollError;
		const plan = this.plan.get(handle.jobId) ?? [];
		const status = plan.shift() ?? "completed";
		return { status, current: null, total: null, step: status };
	}

	async cancel(): Promise<void> {}

	async collect(handle: AdapterHandle): Promise<OutputRef[]> {
		if (this.options.collectError !== undefined) throw this.options.collectError;
		this.tracker.active -= 1;
		this.tracker.events.push(`collect:${handle.jobId}`);
		return [
			{
				id: 1,
				jobId: handle.jobId,
				ownerUserId: 1,
				model: this.model,
				filename: "out.png",
				mime: "image/png",
				sizeBytes: 1,
				state: "available",
				localPath: `${OUTPUTS_DIR}/out.png`,
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		];
	}
}

class FakeAdmission implements Admission {
	result: AdmissionResult = { ok: true };
	calls = 0;
	onAdmit: (() => void) | null = null;
	async admit(_job: Job): Promise<AdmissionResult> {
		this.calls += 1;
		this.onAdmit?.();
		return this.result;
	}
}

class FakeInstance implements InstanceState {
	value: InstanceStatus | "absent" = "ready";
	exclusiveFlag = false;
	provisionCalls = 0;
	ensureError: unknown = null;
	ensureStatus: InstanceStatus = "ready";
	// The default record carries a uuid, which the provisioner answers from its pending error record without launching again, so a test that needs a fresh launch from a settled error record hands the fake the whole record here.
	ensureRecord: InstanceRecord | null = null;
	status(): InstanceStatus | "absent" {
		return this.value;
	}
	exclusive(): boolean {
		return this.exclusiveFlag;
	}
	// The provisioning path leaves the record at the status it returns, so the next tick reads the record the fake instance now holds.
	async ensureInstance(): Promise<InstanceRecord> {
		this.provisionCalls += 1;
		if (this.ensureError !== null) throw this.ensureError;
		const record = this.ensureRecord ?? makeInstanceRecord({ status: this.ensureStatus });
		this.value = record.status;
		return record;
	}
}

class FakeHub implements EventSink {
	events: SseEvent[] = [];
	emit(event: SseEvent): void {
		this.events.push(event);
	}
	types(): string[] {
		return this.events.map((event) => event.type);
	}
}

const OUTPUTS_DIR = "/tmp/control-test/outputs";

let db: Store;
let store: DbQueueStore;
let userId: number;
let tracker: RunTracker;
let admission: FakeAdmission;
let instance: FakeInstance;
let hub: FakeHub;
let files: FakeFileAccess;

function makeDispatcher(
	adapters: AdapterRegistry,
	options: {
		config?: Record<string, unknown>;
		clock?: () => number;
		store?: QueueStore;
		discardStaged?: (job: Job) => Promise<StagedInputDiscard>;
		discardOutputs?: (jobId: string) => Promise<void>;
		logger?: Logger;
	} = {},
): QueueDispatcher {
	const queueStore = options.store ?? store;
	const logger = options.logger ?? new Logger("error", () => {}, null);
	return new QueueDispatcher({
		store: queueStore,
		admission,
		adapters,
		instance,
		hub,
		presenter: presenterFor(queueStore),
		logger,
		fetch: throwingFetch,
		clock: options.clock ?? (() => Date.now()),
		discardStaged: options.discardStaged ?? (async () => ({ kind: "discarded" as const })),
		discardOutputs:
			options.discardOutputs ??
			((jobId) => removeJobOutputs({ store: db, files, outputsDir: OUTPUTS_DIR, logger }, jobId)),
		outputsDir: OUTPUTS_DIR,
		config: { pollIntervalMs: 1_000_000, backoffBaseMs: 0, ...options.config },
	});
}

function enqueue(model: ModelId, kind = "op"): string {
	return store.enqueue({ ownerUserId: userId, model, kind, params: {} }).id;
}

function presenterFor(queueStore: QueueStore): QueuePresenter {
	return {
		queue: () =>
			queueStore.list().map((job) => ({
				...job,
				owner: queueStore.username(job.ownerUserId),
				tag: typeof job.params.tag === "string" ? job.params.tag : null,
				outputs: [],
			})),
	};
}

async function until(predicate: () => boolean, max = 200): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("condition not met");
}

async function drain(dispatcher: QueueDispatcher, max = 50): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (!dispatcher.isBusy() && store.depth() === 0) return;
		await dispatcher.pump();
	}
}

beforeEach(() => {
	db = Store.open(":memory:");
	userId = db.createUser({ username: "alice", passwordHash: "h" }).id;
	store = new DbQueueStore(db);
	tracker = { active: 0, maxActive: 0, events: [], preflights: [], releases: [] };
	admission = new FakeAdmission();
	instance = new FakeInstance();
	hub = new FakeHub();
	files = new FakeFileAccess();
});

afterEach(() => {
	db.close();
});

describe("dispatcher state machine", () => {
	test("runs queued jobs in order with global concurrency 1", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		const b = enqueue("tela");
		plan.set(a, ["running", "completed"]);
		plan.set(b, ["completed"]);

		await drain(dispatcher);
		expect(store.get(a)?.status).toBe("completed");
		expect(store.get(b)?.status).toBe("completed");
		expect(tracker.maxActive).toBe(1);
		expect(tracker.events).toEqual([`submit:${a}`, `collect:${a}`, `submit:${b}`, `collect:${b}`]);
		expect(tracker.preflights).toEqual(["tela"]);
	});

	test("hands the settled job to staged-input cleanup when a job completes or fails", async () => {
		const discarded: string[] = [];
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ discardStaged: async (job) => {
				discarded.push(`${job.id}:${job.status}`);
				return { kind: "discarded" as const };
			} },
		);
		const completed = enqueue("tela");
		const failed = enqueue("tela");
		plan.set(completed, ["completed"]);
		plan.set(failed, ["failed"]);

		await drain(dispatcher);
		expect(store.get(completed)?.status).toBe("completed");
		expect(store.get(failed)?.status).toBe("failed");
		expect(discarded).toEqual([`${completed}:completed`, `${failed}:failed`]);
	});

	test("leaves a job queued and backs off when admission refuses", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		admission.result = { ok: false, reason: "vram", detail: "GPU hot" };

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("queued");
		expect(tracker.events).toEqual([]);
		const phase = dispatcher.currentPhase();
		expect(phase.phase).toBe("admission_wait");
		expect(hub.events.some((e) => e.type === "admission" && e.ok === false)).toBe(true);

		admission.result = { ok: true };
		await drain(dispatcher);
		expect(store.get(a)?.status).toBe("completed");
	});

	test("redacts the admission detail a host message echoed before the browser notice carries it", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		admission.result = {
			ok: false,
			reason: "gpu-probe-failed",
			detail: "nvidia-smi failed: token=guard-stderr-token",
		};

		await dispatcher.pump();

		const event = hub.events.find((entry) => entry.type === "admission" && entry.ok === false);
		if (event === undefined || event.type !== "admission") throw new Error("expected an admission event");
		expect(event.detail).toContain("nvidia-smi failed");
		expect(event.detail).toContain("token=[redacted]");
		expect(event.detail).not.toContain("guard-stderr-token");
	});

	test("does not claim a job when the exclusive gate is acquired during admission", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		admission.onAdmit = () => {
			instance.exclusiveFlag = true;
		};

		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("queued");
		expect(tracker.events).toEqual([]);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("does not claim a job when the instance leaves ready during admission", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		admission.onAdmit = () => {
			instance.value = "booting";
		};

		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("queued");
		expect(tracker.events).toEqual([]);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("grows the admission backoff exponentially and re-admits after it elapses", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("tela");
		admission.result = { ok: false, reason: "vram", detail: "hot" };

		await dispatcher.pump();
		const first = dispatcher.currentPhase();
		expect(first.phase).toBe("admission_wait");
		if (first.phase === "admission_wait") expect(Date.parse(first.retryAt) - now).toBe(1000);

		await dispatcher.pump();
		expect(admission.calls).toBe(1);

		now += 1000;
		await dispatcher.pump();
		expect(admission.calls).toBe(2);
		const second = dispatcher.currentPhase();
		if (second.phase === "admission_wait") expect(Date.parse(second.retryAt) - now).toBe(2000);

		admission.result = { ok: true };
		now += 2000;
		await drain(dispatcher);
		expect(store.depth()).toBe(0);
	});

	test("requests provisioning when admission reports instance-down", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		admission.result = { ok: false, reason: "instance-down", detail: "gone" };
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(tracker.events).toEqual([]);
	});

	test("does not dispatch until the instance is ready", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		instance.value = "tearing-down";
		await dispatcher.pump();
		expect(tracker.events).toEqual([]);
		expect(store.depth()).toBe(1);
		expect(admission.calls).toBe(0);
		expect(instance.provisionCalls).toBe(0);

		instance.value = "absent";
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
	});

	test("leaves a launching record to the launch already in flight", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		instance.value = "launching";
		await dispatcher.pump();
		expect(tracker.events).toEqual([]);
		expect(store.depth()).toBe(1);
		expect(admission.calls).toBe(0);
		expect(instance.provisionCalls).toBe(0);
		expect(dispatcher.currentPhase().phase).toBe("idle");

		instance.value = "error";
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
	});

	test("drives a stale booting record to ready when a job is queued", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["completed"]);
		instance.value = "booting";

		await drain(dispatcher);

		expect(instance.provisionCalls).toBe(1);
		expect(tracker.events).toEqual([`submit:${a}`, `collect:${a}`]);
		expect(store.get(a)?.status).toBe("completed");
	});

	test("pauses admission while an exclusive lifecycle op runs", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		instance.exclusiveFlag = true;
		await dispatcher.pump();
		expect(admission.calls).toBe(0);
		expect(tracker.events).toEqual([]);
	});

	test("cancel cooperatively aborts the in-flight job", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["running", "running", "running"]);
		await dispatcher.pump();
		expect(dispatcher.isBusy()).toBe(true);
		expect(dispatcher.cancel(a)).toBe("stopping");
		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("cancelled");
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("emits queue and job events through the hub", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		await drain(dispatcher);
		expect(hub.types()).toContain("admission");
		expect(hub.types()).toContain("job.updated");
		expect(hub.types()).toContain("queue.updated");
		expect(hub.types()).toContain("output.updated");
	});
});

describe("dispatcher resumability", () => {
	test("does not auto-retry interrupted jobs unless configured", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();
		instance.value = "booting";

		dispatcher.start();
		dispatcher.stop();
		expect(store.get(a)?.status).toBe("interrupted");
		expect(store.get(a)?.attempt).toBe(0);
	});

	test("leaves interrupted jobs alone when the instance is not ready", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();
		instance.value = "booting";

		dispatcher.start();
		dispatcher.stop();
		expect(store.get(a)?.status).toBe("interrupted");
		expect(store.get(a)?.attempt).toBe(0);
	});

	test("re-enters await for a live remote handle on a ready instance", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();
		plan.set(a, ["completed"]);

		expect(await dispatcher.resumeInterruptedJobs()).toBe(1);
		await drain(dispatcher);
		expect(store.get(a)?.status).toBe("completed");
		expect(tracker.events).toEqual([`resume:${a}`, `collect:${a}`]);
	});

	test("settles an interrupted job the client deleted instead of resuming it", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();
		db.updateJob(a, { deletedAt: "2026-01-02T00:00:00.000Z" });
		plan.set(a, ["completed"]);

		expect(await dispatcher.resumeInterruptedJobs()).toBe(1);

		expect(store.get(a)?.status).toBe("cancelled");
		expect(tracker.events).toEqual([]);
	});

	test("requeues an interrupted job with no remote handle on a ready instance", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("tela");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();

		expect(await dispatcher.resumeInterruptedJobs()).toBe(1);
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
	});

	test("skips an interrupted job the client deletes while an earlier job's cleanup awaits", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const a = enqueue("tela");
		const b = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		store.setStatus(b, "running", { remoteId: "remote-b" });
		db.markRunningJobsInterrupted();
		// A row the delete left reading interrupted is the first job the loop acts on, which is what gives the later delete its window.
		db.updateJob(a, { deletedAt: "2026-01-02T00:00:00.000Z" });
		plan.set(b, ["completed"]);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				config: { resumeInterrupted: true },
				discardStaged: async (job) => {
					// The delete of the later job lands while this cleanup awaits, which is the window the list of interrupted jobs is stale for.
					if (job.id === a) db.markJobDeleted(b);
					return { kind: "discarded" as const };
				},
			},
		);

		await dispatcher.resumeInterruptedJobs();

		expect(dispatcher.isBusy()).toBe(false);
		expect(tracker.events).toEqual([]);
		expect(store.get(b)?.status).toBe("cancelled");
		expect(store.get(b)?.deletedAt).not.toBeNull();
	});

	test("resumes interrupted jobs once when start boots with a ready instance", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const discarded: string[] = [];
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				config: { resumeInterrupted: true },
				discardStaged: async (job) => {
					discarded.push(job.id);
					return { kind: "discarded" as const };
				},
			},
		);
		const requeued = enqueue("tela");
		store.setStatus(requeued, "running");
		const deleted = enqueue("tela");
		store.setStatus(deleted, "running", { remoteId: "remote-deleted" });
		db.markRunningJobsInterrupted();
		db.updateJob(deleted, { deletedAt: "2026-01-02T00:00:00.000Z" });
		admission.result = { ok: false, reason: "vram", detail: "hold" };

		dispatcher.start();
		await until(() => discarded.includes(deleted) && store.get(requeued)?.status !== "interrupted");
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		dispatcher.stop();

		expect(discarded.filter((id) => id === deleted)).toHaveLength(1);
		expect(
			hub.events.filter((event) => event.type === "job.updated" && event.jobId === deleted),
		).toHaveLength(1);
		expect(store.get(deleted)?.status).toBe("cancelled");
	});

	test("publishes no run and releases the handle when the guarded resume write is refused", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			// The row leaves interrupted while the adapter re-establishes its handle, which is the window the guarded write closes.
			onResume: (job) => {
				db.markJobDeleted(job.id);
			},
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();

		expect(await dispatcher.resumeInterruptedJobs()).toBe(0);

		expect(dispatcher.isBusy()).toBe(false);
		expect(tracker.releases).toEqual([a]);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.attempt).toBe(0);
	});
});

describe("dispatcher retry classification", () => {
	test("returns a retryable submit failure to queued with attempt and backoff", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		const a = enqueue("tela");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
		expect(store.get(a)?.remoteId).toBeNull();
		const phase = dispatcher.currentPhase();
		expect(phase.phase).toBe("admission_wait");
		if (phase.phase === "admission_wait") {
			expect(phase.reason).toBe("submit");
			expect(Date.parse(phase.retryAt) - now).toBe(1000);
		}

		await dispatcher.pump();
		expect(store.get(a)?.attempt).toBe(1);

		now += 1000;
		await dispatcher.pump();
		expect(store.get(a)?.attempt).toBe(2);
		expect(dispatcher.currentPhase().phase).toBe("admission_wait");
	});

	test("fails a job at the attempt cap instead of retrying forever", async () => {
		let now = 1_000_000;
		const lines: string[] = [];
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				clock: () => now,
				config: { backoffBaseMs: 1000, backoffMaxMs: 8000, maxAttempts: 2 },
				logger: new Logger("debug", (line) => lines.push(line), null),
			},
		);
		const a = enqueue("tela");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
		expect(lines.filter((line) => line.includes("job did not complete"))).toHaveLength(0);

		now += 1000;
		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.attempt).toBe(2);
		expect(store.get(a)?.error).toContain("service unavailable");
		// A job the attempt cap settles is terminal, so it gets the same terminal log line a completion or a cancel gets.
		const terminal = lines.filter((line) => line.includes("job did not complete"));
		expect(terminal).toHaveLength(1);
		expect(terminal[0]).toContain(a);
	});

	test("fails a terminal submit failure", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new AdapterError("bad parameters", { status: 422, retryable: false }),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toBe("bad parameters");
	});

	test("redacts a secret-shaped job error before persisting and emitting it", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new AdapterError("upstream rejected token=job-secret", {
				status: 422,
				retryable: false,
			}),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await dispatcher.pump();

		const job = store.get(a);
		expect(job?.status).toBe("failed");
		expect(job?.error).not.toContain("job-secret");
		expect(job?.error).toContain("[redacted]");
		const event = hub.events
			.filter((entry): entry is Extract<SseEvent, { type: "job.updated" }> => entry.type === "job.updated")
			.at(-1);
		expect(event?.error).not.toContain("job-secret");
		expect(event?.error).toContain("[redacted]");
	});

	test("redacts a secret-shaped error before requeueing the job", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new AdapterError("upstream rejected token=job-secret", {
				status: 503,
				retryable: true,
			}),
		});
		const dispatcher = makeDispatcher({ get: () => adapter }, { config: { maxAttempts: 2 } });
		const a = enqueue("tela");

		await dispatcher.pump();

		const job = store.get(a);
		expect(job?.status).toBe("queued");
		expect(job?.error).not.toContain("job-secret");
		expect(job?.error).toContain("[redacted]");
	});

	test("a terminal failure spends the attempt budget and releases the job's staged inputs", async () => {
		const files = new FakeFileAccess();
		const inputsRoot = "/tmp/control-test/inputs";
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new AdapterError("bad parameters", { status: 422, retryable: false }),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				config: { maxAttempts: 3 },
				discardStaged: createStagedInputDiscarder(files, inputsRoot, db),
			},
		);
		const job = store.enqueue({
			ownerUserId: userId,
			model: "tela",
			kind: "op",
			params: {
				request: { prompt: "a fox" },
				inputs: [
					{ index: 0, ref: "ref-a", mime: "image/png", target: "first_frame", ownerUserId: userId },
				],
			},
		});
		files.files.set(`${inputsRoot}/ref-a`, new Uint8Array([1]));

		await dispatcher.pump();

		expect(store.get(job.id)?.status).toBe("failed");
		expect(store.get(job.id)?.attempt).toBe(3);
		expect(files.files.has(`${inputsRoot}/ref-a`)).toBe(false);
		expect(store.get(job.id)?.params.inputs).toBeUndefined();
		expect(store.get(job.id)?.params.request).toEqual({ prompt: "a fox" });
	});

	test("finalizes and propagates a non-adapter programming error from preflight", async () => {
		const options: ScriptedOptions = { preflightError: new TypeError("preflight bug") };
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), options);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const failed = enqueue("tela");
		const next = enqueue("tela");

		await expect(dispatcher.pump()).rejects.toThrow("preflight bug");
		expect(store.get(failed)?.status).toBe("failed");
		expect(store.get(failed)?.error).toContain("unexpected adapter error: preflight bug");
		expect(tracker.releases.filter((id) => id === failed)).toHaveLength(1);
		expect(store.list({ status: "running" })).toHaveLength(0);
		expect(dispatcher.isBusy()).toBe(false);

		options.preflightError = undefined;
		await drain(dispatcher);
		expect(store.get(next)?.status).toBe("completed");
		expect(store.list({ status: "running" })).toHaveLength(0);
	});

	test("finalizes and propagates a non-adapter programming error from submit", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new TypeError("submit bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await expect(dispatcher.pump()).rejects.toThrow("submit bug");
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toContain("unexpected adapter error: submit bug");
		expect(tracker.releases.filter((id) => id === a)).toHaveLength(1);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("finalizes and propagates a non-adapter programming error from poll", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			pollError: new TypeError("poll bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await expect(dispatcher.pump()).rejects.toThrow("poll bug");
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toContain("unexpected adapter error: poll bug");
		expect(tracker.releases.filter((id) => id === a)).toHaveLength(1);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("finalizes and propagates a non-adapter programming error from collect", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan, {
			collectError: new TypeError("collect bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["completed"]);

		await expect(dispatcher.pump()).rejects.toThrow("collect bug");
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toContain("unexpected adapter error: collect bug");
		expect(tracker.releases.filter((id) => id === a)).toHaveLength(1);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("can continue with the next job after an unexpected adapter error", async () => {
		const plan = new Map<string, JobStatus[]>();
		const options: ScriptedOptions = { pollError: new TypeError("poll bug") };
		const adapter = new ScriptedAdapter("tela", tracker, plan, options);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const failed = enqueue("tela");
		const next = enqueue("tela");
		plan.set(next, ["completed"]);

		await expect(dispatcher.pump()).rejects.toThrow("poll bug");
		expect(store.get(failed)?.status).toBe("failed");
		expect(store.list({ status: "running" })).toHaveLength(0);

		options.pollError = undefined;
		await drain(dispatcher);
		expect(store.get(next)?.status).toBe("completed");
		expect(store.list({ status: "running" })).toHaveLength(0);
	});

	test("claims the head transactionally through claimNext", async () => {
		class CountingStore extends DbQueueStore {
			claims = 0;
			override claimNext(): Job | null {
				this.claims += 1;
				return super.claimNext();
			}
		}
		const counting = new CountingStore(db);
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter }, { store: counting });
		enqueue("tela");

		await drain(dispatcher);
		expect(counting.claims).toBe(1);
	});
});

describe("dispatcher failure backoff and cleanup", () => {
	test("backs off on a terminal provisioning failure instead of polling the API", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("tela");
		instance.value = "absent";
		instance.ensureError = new ProvisionError("transport", "payment required", {
			retryable: false,
		});

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(dispatcher.currentPhase().phase).toBe("admission_wait");

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);

		now += 1000;
		instance.ensureError = null;
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(2);
	});

	test("rethrows a non-provision programming error from ensureInstance", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("tela");
		instance.value = "absent";
		instance.ensureError = new Error("unexpected bug");

		await expect(dispatcher.pump()).rejects.toThrow("unexpected bug");
	});

	test("backs off when provisioning returns an error record", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("tela");
		instance.value = "absent";
		instance.ensureStatus = "error";

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(dispatcher.currentPhase().phase).toBe("admission_wait");

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
	});

	test("launches again from a settled error record once the backoff elapses", async () => {
		let now = 1_000_000;
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		const job = enqueue("tela");
		plan.set(job, ["completed"]);
		instance.value = "absent";
		// A launch Massed refuses before it hands out a uuid settles the blank record in error, so the settled record carries no uuid, no name, and no address.
		instance.ensureRecord = makeInstanceRecord({
			uuid: "",
			name: "",
			productName: "",
			region: "",
			imageId: 0,
			ip: null,
			sshUser: null,
			status: "error",
			osBooted: false,
			active: false,
			priceCentsPerHour: null,
			launchedAt: null,
			readyAt: null,
			lastError: "no capacity",
		});

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(dispatcher.currentPhase().phase).toBe("admission_wait");

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);

		now += 1000;
		instance.ensureRecord = null;
		instance.ensureStatus = "ready";
		await drain(dispatcher);
		expect(instance.provisionCalls).toBe(2);
		expect(store.get(job)?.status).toBe("completed");
	});

	test("arms no backoff when the guarded retry write is refused", async () => {
		let now = 1_000_000;
		let refuseRetry = true;
		class RefusingStore extends DbQueueStore {
			override setStatus(id: string, status: NonTerminalJobStatus, patch: JobPatch = {}): boolean {
				if (refuseRetry) return false;
				return super.setStatus(id, status, patch);
			}
		}
		const options: ScriptedOptions = { submitError: adapterError("service unavailable", 503) };
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), options);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				store: new RefusingStore(db),
				clock: () => now,
				config: { backoffBaseMs: 1000, backoffMaxMs: 8000 },
			},
		);
		enqueue("tela");

		await dispatcher.pump();

		expect(dispatcher.isBusy()).toBe(false);
		expect(admission.calls).toBe(1);

		// The refused retry armed no backoff, so the next queued job is admitted on the following tick without the clock advancing.
		refuseRetry = false;
		options.submitError = undefined;
		const next = enqueue("tela");
		await dispatcher.pump();

		expect(admission.calls).toBe(2);
		expect(store.get(next)?.status).toBe("completed");
	});

	test("releases the adapter session after a terminal state", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["completed"]);

		await drain(dispatcher);
		expect(tracker.releases).toContain(a);
	});

	test("clears preflight state on instance relaunch", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["completed"]);
		await drain(dispatcher);
		expect(tracker.preflights).toEqual(["tela"]);

		instance.value = "absent";
		await dispatcher.pump();
		instance.value = "ready";
		const b = enqueue("tela");
		plan.set(b, ["completed"]);
		await drain(dispatcher);
		expect(tracker.preflights).toEqual(["tela", "tela"]);
	});

	test("resolves usernames in queue and output events", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");
		plan.set(a, ["completed"]);

		await drain(dispatcher);
		const queueEvent = hub.events
			.filter((event): event is Extract<SseEvent, { type: "queue.updated" }> => event.type === "queue.updated")
			.at(-1);
		expect(queueEvent?.jobs.some((job) => job.id === a && job.owner === "alice")).toBe(true);
		const outputEvent = hub.events.find((event) => event.type === "output.updated");
		expect(outputEvent?.type === "output.updated" && outputEvent.output.owner).toBe("alice");
		// The stream carries no stored path, so the event never reveals where the collected file lives.
		expect(outputEvent?.type === "output.updated" && "localPath" in outputEvent.output).toBe(false);
	});
});

describe("dispatcher cancellation", () => {
	test("cancels a job while submit is still in flight", async () => {
		class BlockingAdapter implements ModelAdapter {
			readonly model: ModelId = "tela";
			started = false;
			aborted = false;
			async preflight(): Promise<void> {}
			async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
				this.started = true;
				await new Promise<void>((_resolve, reject) => {
					ctx.signal.addEventListener(
						"abort",
						() => {
							this.aborted = true;
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
				return { jobId: job.id, model: "tela", remoteId: null };
			}
			async poll(): Promise<AdapterProgress> {
				return { status: "running", current: null, total: null, step: null };
			}
			async cancel(): Promise<void> {}
			async collect(): Promise<OutputRef[]> {
				return [];
			}
		}
		const adapter = new BlockingAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		const pump = dispatcher.pump();
		await until(() => adapter.started);
		expect(dispatcher.isBusy()).toBe(true);
		expect(dispatcher.cancel(a)).toBe("stopping");
		await pump;
		expect(adapter.aborted).toBe(true);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("stops the run when a delete lands while submit is in flight", async () => {
		const adapter = new RacingSubmitAdapter((job) => {
			db.markJobDeleted(job.id);
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await dispatcher.pump();

		expect(adapter.calls).toEqual([`cancel:${a}`]);
		expect(adapter.released).toEqual([a]);
		expect(dispatcher.isBusy()).toBe(false);
		expect(dispatcher.currentPhase().phase).toBe("idle");
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.deletedAt).not.toBeNull();
		// The refused write never stamped the engine handle on the row, so the deleted job carries no remote id.
		expect(store.get(a)?.remoteId).toBeNull();
		expect(db.listOutputs({ jobId: a })).toEqual([]);
	});

	test("stops the run when a cancel settles the row while submit is in flight", async () => {
		const adapter = new RacingSubmitAdapter((job) => {
			store.settle(job.id, "cancelled", { error: null, finishedAt: "2026-01-02T00:00:00.000Z" });
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await dispatcher.pump();

		expect(adapter.calls).toEqual([`cancel:${a}`]);
		expect(adapter.released).toEqual([a]);
		expect(dispatcher.isBusy()).toBe(false);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.finishedAt).toBe("2026-01-02T00:00:00.000Z");
		expect(store.get(a)?.remoteId).toBeNull();
		expect(db.listOutputs({ jobId: a })).toEqual([]);
	});

	test("issues the engine cancel before releasing the handle without waiting for the engine", async () => {
		const calls: string[] = [];
		class DelayedCancelAdapter implements ModelAdapter {
			readonly model: ModelId = "tela";
			finishCancel: (() => void) | null = null;
			async preflight(): Promise<void> {}
			async submit(job: Job): Promise<AdapterHandle> {
				db.markJobDeleted(job.id);
				return { jobId: job.id, model: "tela", remoteId: `remote-${job.id}` };
			}
			async poll(): Promise<AdapterProgress> {
				return { status: "completed", current: null, total: null, step: null };
			}
			async cancel(handle: AdapterHandle): Promise<void> {
				calls.push(`cancel:${handle.jobId}`);
				await new Promise<void>((resolve) => {
					this.finishCancel = resolve;
				});
				calls.push(`cancelled:${handle.jobId}`);
			}
			async collect(): Promise<OutputRef[]> {
				return [];
			}
			release(handle: AdapterHandle): void {
				calls.push(`release:${handle.jobId}`);
			}
		}
		const adapter = new DelayedCancelAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		await dispatcher.pump();

		expect(calls).toEqual([`cancel:${a}`, `release:${a}`]);
		expect(dispatcher.isBusy()).toBe(false);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.deletedAt).not.toBeNull();
		if (adapter.finishCancel === null) throw new Error("expected the engine cancel to be issued");
		adapter.finishCancel();
		await until(() => calls.includes(`cancelled:${a}`));
		expect(calls).toEqual([`cancel:${a}`, `release:${a}`, `cancelled:${a}`]);
	});

	test("cancels a job while its preflight health probe is still running", async () => {
		class PreflightAdapter implements ModelAdapter {
			readonly model: ModelId = "tela";
			preflighting = false;
			submitted = false;
			private releasePreflight: (() => void) | null = null;
			async preflight(): Promise<void> {
				this.preflighting = true;
				await new Promise<void>((resolve) => {
					this.releasePreflight = resolve;
				});
			}
			async submit(job: Job): Promise<AdapterHandle> {
				this.submitted = true;
				return { jobId: job.id, model: "tela", remoteId: `remote-${job.id}` };
			}
			async poll(): Promise<AdapterProgress> {
				return { status: "running", current: null, total: null, step: null };
			}
			async cancel(): Promise<void> {}
			async collect(): Promise<OutputRef[]> {
				return [];
			}
			finishPreflight(): void {
				this.releasePreflight?.();
			}
		}
		const adapter = new PreflightAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		const pump = dispatcher.pump();
		await until(() => adapter.preflighting);
		expect(store.get(a)?.status).toBe("running");
		expect(dispatcher.isBusy()).toBe(true);
		expect(dispatcher.cancel(a)).toBe("stopping");
		adapter.finishPreflight();
		await pump;

		expect(adapter.submitted).toBe(false);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("reports whether a cancel is stopping a run, cancelling the job, or already finished", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const queued = enqueue("tela");
		expect(dispatcher.cancel(queued)).toBe("cancelled");
		expect(store.get(queued)?.status).toBe("cancelled");
		expect(dispatcher.cancel(queued)).toBe("finished");

		const unowned = enqueue("tela");
		store.setStatus(unowned, "running");
		expect(dispatcher.cancel(unowned)).toBe("cancelled");
		expect(store.get(unowned)?.status).toBe("cancelled");

		const completed = enqueue("tela");
		store.settle(completed, "completed", { finishedAt: "2026-01-02T00:00:00.000Z" });
		expect(dispatcher.cancel(completed)).toBe("finished");
	});

	test("marks an abort that lands during an in-flight poll as cancelled", async () => {
		class PollingAdapter implements ModelAdapter {
			readonly model: ModelId = "tela";
			private signal: AbortSignal | null = null;
			polling = false;
			async preflight(): Promise<void> {}
			async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
				this.signal = ctx.signal;
				return { jobId: job.id, model: "tela", remoteId: "remote" };
			}
			async poll(): Promise<AdapterProgress> {
				this.polling = true;
				await new Promise<void>((_resolve, reject) => {
					this.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
				});
				return { status: "running", current: null, total: null, step: null };
			}
			async cancel(): Promise<void> {}
			async collect(): Promise<OutputRef[]> {
				return [];
			}
		}
		const adapter = new PollingAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		const pump = dispatcher.pump();
		await until(() => adapter.polling);
		dispatcher.cancel(a);
		await pump;
		expect(store.get(a)?.status).toBe("cancelled");
	});
});

// A submit whose row another writer finalizes while the engine request is in flight, so the guarded write that publishes the run is refused; the adapter records every call it is asked for afterwards.
class RacingSubmitAdapter implements ModelAdapter {
	readonly model: ModelId = "tela";
	readonly calls: string[] = [];
	readonly released: string[] = [];
	private readonly race: (job: Job) => void;

	constructor(race: (job: Job) => void) {
		this.race = race;
	}

	async preflight(): Promise<void> {}

	async submit(job: Job): Promise<AdapterHandle> {
		this.race(job);
		return { jobId: job.id, model: "tela", remoteId: `remote-${job.id}` };
	}

	async poll(): Promise<AdapterProgress> {
		this.calls.push("poll");
		return { status: "completed", current: null, total: null, step: null };
	}

	async cancel(handle: AdapterHandle): Promise<void> {
		this.calls.push(`cancel:${handle.jobId}`);
	}

	async collect(): Promise<OutputRef[]> {
		this.calls.push("collect");
		return [];
	}

	release(handle: AdapterHandle): void {
		this.released.push(handle.jobId);
	}
}

// An adapter whose download stays open until the test releases it and then records its output the way the real adapter does, so a cancel or delete landing mid-download leaves a row and a file behind.
class RecordingCollectAdapter implements ModelAdapter {
	readonly model: ModelId = "tela";
	collecting = false;
	readonly recorded: OutputRef[] = [];
	private resumeCollect: (() => void) | null = null;
	private job: Job | null = null;
	private ctx: AdapterContext | null = null;

	constructor(
		private readonly recorder: OutputRecorder,
		private readonly writeOutput: OutputWriter,
	) {}

	async preflight(): Promise<void> {}

	async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
		this.job = job;
		this.ctx = ctx;
		return { jobId: job.id, model: "tela", remoteId: `remote-${job.id}` };
	}

	async poll(): Promise<AdapterProgress> {
		return { status: "completed", current: 100, total: 100, step: "completed" };
	}

	async cancel(): Promise<void> {}

	async collect(): Promise<OutputRef[]> {
		this.collecting = true;
		await new Promise<void>((resolve) => {
			this.resumeCollect = resolve;
		});
		const job = this.job;
		const ctx = this.ctx;
		if (job === null || ctx === null) throw new Error("collect ran before submit");
		const output = await collectOutput(
			{ recorder: this.recorder, writeOutput: this.writeOutput, logger: { warn: () => {} } },
			ctx,
			job,
			{ filename: `${job.id}.mp4`, mime: "video/mp4", bytes: new Uint8Array([1, 2, 3]) },
		);
		this.recorded.push(output);
		return [output];
	}

	finishCollect(): void {
		this.resumeCollect?.();
	}
}

function recordingAdapter(): RecordingCollectAdapter {
	return new RecordingCollectAdapter(
		{ record: (input) => db.upsertOutput(input) },
		async (dir, filename, bytes) => {
			const path = join(dir, filename);
			const written = await files.writeFile(path, bytes);
			return written.kind === "ok" ? { kind: "written" as const, path } : written;
		},
	);
}

describe("dispatcher terminal ownership", () => {
	test("removes the output a cancel lands on while its bytes download", async () => {
		const adapter = recordingAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		const pump = dispatcher.pump();
		await until(() => adapter.collecting);
		expect(dispatcher.cancel(a)).toBe("stopping");
		adapter.finishCollect();
		await pump;

		expect(adapter.recorded).toHaveLength(1);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.outputId).toBeNull();
		expect(db.listOutputs({ jobId: a })).toHaveLength(0);
		expect(files.exists(join(OUTPUTS_DIR, `${a}.mp4`))).toBe(false);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("removes the output a delete lands on while its bytes download", async () => {
		const adapter = recordingAdapter();
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("tela");

		const pump = dispatcher.pump();
		await until(() => adapter.collecting);
		if (db.markJobDeleted(a) === null) throw new Error("expected the enqueued job");
		adapter.finishCollect();
		await pump;

		expect(adapter.recorded).toHaveLength(1);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(store.get(a)?.deletedAt).not.toBeNull();
		expect(store.get(a)?.outputId).toBeNull();
		expect(db.listOutputs({ jobId: a })).toHaveLength(0);
		expect(files.exists(join(OUTPUTS_DIR, `${a}.mp4`))).toBe(false);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("reports a requeue the guarded write refused instead of a retry that was never scheduled", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const id = enqueue("tela");
		const job = store.get(id);
		if (job === null) throw new Error("expected the enqueued job");
		expect(store.settle(id, "cancelled", { finishedAt: "2026-01-02T00:00:00.000Z" })).toBe(true);

		const outcome = await dispatcher.requeue(job);

		expect(outcome.kind).toBe("refused");
		expect(store.get(id)?.status).toBe("cancelled");
		const queueEvent = hub.events.filter((event) => event.type === "queue.updated");
		expect(queueEvent).toHaveLength(0);
	});

	test("refuses a terminal write from a job that already finished", () => {
		const a = enqueue("tela");
		expect(store.settle(a, "completed", { finishedAt: "2026-01-02T00:00:00.000Z" })).toBe(true);
		expect(store.settle(a, "failed", { error: "late failure" })).toBe(false);
		expect(store.settle(a, "cancelled", { finishedAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
		expect(store.setStatus(a, "queued")).toBe(false);
		expect(store.get(a)?.status).toBe("completed");
		expect(store.get(a)?.finishedAt).toBe("2026-01-02T00:00:00.000Z");
	});
});

describe("dispatcher interrupted-job recovery", () => {
	test("advances an interrupted job with a live remote handle from the poll loop", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter }, { config: { resumeInterrupted: true } });
		const a = enqueue("tela");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();
		plan.set(a, ["completed"]);

		await dispatcher.pump();
		await drain(dispatcher);

		expect(store.get(a)?.status).toBe("completed");
		expect(tracker.events).toEqual([`resume:${a}`, `collect:${a}`]);
	});

	test("requeues an interrupted job with no remote handle on the next tick", async () => {
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter }, { config: { resumeInterrupted: true } });
		const a = enqueue("tela");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();
		admission.result = { ok: false, reason: "vram", detail: "hot" };

		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
	});
});

describe("dispatcher cleanup failures", () => {
	test("logs a failing staged-input cleanup instead of letting it escape", async () => {
		const lines: string[] = [];
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				config: { maxAttempts: 1 },
				logger: new Logger("warn", (line) => lines.push(line), null),
				discardStaged: async () => {
					throw new Error("params write failed");
				},
			},
		);
		const a = enqueue("tela");

		await dispatcher.pump();
		await new Promise((resolve) => setImmediate(resolve));

		expect(store.get(a)?.status).toBe("failed");
		expect(lines.some((line) => line.includes("staged input cleanup failed") && line.includes("params write failed"))).toBe(true);
	});
});

describe("dispatcher lifecycle logs", () => {
	test("logs the dispatch of a job and the output it completed with", async () => {
		const lines: string[] = [];
		const adapter = new ScriptedAdapter("tela", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ logger: new Logger("info", (line) => lines.push(line), null) },
		);
		const a = enqueue("tela");

		await dispatcher.pump();
		await drain(dispatcher);

		expect(store.get(a)?.status).toBe("completed");
		const dispatched = lines.find((line) => line.includes("job dispatched to the engine"));
		if (dispatched === undefined) throw new Error("no dispatch log line");
		expect(dispatched).toContain(a);
		expect(dispatched).toContain("remote-");
		const completed = lines.find((line) => line.includes("job completed"));
		if (completed === undefined) throw new Error("no completion log line");
		expect(completed).toContain(a);
		expect(completed).toContain("out.png");
	});

	test("logs the terminal outcome of a job that fails instead of completing", async () => {
		const lines: string[] = [];
		const adapter = new ScriptedAdapter("tela", tracker, new Map(), {
			submitError: new AdapterError("upstream rejected the request", { status: 422, retryable: false }),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ logger: new Logger("info", (line) => lines.push(line), null) },
		);
		const a = enqueue("tela");

		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("failed");
		const ended = lines.find((line) => line.includes("job did not complete"));
		if (ended === undefined) throw new Error("no terminal log line");
		expect(ended).toContain(a);
		expect(ended).toContain("failed");
		expect(ended).toContain("upstream rejected the request");
		expect(ended).toContain("\"level\":\"warn\"");
	});

	test("logs a deliberate cancel at info rather than as a warning", async () => {
		const lines: string[] = [];
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("tela", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ logger: new Logger("info", (line) => lines.push(line), null) },
		);
		const a = enqueue("tela");
		plan.set(a, ["running", "running"]);
		await dispatcher.pump();
		expect(dispatcher.cancel(a)).toBe("stopping");
		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("cancelled");
		const ended = lines.find((line) => line.includes("job cancelled"));
		if (ended === undefined) throw new Error("no cancellation log line");
		expect(ended).toContain("\"level\":\"info\"");
		expect(ended).toContain(a);
		expect(lines.some((line) => line.includes("\"level\":\"warn\""))).toBe(false);
	});
});
