import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { AdapterError, adapterError } from "../src/models/support.ts";
import type { SettingsProvider } from "../src/settings.ts";
import type {
	AdapterContext,
	AdapterHandle,
	AdapterProgress,
	Admission,
	AdmissionResult,
	InstanceRecord,
	InstanceStatus,
	Job,
	JobStatus,
	ModelAdapter,
	ModelId,
	OutputRef,
	QueueStore,
	SseEvent,
} from "../src/types.ts";
import { defineFetch, makeInstanceRecord, makeSettings } from "./fakes.ts";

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
				localPath: null,
				persistentPath: null,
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
	status(): InstanceStatus | "absent" {
		return this.value;
	}
	exclusive(): boolean {
		return this.exclusiveFlag;
	}
	async ensureInstance(): Promise<InstanceRecord> {
		this.provisionCalls += 1;
		if (this.ensureError !== null) throw this.ensureError;
		return makeInstanceRecord({ status: this.ensureStatus });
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

let db: Store;
let store: DbQueueStore;
let userId: number;
let tracker: RunTracker;
let admission: FakeAdmission;
let instance: FakeInstance;
let hub: FakeHub;

function makeDispatcher(
	adapters: AdapterRegistry,
	options: {
		config?: Record<string, unknown>;
		clock?: () => number;
		store?: QueueStore;
		settingsProvider?: SettingsProvider;
	} = {},
): QueueDispatcher {
	const queueStore = options.store ?? store;
	return new QueueDispatcher({
		store: queueStore,
		admission,
		adapters,
		instance,
		hub,
		presenter: presenterFor(queueStore),
		logger: new Logger("error", () => {}),
		fetch: throwingFetch,
		clock: options.clock ?? (() => Date.now()),
		settingsProvider: options.settingsProvider,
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
});

afterEach(() => {
	db.close();
});

describe("dispatcher state machine", () => {
	test("runs queued jobs in order with global concurrency 1", async () => {
		const plan = new Map<string, JobStatus[]>();
		const h3 = new ScriptedAdapter("h3", tracker, plan);
		const qwen = new ScriptedAdapter("qwen", tracker, plan);
		const dispatcher = makeDispatcher({
			get: (model) => (model === "h3" ? h3 : qwen),
		});
		const a = enqueue("h3");
		const b = enqueue("qwen");
		plan.set(a, ["running", "completed"]);
		plan.set(b, ["completed"]);

		await drain(dispatcher);
		expect(store.get(a)?.status).toBe("completed");
		expect(store.get(b)?.status).toBe("completed");
		expect(tracker.maxActive).toBe(1);
		expect(tracker.events).toEqual([`submit:${a}`, `collect:${a}`, `submit:${b}`, `collect:${b}`]);
		expect(tracker.preflights).toEqual(["h3", "qwen"]);
	});

	test("leaves a job queued and backs off when admission refuses", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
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

	test("does not claim a job when the exclusive gate is acquired during admission", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		admission.onAdmit = () => {
			instance.exclusiveFlag = true;
		};

		await dispatcher.pump();

		expect(store.get(a)?.status).toBe("queued");
		expect(tracker.events).toEqual([]);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("grows the admission backoff exponentially and re-admits after it elapses", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("h3");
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
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("h3");
		admission.result = { ok: false, reason: "instance-down", detail: "gone" };
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(tracker.events).toEqual([]);
	});

	test("does not dispatch until the instance is ready", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("h3");
		instance.value = "booting";
		await dispatcher.pump();
		expect(tracker.events).toEqual([]);
		expect(store.depth()).toBe(1);
		expect(admission.calls).toBe(0);

		instance.value = "absent";
		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
	});

	test("pauses admission while an exclusive lifecycle op runs", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("h3");
		instance.exclusiveFlag = true;
		await dispatcher.pump();
		expect(admission.calls).toBe(0);
		expect(tracker.events).toEqual([]);
	});

	test("cancel cooperatively aborts the in-flight job", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("h3", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		plan.set(a, ["running", "running", "running"]);
		await dispatcher.pump();
		expect(dispatcher.isBusy()).toBe(true);
		expect(dispatcher.cancel(a)).toBe(true);
		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("cancelled");
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("emits queue and job events through the hub", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("h3");
		await drain(dispatcher);
		expect(hub.types()).toContain("admission");
		expect(hub.types()).toContain("job.updated");
		expect(hub.types()).toContain("queue.updated");
		expect(hub.types()).toContain("output.updated");
	});
});

describe("dispatcher resumability", () => {
	test("does not auto-retry interrupted jobs unless configured", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();
		instance.value = "booting";

		dispatcher.start();
		dispatcher.stop();
		expect(store.get(a)?.status).toBe("interrupted");
		expect(store.get(a)?.attempt).toBe(0);
	});

	test("leaves interrupted jobs alone when the instance is not ready", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("h3");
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
		const adapter = new ScriptedAdapter("h3", tracker, plan);
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("h3");
		store.setStatus(a, "running", { remoteId: "remote-a" });
		db.markRunningJobsInterrupted();
		plan.set(a, ["completed"]);

		expect(dispatcher.resumeInterruptedJobs()).toBe(1);
		await drain(dispatcher);
		expect(store.get(a)?.status).toBe("completed");
		expect(tracker.events).toEqual([`resume:${a}`, `collect:${a}`]);
	});

	test("requeues a Qwen interrupted job on a ready instance", async () => {
		const adapter = new ScriptedAdapter("qwen", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("qwen");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();

		expect(dispatcher.resumeInterruptedJobs()).toBe(1);
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
	});

	test("requeues an H3 interrupted job with no remote handle", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { resumeInterrupted: true } },
		);
		const a = enqueue("h3");
		store.setStatus(a, "running");
		db.markRunningJobsInterrupted();

		expect(dispatcher.resumeInterruptedJobs()).toBe(1);
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);
	});
});

