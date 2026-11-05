import { join } from "node:path";
import { Auth, hashToken } from "../src/auth.ts";
import type { AppContext, AppContextDeps, DispatcherHandle } from "../src/context.ts";
import { createContext } from "../src/context.ts";
import type { Store } from "../src/db.ts";
import { createLaunchSecrets } from "../src/launch-secrets.ts";
import { Logger } from "../src/logger.ts";
import { MutablePrerequisiteState } from "../src/provisioner/prerequisites.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import type { HostStatusProvider } from "../src/queue/admission.ts";
import type { AdapterRegistry } from "../src/queue/dispatcher.ts";
import type { Paths } from "../src/config.ts";
import type { FileAccess } from "../src/router.ts";
import type { SseHub } from "../src/sse.ts";
import { SseHub as SseHubImpl } from "../src/sse.ts";
import type {
	Admission,
	AdmissionResult,
	BillingClient,
	ExecOptions,
	ExecResult,
	GpuSku,
	HostState,
	InstanceRecord,
	Job,
	MassedClient,
	MassedInstance,
	ModelAdapter,
	ModelId,
	NewJob,
	Provisioner,
	QueueStore,
	Settings,
	SshKey,
	SshTarget,
	SshTransport,
	TeardownOutcome,
	Tunnel,
	TunnelHandle,
	TunnelName,
	TunnelSpec,
	VmImage,
	Volume,
	VolumeStore,
	Watchdog,
	WatchdogDecision,
} from "../src/types.ts";

const CONTROL_DIR = join(import.meta.dir, "..");
export const WEB_DIR = join(CONTROL_DIR, "src", "web");

let launchTokenSequence = 0;

export function makePaths(tmp: string): Paths {
	return {
		root: join(CONTROL_DIR, ".."),
		control: CONTROL_DIR,
		config: join(CONTROL_DIR, "config"),
		data: join(tmp, "data"),
		logs: join(tmp, "logs"),
		secrets: join(tmp, "secrets"),
		models: join(tmp, "models"),
		outputs: join(tmp, "outputs"),
		host: join(CONTROL_DIR, "..", "host"),
		tools: join(CONTROL_DIR, "..", "tools"),
		dbPath: join(tmp, "control.sqlite"),
		settingsPath: join(tmp, "settings.json"),
	};
}

export function makeSettings(overrides: Partial<Settings> = {}): Settings {
	const base: Settings = {
		web: {
			host: "127.0.0.1",
			port: 8443,
			sessionHours: 1,
			publicOrigin: "https://control.example:8443",
			trustProxy: false,
		},
		massed: {
			baseUrl: "https://vm.example/api/v1",
			token: null,
			regionName: "any",
			productName: "gpu_1x_h200_nvl",
			imageId: null,
			imageName: "sglang-diffusion",
			volumeName: "h3-artifacts",
			instanceNamePrefix: "h3-control",
			sshKeyName: "control",
			inventoryPollSec: 60,
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 2, sshTimeoutSec: 2, teardownTimeoutSec: 5 },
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
			tunnels: { comfyui: 8188, h3: 30010, qwen: 30011 },
		},
		host: {
			payloadDir: "/opt/massed",
			bootstrapScript: "host/bootstrap.sh",
			upScript: "host/up.sh",
			teardownScript: "host/teardown.sh",
			statusScript: "host/status.sh",
		},
	};
	return { ...base, ...overrides };
}

export function makeInstanceRecord(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
	return {
		uuid: "uuid-1",
		name: "h3-control-test",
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
		launchedAt: "2026-01-01T00:00:00.000Z",
		readyAt: "2026-01-01T00:05:00.000Z",
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:05:00.000Z",
		...overrides,
	};
}

export class FakeMassed implements MassedClient {
	inventoryResult: GpuSku[] = [
		{
			name: "gpu_1x_h200_nvl",
			priceCentsPerHour: 362,
			specs: { gpu: "H200 NVL", vramGb: 141, vcpu: 16, ramGb: 180, localDiskGb: 750 },
			regionsWithCapacityAvailable: ["any"],
			capacityAvailable: true,
		},
	];
	validateTokenCalls = 0;

	async inventory(): Promise<GpuSku[]> {
		return this.inventoryResult;
	}
	async images(): Promise<VmImage[]> {
		return [{ id: 7, name: "sglang-diffusion" }];
	}
	async listInstances(): Promise<MassedInstance[]> {
		return [];
	}
	async getInstance(): Promise<MassedInstance | null> {
		return null;
	}
	async launch(): Promise<{ uuid: string }> {
		return { uuid: "uuid-1" };
	}
	async restart(): Promise<void> {}
	async terminate(): Promise<void> {}
	async listSshKeys(): Promise<SshKey[]> {
		return [];
	}
	async addSshKey(name: string, publicKey: string): Promise<SshKey> {
		return { id: "key", name, publicKey };
	}
	async deleteSshKey(): Promise<void> {}
	async validateToken(): Promise<{ valid: boolean; scope: "full-access" | "read-only" | "unknown" }> {
		this.validateTokenCalls += 1;
		return { valid: true, scope: "full-access" };
	}
}

export class FakeBilling implements BillingClient {
	balanceResult:
		| { status: "available"; cents: number }
		| { status: "unavailable"; reason: string } = {
		status: "unavailable",
		reason: "Massed does not expose an account balance endpoint",
	};
	billingConfiguredResult = true;
	async balance(): Promise<
		{ status: "available"; cents: number } | { status: "unavailable"; reason: string }
	> {
		return this.balanceResult;
	}
	async billingConfigured(): Promise<boolean> {
		return this.billingConfiguredResult;
	}
}

export class FakeVolumes implements VolumeStore {
	async list(): Promise<Volume[]> {
		return [];
	}
	async create(name: string): Promise<Volume> {
		return volume(name);
	}
	async delete(): Promise<void> {}
	async resolveByName(name: string): Promise<Volume | undefined> {
		return volume(name);
	}
	async ensureActive(name: string): Promise<Volume> {
		return volume(name);
	}
	async attachForLaunch(): Promise<string> {
		return "vol-1";
	}
}

function volume(name: string): Volume {
	return {
		id: "vol-1",
		name,
		status: "active",
		createdAt: "2026-01-01T00:00:00.000Z",
		mountPath: `/persistent/${name}`,
		canManage: true,
		attachedTo: [],
		hiddenAttachedCount: 0,
	};
}