describe("dispatcher retry classification", () => {
	test("returns a retryable submit failure to queued with attempt and backoff", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		const a = enqueue("h3");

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
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000, maxAttempts: 2 } },
		);
		const a = enqueue("h3");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);

		now += 1000;
		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.attempt).toBe(2);
		expect(store.get(a)?.error).toContain("service unavailable");
	});

	test("reads the attempt cap live from the settings provider", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			submitError: adapterError("service unavailable", 503),
		});
		const settings = makeSettings();
		settings.queue.maxAttempts = 2;
		const settingsProvider: SettingsProvider = { get: () => settings };
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{
				clock: () => now,
				settingsProvider,
				config: { backoffBaseMs: 1000, backoffMaxMs: 8000, maxAttempts: 99 },
			},
		);
		const a = enqueue("h3");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("queued");
		expect(store.get(a)?.attempt).toBe(1);

		now += 1000;
		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.attempt).toBe(2);
	});

	test("fails a terminal submit failure", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			submitError: new AdapterError("bad parameters", { status: 422, retryable: false }),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");

		await dispatcher.pump();
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toBe("bad parameters");
	});

	test("finalizes and propagates a non-adapter programming error from preflight", async () => {
		const options: ScriptedOptions = { preflightError: new TypeError("preflight bug") };
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), options);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const failed = enqueue("h3");
		const next = enqueue("h3");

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
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			submitError: new TypeError("submit bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");

		await expect(dispatcher.pump()).rejects.toThrow("submit bug");
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toContain("unexpected adapter error: submit bug");
		expect(tracker.releases.filter((id) => id === a)).toHaveLength(1);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("finalizes and propagates a non-adapter programming error from poll", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map(), {
			pollError: new TypeError("poll bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");

		await expect(dispatcher.pump()).rejects.toThrow("poll bug");
		expect(store.get(a)?.status).toBe("failed");
		expect(store.get(a)?.error).toContain("unexpected adapter error: poll bug");
		expect(tracker.releases.filter((id) => id === a)).toHaveLength(1);
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("finalizes and propagates a non-adapter programming error from collect", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("h3", tracker, plan, {
			collectError: new TypeError("collect bug"),
		});
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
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
		const adapter = new ScriptedAdapter("h3", tracker, plan, options);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const failed = enqueue("h3");
		const next = enqueue("h3");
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
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter }, { store: counting });
		enqueue("h3");

		await drain(dispatcher);
		expect(counting.claims).toBe(1);
	});
});

describe("dispatcher failure backoff and cleanup", () => {
	test("backs off on a terminal provisioning failure instead of polling the API", async () => {
		let now = 1_000_000;
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ clock: () => now, config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("h3");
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
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher({ get: () => adapter });
		enqueue("h3");
		instance.value = "absent";
		instance.ensureError = new Error("unexpected bug");

		await expect(dispatcher.pump()).rejects.toThrow("unexpected bug");
	});

	test("backs off when provisioning returns an error record", async () => {
		const adapter = new ScriptedAdapter("h3", tracker, new Map());
		const dispatcher = makeDispatcher(
			{ get: () => adapter },
			{ config: { backoffBaseMs: 1000, backoffMaxMs: 8000 } },
		);
		enqueue("h3");
		instance.value = "absent";
		instance.ensureStatus = "error";

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
		expect(dispatcher.currentPhase().phase).toBe("admission_wait");

		await dispatcher.pump();
		expect(instance.provisionCalls).toBe(1);
	});

	test("releases the adapter session after a terminal state", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("h3", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		plan.set(a, ["completed"]);

		await drain(dispatcher);
		expect(tracker.releases).toContain(a);
	});

	test("clears preflight state on instance relaunch", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("h3", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		plan.set(a, ["completed"]);
		await drain(dispatcher);
		expect(tracker.preflights).toEqual(["h3"]);

		instance.value = "absent";
		await dispatcher.pump();
		instance.value = "ready";
		const b = enqueue("h3");
		plan.set(b, ["completed"]);
		await drain(dispatcher);
		expect(tracker.preflights).toEqual(["h3", "h3"]);
	});

	test("resolves usernames in queue and output events", async () => {
		const plan = new Map<string, JobStatus[]>();
		const adapter = new ScriptedAdapter("h3", tracker, plan);
		const dispatcher = makeDispatcher({ get: () => adapter });
		const a = enqueue("h3");
		plan.set(a, ["completed"]);

		await drain(dispatcher);
		const queueEvent = hub.events
			.filter((event): event is Extract<SseEvent, { type: "queue.updated" }> => event.type === "queue.updated")
			.at(-1);
		expect(queueEvent?.jobs.some((job) => job.id === a && job.owner === "alice")).toBe(true);
		const outputEvent = hub.events.find((event) => event.type === "output.updated");
		expect(outputEvent?.type === "output.updated" && outputEvent.output.owner).toBe("alice");
	});
});

describe("dispatcher cancellation", () => {
	test("cancels a Qwen job while submit is still in flight", async () => {
		class BlockingAdapter implements ModelAdapter {
			readonly model: ModelId = "qwen";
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
				return { jobId: job.id, model: "qwen", remoteId: null };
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
		const a = enqueue("qwen");

		const pump = dispatcher.pump();
		await until(() => adapter.started);
		expect(dispatcher.isBusy()).toBe(true);
		expect(dispatcher.cancel(a)).toBe(true);
		await pump;
		expect(adapter.aborted).toBe(true);
		expect(store.get(a)?.status).toBe("cancelled");
		expect(dispatcher.isBusy()).toBe(false);
	});

	test("marks an abort that lands during an in-flight poll as cancelled", async () => {
		class PollingAdapter implements ModelAdapter {
			readonly model: ModelId = "h3";
			private signal: AbortSignal | null = null;
			polling = false;
			async preflight(): Promise<void> {}
			async submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle> {
				this.signal = ctx.signal;
				return { jobId: job.id, model: "h3", remoteId: "remote" };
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
		const a = enqueue("h3");

		const pump = dispatcher.pump();
		await until(() => adapter.polling);
		dispatcher.cancel(a);
		await pump;
		expect(store.get(a)?.status).toBe("cancelled");
	});
});