export class FakeSsh implements SshTransport {
	statusJson: string | null = null;
	async connect(): Promise<void> {}
	async exec(command: string): Promise<{ code: number; stdout: string; stderr: string }> {
		if (this.statusJson !== null && command.includes("status")) {
			return { code: 0, stdout: this.statusJson, stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	}
	async push(): Promise<void> {}
	async copyFrom(): Promise<void> {}
	async close(): Promise<void> {}
	on(): void {}
}

export const READY_HOST_STATUS = JSON.stringify({
	host: {
		phase: "ready",
		ready: true,
		error: null,
		queue: { guard_ok: true, admit: true },
	},
	models: [
		{ name: "h3", container: "h3", port: 30010, running: true, health: "ok", vram_used_mb: 81920, vram_used_gb: 80 },
		{ name: "qwen-image", container: "qwen-image", port: 30011, running: true, health: "ok", vram_used_mb: 40960, vram_used_gb: 40 },
		{ name: "comfy", container: "comfy", port: 8188, running: true, health: "ok", vram_used_mb: 2048, vram_used_gb: 2 },
	],
});

export class FakeHostSsh implements SshTransport {
	statusJson = READY_HOST_STATUS;
	guardOk = true;
	execCalls: string[] = [];
	upCalls: string[] = [];
	teardownCalls: string[] = [];

	async connect(): Promise<void> {}

	async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		if (command === "true") return { code: 0, stdout: "", stderr: "" };
		if (command.includes("status.sh") && command.includes("--guard")) {
			return this.guardOk
				? { code: 0, stdout: "", stderr: "" }
				: { code: 1, stdout: "", stderr: "vram hot" };
		}
		if (command.includes("status.sh")) {
			return { code: 0, stdout: this.statusJson, stderr: "" };
		}
		if (command.includes("up.sh")) {
			this.upCalls.push(command);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (command.includes("teardown.sh")) {
			this.teardownCalls.push(command);
			return { code: 0, stdout: "", stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	}

	async push(): Promise<void> {}
	async copyFrom(): Promise<void> {}
	async close(): Promise<void> {}
	on(): void {}
}

export class FakeTunnel implements Tunnel {
	opened: TunnelSpec[] = [];
	named: string[] = [];
	closed = 0;
	synced: Array<InstanceRecord | null> = [];
	failNamed: Set<string> = new Set();
	async open(spec: TunnelSpec): Promise<TunnelHandle> {
		this.opened.push(spec);
		return { localPort: spec.localPort, close: async () => {} };
	}
	async openNamed(_target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		if (this.failNamed.has(name)) throw new Error(`tunnel ${name} failed`);
		this.named.push(name);
		return { localPort: 0, close: async () => {} };
	}
	async closeAll(): Promise<void> {
		this.closed += 1;
	}
	async sync(record: InstanceRecord | null): Promise<void> {
		this.synced.push(record);
	}
}

export class FakeAdmission implements Admission {
	result: AdmissionResult = { ok: true };
	async admit(): Promise<AdmissionResult> {
		return this.result;
	}
}

export class FakeHostStatus implements HostStatusProvider {
	async guard(): Promise<{ ok: boolean; detail: string }> {
		return { ok: true, detail: "" };
	}
	async status(): Promise<{
		ready: boolean;
		guardOk: boolean;
		admit: boolean;
		models: { name: string; running: boolean; health: "ok" | "starting" | "down" }[];
	}> {
		return { ready: true, guardOk: true, admit: true, models: [] };
	}
}

export class FakeProvisioner implements Provisioner {
	record: InstanceRecord | null = null;
	hostStateValue: HostState | null = null;
	terminateCalls: string[] = [];
	ensureCalls = 0;
	refreshCalls = 0;
	hostState(): HostState | null {
		return this.hostStateValue;
	}
	async ensureInstance(): Promise<InstanceRecord> {
		this.ensureCalls += 1;
		this.record ??= makeInstanceRecord();
		return this.record;
	}
	current(): InstanceRecord | null {
		return this.record;
	}
	async refresh(): Promise<InstanceRecord> {
		this.refreshCalls += 1;
		this.record ??= makeInstanceRecord();
		return this.record;
	}
	async restart(): Promise<InstanceRecord> {
		this.record ??= makeInstanceRecord();
		return this.record;
	}
	async terminate(reason: string): Promise<void> {
		this.terminateCalls.push(reason);
		this.record = null;
	}
	markIdle(idleSince: string | null): void {
		if (this.record !== null) this.record = { ...this.record, idleSince };
	}
}

export class FakeWatchdog implements Watchdog {
	touches: Array<{ userId: number; kind: string }> = [];
	started = false;
	stopped = false;
	teardownCalls: Array<{ reason: string; force: boolean }> = [];
	outcome: TeardownOutcome = { kind: "terminated" };
	constructor(private readonly provisioner?: Provisioner) {}
	touch(userId: number, kind: string): void {
		this.touches.push({ userId, kind });
	}
	evaluate(): WatchdogDecision {
		return { action: "none", idleMs: 0, queueDepth: 0, reason: "" };
	}
	async drainAndTeardown(reason: string, force = false): Promise<TeardownOutcome> {
		this.teardownCalls.push({ reason, force });
		if (this.outcome.kind === "terminated" && this.provisioner !== undefined) {
			await this.provisioner.terminate(reason);
		}
		return this.outcome;
	}
	start(): void {
		this.started = true;
	}
	stop(): void {
		this.stopped = true;
	}
}

export class FakeDispatcher implements DispatcherHandle {
	started = false;
	stopped = false;
	busy = false;
	pumps = 0;
	cancelled: string[] = [];
	constructor(private readonly queue?: QueueStore) {}
	start(): void {
		this.started = true;
	}
	stop(): void {
		this.stopped = true;
	}
	async pump(): Promise<void> {
		this.pumps += 1;
	}
	cancel(id: string): boolean {
		this.cancelled.push(id);
		return this.queue === undefined ? true : this.queue.cancel(id);
	}
	isBusy(): boolean {
		return this.busy;
	}
}

export class FakeAdapters implements AdapterRegistry {
	get(): ModelAdapter | undefined {
		return undefined;
	}
}

export function requestUrl(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

export function toRequest(input: Parameters<typeof fetch>[0], init?: RequestInit): Request {
	if (input instanceof Request) return input;
	if (input instanceof URL) return new Request(input.toString(), init);
	return new Request(input, init);
}

// Bun's fetch type carries a preconnect property, so an in-memory fake must supply it to be assignable without a cast.
export function defineFetch(
	handler: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>,
): typeof fetch {
	const implementation = (
		input: Parameters<typeof fetch>[0],
		init?: RequestInit,
	): Promise<Response> => handler(input, init);
	return Object.assign(implementation, { preconnect: (): void => {} });
}

export const immediateSleep = (_ms: number): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

// A never-settling delay lets a caller observe an abort before the delay elapses without a real timer.
export const neverSleep = (_ms: number): Promise<void> => new Promise<void>(() => {});

export class FakeFileAccess implements FileAccess {
	readonly files = new Map<string, Uint8Array>();
	readonly readFileCalls: string[] = [];

	exists(path: string): boolean {
		if (this.files.has(path)) return true;
		const prefix = `${path}/`;
		for (const key of this.files.keys()) {
			if (key.startsWith(prefix)) return true;
		}
		return false;
	}

	async readFile(path: string): Promise<Uint8Array> {
		this.readFileCalls.push(path);
		const bytes = this.files.get(path);
		if (bytes === undefined) throw new Error(`no in-memory file at ${path}`);
		return bytes;
	}

	streamFile(path: string): { stream: ReadableStream<Uint8Array>; size: number } {
		const bytes = this.files.get(path);
		if (bytes === undefined) throw new Error(`no in-memory file at ${path}`);
		return { stream: new Blob([bytes]).stream(), size: bytes.byteLength };
	}

	listFiles(root: string): string[] {
		const out: string[] = [];
		for (const path of this.files.keys()) {
			if (path === root || path.startsWith(`${root}/`)) out.push(path);
		}
		return out;
	}
}

export class FakeFetch {
	calls: Array<{ url: string; init: RequestInit | undefined }> = [];
	response: Response = new Response("proxied", { status: 200 });
	readonly fetch: typeof fetch = defineFetch(async (input, init) => {
		this.calls.push({ url: requestUrl(input), init });
		return this.response;
	});
}

export class RecordingFetch {
	readonly calls: string[] = [];

	constructor(private readonly target: typeof fetch) {}

	readonly fetch: typeof fetch = defineFetch(async (input, init) => {
		this.calls.push(requestUrl(input));
		return this.target(input, init);
	});
}

export interface Harness {
	context: AppContext;
	massed: FakeMassed;
	billing: FakeBilling;
	volumes: FakeVolumes;
	ssh: FakeSsh;
	tunnels: FakeTunnel;
	admission: FakeAdmission;
	hostStatus: FakeHostStatus;
	dispatcher: FakeDispatcher;
	adapters: FakeAdapters;
	provisioner: FakeProvisioner;
	watchdog: FakeWatchdog;
	fetch: FakeFetch;
	files: FakeFileAccess;
	sse: SseHub;
}

export function makeContext(
	store: Store,
	overrides: Partial<AppContextDeps> = {},
): Harness {
	const massed = new FakeMassed();
	const billing = new FakeBilling();
	const volumes = new FakeVolumes();
	const ssh = new FakeSsh();
	const tunnels = new FakeTunnel();
	const admission = new FakeAdmission();
	const hostStatus = new FakeHostStatus();
	const queue = new DbQueueStore(store);
	const dispatcher = new FakeDispatcher(queue);
	const adapters = new FakeAdapters();
	const provisioner = new FakeProvisioner();
	const watchdog = new FakeWatchdog(provisioner);
	const fetch = new FakeFetch();
	const files = new FakeFileAccess();
	const sse = new SseHubImpl();
	const context = createContext({
		settings: makeSettings(),
		paths: makePaths("/tmp/control-test"),
		webDir: WEB_DIR,
		files,
		logger: new Logger("error", () => {}),
		store,
		auth: new Auth(store, { sessionHours: 1, maxLoginAttempts: 5, lockoutMinutes: 15 }),
		sse,
		massed,
		billing,
		volumes,
		ssh,
		tunnels,
		queue,
		admission,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		launchSecrets: createLaunchSecrets({
			clock: () => Date.now(),
			randomToken: () => `launch-token-${(launchTokenSequence += 1)}`,
		}),
		prerequisites: new MutablePrerequisiteState(),
		fetch: fetch.fetch,
		now: () => Date.now(),
		...overrides,
	});
	return {
		context,
		massed,
		billing,
		volumes,
		ssh,
		tunnels,
		admission,
		hostStatus,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		fetch,
		files,
		sse,
	};
}

export function grantSession(store: Store, userId: number, token: string): void {
	store.createSession(hashToken(token), userId, new Date(Date.now() + 3_600_000).toISOString());
}

export function enqueueJob(store: Store, ownerUserId: number, model: ModelId = "h3"): Job {
	const input: NewJob = { ownerUserId, model, kind: "t2va", params: {} };
	return store.enqueue(input);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${where} must be an object`);
	return value;
}

export function requireArray(value: unknown, where: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
	return value;
}

export function requireString(value: unknown, where: string): string {
	if (typeof value !== "string") throw new Error(`${where} must be a string`);
	return value;
}

export function requireNumber(value: unknown, where: string): number {
	if (typeof value !== "number") throw new Error(`${where} must be a number`);
	return value;
}

export function requireBoolean(value: unknown, where: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${where} must be a boolean`);
	return value;
}

export async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
	return requireRecord(await response.json(), "response body");
}
