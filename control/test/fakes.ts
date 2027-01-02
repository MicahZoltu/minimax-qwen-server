import { join } from "node:path";
import { createAccountsStore, type AccountsStore } from "../src/accounts.ts";
import { Auth, hashToken } from "../src/auth.ts";
import type { ConfigFileAccess } from "../src/config-files.ts";
import type { AppContext, AppContextDeps, DispatcherHandle } from "../src/context.ts";
import { createContext } from "../src/context.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import { createLoginAttempts } from "../src/login-attempts.ts";
import { createSessionStore, type SessionStore } from "../src/sessions.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
import { MutablePrerequisiteState } from "../src/provisioner/prerequisites.ts";
import type { GuardReport, HostStatusProvider, HostStatusReport } from "../src/queue/admission.ts";
import type { AdapterRegistry } from "../src/queue/dispatcher.ts";
import type { Paths } from "../src/config.ts";
import {
	MAX_CONCURRENT_CONTENT_STREAMS,
	MAX_MEDIA_BYTES,
	controlConstants,
	type ControlConstants,
} from "../src/constants.ts";
import {
	MutableControlKeyRegistrationState,
	ensureControlKey,
} from "../src/provisioner/control-key.ts";
import type { ProvisionError } from "../src/provisioner/instance.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { createStagedInputBytes, type StagedInputBytes } from "../src/staged-inputs.ts";
import { createRuntimeSettingsStore, defaultRuntimeSettings, staticSettingsStore, type RuntimeSettingsStore } from "../src/settings.ts";
import type { FileAccess } from "../src/router.ts";
import { CONTENT_FIRST_BYTE_TIMEOUT_MS, createContentProxy, type ContentProxy } from "../src/content-proxy.ts";
import type { AppDeps } from "../src/index.ts";
import { createInstanceRecordStore } from "../src/instance-record.ts";
import { createTelaApiKey } from "../src/tela-api-key.ts";
import type { SseHub } from "../src/sse.ts";
import { SseHub as SseHubImpl } from "../src/sse.ts";
import { isTerminalJobStatus } from "../src/types.ts";
import type {
	Admission,
	AdmissionResult,
	BillingBalance,
	BillingClient,
	CancelOutcome,
	CredentialFailure,
	CredentialTester,
	EngineHealth,
	EngineHealthProbe,
	ExecOptions,
	ExecResult,
	GpuSku,
	HostDeliveryReconcile,
	InstanceRecord,
	Job,
	LaunchOptions,
	MassedClient,
	MassedInstance,
	ModelAdapter,
	ModelId,
	NewJob,
	Provisioner,
	QueueStore,
	RequeueOutcome,
	RestartStart,
	Settings,
	SshKey,
	SshTarget,
	SshTransport,
	TestableSecretName,
	TeardownOutcome,
	Tunnel,
	TunnelHandle,
	TunnelName,
	Watchdog,
	WatchdogDecision,
} from "../src/types.ts";

const CONTROL_DIR = join(import.meta.dir, "..");
export const WEB_DIR = join(CONTROL_DIR, "src", "web");

// The instant every in-memory helper stamps with, so a test asserting an expiry or a creation time reads a time it set rather than the wall clock.
const FAKE_NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
export const fixedNow = (): number => FAKE_NOW_MS;

export function makePaths(tmp: string): Paths {
	const data = join(tmp, "data");
	const secrets = join(tmp, "secrets");
	return {
		root: join(CONTROL_DIR, ".."),
		control: CONTROL_DIR,
		data,
		secrets,
		host: join(CONTROL_DIR, "..", "host"),
		runtimeConfigPath: join(data, "config", "runtime.json"),
		usersConfigPath: join(secrets, "users.json"),
		telaApiKeyPath: join(secrets, "tela_api_key"),
		instancePath: join(data, "instance.json"),
	};
}

// The filesystem stand-in the configuration files are written through in memory, keyed by the path each file lives at.
export interface MemoryConfigFiles extends ConfigFileAccess {
	files: Map<string, string>;
	// How many times a file was written through, which is how a test sees a writer that rewrote a file it had no reason to.
	writes: number;
}

export function makeConfigFiles(): MemoryConfigFiles {
	const files = new Map<string, string>();
	const access: MemoryConfigFiles = {
		files,
		writes: 0,
		readText: (path) => files.get(path) ?? null,
		writeTextAtomic: (path, contents) => {
			access.writes += 1;
			files.set(path, contents);
		},
	};
	return access;
}

export function makeAccountsStore(
	files: ConfigFileAccess = makeConfigFiles(),
	now: () => number = fixedNow,
): AccountsStore {
	return createAccountsStore({ path: makePaths("/control-test").usersConfigPath, files, now });
}

export function makeRuntimeSettingsStore(
	files: ConfigFileAccess = makeConfigFiles(),
	secrets: MemorySecretsStore = new MemorySecretsStore(),
): RuntimeSettingsStore {
	return createRuntimeSettingsStore({
		path: makePaths("/control-test").runtimeConfigPath,
		files,
		secrets,
		secretsDir: makePaths("/control-test").secrets,
		defaults: defaultRuntimeSettings(),
	});
}

// The public line of the key a test's control plane owns; a vendor listing that holds this key under the control-plane name is the one a launch can attach.
export const CONTROL_KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIcontrolPlaneTestKey";

// The public line of a stored key the operator supplied, which is the line a launch holds every name it attaches to while that key is the one stored.
export const OPERATOR_KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIoperatorTestKey";

export function makeSettings(overrides: Partial<Settings> = {}): Settings {
	const base: Settings = {
		web: { publicOrigin: "https://control.example:8443" },
		massed: {
			token: null,
			extraSshKeyName: null,
		},
		ssh: {
			privateKeyPath: "/keys/id_ed25519",
			keyOwner: "control-plane",
			storedPublicKeyLine: CONTROL_KEY_LINE,
		},
		tela: {
			loraUrl: null,
			loraStrength: 1.0,
			sampler: "lcm",
			sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
			steps: null,
			shift: null,
			cfg: null,
		},
	};
	return { ...base, ...overrides };
}

export function makeConstants(overrides: Partial<ControlConstants> = {}): ControlConstants {
	const base: ControlConstants = {
		web: { sessionHours: 1 },
		massed: {
			baseUrl: "https://vm.example/api/v1",
			regionName: "any",
			productNames: ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"],
			launchImageId: 184,
			instanceNamePrefix: "tela-control",
			controlKeyName: "tela control",
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 2, sshTimeoutSec: 2, teardownTimeoutSec: 5 },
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
			bootstrapScript: controlConstants.host.bootstrapScript,
			upScript: "host/up.sh",
			teardownScript: "host/teardown.sh",
			statusScript: "host/status.sh",
			telaImage: "ghcr.io/micahzoltu/tela:latest@sha256:11f079c045065fb80f914c9e609122c0ddeb9487a4561f6ad66706a919711d93",
			modelRepositories: controlConstants.host.modelRepositories,
		},
	};
	return { ...base, ...overrides };
}

// A generated control-plane key pair is only reachable through the first boot that creates it, so a test that needs one lets that boot run and reads back the private PEM it stored and the public line it recorded beside it.
export async function makeControlKeyPair(): Promise<{ privateKeyPem: string; publicKeyLine: string }> {
	const secrets = new MemorySecretsStore();
	let claim: string | null = null;
	await ensureControlKey({
		keyName: makeConstants().massed.controlKeyName,
		massed: new FakeMassed(),
		secrets,
		claim: {
			controlKeyPublicLine: (): string | null => claim,
			setControlKeyPublicLine: (line: string | null): void => {
				claim = line;
			},
		},
		registration: new MutableControlKeyRegistrationState(),
		logger: new Logger("error", () => {}, null),
	});
	const privateKeyPem = secrets.read("sshPrivateKey");
	const publicKeyLine = claim ?? "";
	if (privateKeyPem === null || publicKeyLine === "") {
		throw new Error("the first boot stored no control-plane key pair");
	}
	return { privateKeyPem, publicKeyLine };
}

export function makeInstanceRecord(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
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
			name: "gpu_1x_pro_6000_blackwell",
			priceCentsPerHour: 362,
			specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
			regionsWithCapacityAvailable: ["any"],
			capacityAvailable: true,
			serversAvailable: 3,
		},
	];
	validateTokenCalls = 0;
	sshKeysResult: SshKey[] = [];
	sshKeyCreations: Array<{ name: string; publicKey: string }> = [];
	createSshKeyError: Error | null = null;

	async inventory(): Promise<GpuSku[]> {
		return this.inventoryResult;
	}
	async getInstance(): Promise<MassedInstance | null> {
		return null;
	}
	async launch(): Promise<{ uuid: string }> {
		return { uuid: "uuid-1" };
	}
	async restart(): Promise<void> {}
	async terminate(): Promise<void> {}
	async createSshKey(name: string, publicKey: string): Promise<void> {
		if (this.createSshKeyError !== null) throw this.createSshKeyError;
		this.sshKeyCreations.push({ name, publicKey });
		this.sshKeysResult = [
			...this.sshKeysResult,
			{ id: `key-${this.sshKeysResult.length + 1}`, name, publicKey },
		];
	}
	async listSshKeys(): Promise<SshKey[]> {
		return this.sshKeysResult;
	}
	async validateToken(): Promise<{ valid: boolean }> {
		this.validateTokenCalls += 1;
		return { valid: true };
	}
}

export class FakeBilling implements BillingClient {
	balanceResult: BillingBalance = { status: "unavailable", reason: "no account balance in this test" };
	async balance(): Promise<BillingBalance> {
		return this.balanceResult;
	}
}

// A secret the fake refuses keeps the checks it failed, so a route test reads the answer the vendor test would have produced.
export class FakeCredentialTester implements CredentialTester {
	failures: CredentialFailure[] = [];
	tests: Array<{ name: TestableSecretName; value: string }> = [];
	async test(name: TestableSecretName, value: string): Promise<CredentialFailure[]> {
		this.tests.push({ name, value });
		return this.failures;
	}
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
	async close(): Promise<void> {}
	on(): void {}
}

export const READY_HOST_STATUS = JSON.stringify({
	host: {
		phase: "ready",
		bootstrap_step: "ready",
		ready: true,
		error: null,
		queue: { guard_ok: true, admit: true },
	},
	models: [
		{ name: "tela", container: "tela", port: 8765, running: true, health: "ok", vram_used_mb: 81920, vram_used_gb: 80 },
	],
});

export class FakeHostSsh implements SshTransport {
	statusJson = READY_HOST_STATUS;
	guardOk = true;
	execCalls: string[] = [];
	upCalls: string[] = [];
	teardownCalls: string[] = [];
	// The commands that carried bytes on standard input, with what they carried, which is how the payload and the secrets document reach an instance.
	pushed: Array<{ command: string; bytes: Uint8Array; acceptNewHostKey: boolean | undefined }> = [];

	async connect(): Promise<void> {}

	async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		if (opts?.stdin !== undefined) {
			this.pushed.push({ command, bytes: opts.stdin, acceptNewHostKey: opts.acceptNewHostKey });
			return { code: 0, stdout: "", stderr: "" };
		}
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

	async close(): Promise<void> {}
	on(): void {}
}

export class FakeTunnel implements Tunnel {
	named: string[] = [];
	closed = 0;
	synced: Array<InstanceRecord | null> = [];
	async openNamed(_target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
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
	// How many times a route asked the host for its status, which is how a test sees a read it means to skip.
	statusCalls = 0;
	report: HostStatusReport = {
		ready: true,
		guardOk: true,
		admit: true,
		models: [
			{
				name: "tela",
				container: "tela",
				port: 8765,
				running: true,
				health: "ok",
				vramUsedMb: 81920,
				vramUsedGb: 80,
			},
		],
	};
	statusFailure: Error | null = null;
	async guard(): Promise<GuardReport> {
		return { ok: true, detail: "" };
	}
	async status(): Promise<HostStatusReport> {
		this.statusCalls += 1;
		if (this.statusFailure !== null) throw this.statusFailure;
		return this.report;
	}
}

export class FakeProvisioner implements Provisioner {
	record: InstanceRecord | null = null;
	// The error the fake's last torn-down record settled with, standing in for the stored row the real provisioner reads back.
	settled: string | null = null;
	terminateCalls: string[] = [];
	// The reasons the fake recorded for a teardown that keeps its failure on the record.
	terminateFailures: string[] = [];
	ensureCalls = 0;
	// The region each launch asked for, so a route test reads what the launch body was checked into.
	ensureRegions: Array<string | undefined> = [];
	refreshCalls = 0;
	// A test assigns this promise to hold a launch or restart boot open so it can observe a route answer before the boot finishes.
	bootGate: Promise<void> | null = null;
	// A test assigns this refusal to have the restart route answer 409, standing in for the provisioner's own precondition and vendor refusals.
	restartRefusal: ProvisionError | null = null;
	// Whether this process claims to be driving the current record's boot.
	bootInFlightValue = false;
	// What the instance reports it holds, which decides the outcome the reconcile answers.
	reconcileOutcome: HostDeliveryReconcile = { kind: "none", reason: "" };
	// How many times a watchdog tick asked the provisioner to reconcile the host delivery.
	reconcileCalls = 0;
	async ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord> {
		this.ensureCalls += 1;
		this.ensureRegions.push(opts?.regionName);
		// The real provisioner queues a launch behind its serialized chain, so a caller reading `current()` right after starting one sees the record only after a microtask.
		await Promise.resolve();
		const booting: InstanceRecord = this.record ?? makeInstanceRecord({ status: "booting", readyAt: null });
		this.record = booting;
		if (this.bootGate !== null) await this.bootGate;
		const ready: InstanceRecord = {
			...booting,
			status: "ready",
			readyAt: booting.readyAt ?? makeInstanceRecord().readyAt,
		};
		this.record = ready;
		return ready;
	}
	// The real provisioner answers null for a terminated record, so the fake answers the same, which is what a route guarding on `current()` sees.
	current(): InstanceRecord | null {
		if (this.record === null) return null;
		return this.record.status === "terminated" ? null : this.record;
	}
	settledError(): string | null {
		return this.settled;
	}
	async refresh(): Promise<InstanceRecord> {
		this.refreshCalls += 1;
		this.record ??= makeInstanceRecord();
		return this.record;
	}
	async startRestart(): Promise<RestartStart> {
		if (this.restartRefusal !== null) return { kind: "refused", error: this.restartRefusal };
		const base: InstanceRecord = this.record ?? makeInstanceRecord();
		const record: InstanceRecord = { ...base, status: "booting", readyAt: null, lastError: null };
		this.record = record;
		return { kind: "restarting", settled: this.settleRestart(record) };
	}
	private async settleRestart(record: InstanceRecord): Promise<InstanceRecord> {
		if (this.bootGate !== null) await this.bootGate;
		const ready: InstanceRecord = {
			...record,
			status: "ready",
			readyAt: makeInstanceRecord().readyAt,
		};
		this.record = ready;
		return ready;
	}
	async terminate(reason: string): Promise<void> {
		this.terminateCalls.push(reason);
		if (this.record !== null && this.record.status === "error") this.settled = this.record.lastError;
		this.record = null;
	}
	async terminateAndFail(reason: string): Promise<void> {
		this.terminateFailures.push(reason);
		this.settled = reason;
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
		if (this.record !== null) this.record = { ...this.record, idleSince };
	}
}

export class FakeWatchdog implements Watchdog {
	started = false;
	stopped = false;
	teardownCalls: Array<{ reason: string; force: boolean }> = [];
	outcome: TeardownOutcome = { kind: "terminated" };
	// The deadline the idle decision would terminate the current instance at, which the instance view reports as its countdown target.
	idleDeadlineValue: number | null = null;
	constructor(private readonly provisioner?: Provisioner) {}
	touches = 0;
	touch(): void {
		this.touches += 1;
	}
	evaluate(): WatchdogDecision {
		return { action: "none", idleMs: 0, queueDepth: 0, reason: "" };
	}
	idleDeadline(): number | null {
		return this.idleDeadlineValue;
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
	activeJobIds = new Set<string>();
	requeued: string[] = [];
	progressByJob = new Map<string, number>();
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
	cancel(id: string): CancelOutcome {
		this.cancelled.push(id);
		if (this.activeJobIds.has(id)) return "stopping";
		const queue = this.queue;
		if (queue === undefined) return "cancelled";
		const job = queue.get(id);
		if (job === null || isTerminalJobStatus(job.status)) return "finished";
		if (queue.cancel(id)) return "cancelled";
		const settled = queue.settle(id, "cancelled", {
			error: null,
			finishedAt: new Date().toISOString(),
		});
		return settled ? "cancelled" : "finished";
	}
	isBusy(): boolean {
		return this.busy;
	}
	progress(jobId: string): number {
		return this.progressByJob.get(jobId) ?? 0;
	}
	// The route tests that assert a requeue outcome install a real QueueDispatcher; the fake only records that the route asked for one.
	async requeue(job: Job): Promise<RequeueOutcome> {
		this.requeued.push(job.id);
		return { kind: "requeued", job };
	}
}

export class FakeAdapters implements AdapterRegistry {
	get(): ModelAdapter | undefined {
		return undefined;
	}
}

export class FakeEngine implements EngineHealthProbe {
	healthResult: EngineHealth | null = { ok: true, abiVersion: 3, residency: { model: "ref2va" } };
	calls = 0;
	async health(): Promise<EngineHealth | null> {
		this.calls += 1;
		return this.healthResult;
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

// A background chain the app started settles on a later turn, so a test waits for the condition it asserts rather than for a fixed number of turns.
export async function waitFor(predicate: () => boolean, max = 200): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (predicate()) return;
		await immediateSleep(1);
	}
	throw new Error("condition not met");
}

// A never-settling delay lets a caller observe an abort before the delay elapses without a real timer.
export const neverSleep = (_ms: number): Promise<void> => new Promise<void>(() => {});

// The errno shape the platform reports for a path that is not in the map, so a branch on the caller side of a read or a listing is exercised the way the real leaf reports it.
function missingError(operation: string, path: string): Error & { code: string } {
	return Object.assign(new Error(`ENOENT: no such file or directory, ${operation} '${path}'`), { code: "ENOENT" });
}

export class FakeFileAccess implements FileAccess {
	readonly files = new Map<string, Uint8Array>();

	exists(path: string): boolean {
		if (this.files.has(path)) return true;
		const prefix = `${path}/`;
		for (const key of this.files.keys()) {
			if (key.startsWith(prefix)) return true;
		}
		return false;
	}

	// The real leaf reads through `readFileSync`, which reports a path it cannot open as an errno error, and the host key pin check branches on that code: ENOENT is an absent file while any other code is a read this process may not make.
	async readFile(path: string): Promise<Uint8Array> {
		const bytes = this.files.get(path);
		if (bytes === undefined) throw missingError("open", path);
		return bytes;
	}

	// The real leaf lists through `readdirSync`, which reports a root it cannot open as an errno error while an empty directory lists as nothing: a root this fake holds nothing under throws the same errno here, so a caller branches on the listing's own error rather than on a probe of its own.
	listFiles(root: string): string[] {
		if (!this.exists(root)) throw missingError("scandir", root);
		const out: string[] = [];
		for (const path of this.files.keys()) {
			if (path === root || path.startsWith(`${root}/`)) out.push(path);
		}
		return out;
	}
}

export class FakeFetch {
	calls: Array<{ url: string; init: RequestInit | undefined }> = [];
	// Stands in for every outbound HTTP call the control plane makes, so its body only has to be a well-formed response.
	response: Response = new Response("fake http response", { status: 200 });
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
	accounts: AccountsStore;
	sessions: SessionStore;
	massed: FakeMassed;
	billing: FakeBilling;
	ssh: FakeSsh;
	tunnels: FakeTunnel;
	admission: FakeAdmission;
	hostStatus: FakeHostStatus;
	dispatcher: FakeDispatcher;
	adapters: FakeAdapters;
	provisioner: FakeProvisioner;
	watchdog: FakeWatchdog;
	engine: FakeEngine;
	fetch: FakeFetch;
	files: FakeFileAccess;
	sse: SseHub;
	stagedInputs: StagedInputBytes;
}

export type ContextOverrides = Partial<AppContextDeps> & { sessions?: SessionStore };

export function makeContext(jobs: JobStore, overrides: ContextOverrides = {}): Harness {
	const massed = new FakeMassed();
	const billing = new FakeBilling();
	const credentials = new FakeCredentialTester();
	const ssh = new FakeSsh();
	const tunnels = new FakeTunnel();
	const admission = new FakeAdmission();
	const hostStatus = new FakeHostStatus();
	const queue = jobs;
	const dispatcher = new FakeDispatcher(queue);
	const adapters = new FakeAdapters();
	const provisioner = new FakeProvisioner();
	const watchdog = new FakeWatchdog(provisioner);
	const engine = new FakeEngine();
	const fetch = new FakeFetch();
	const fetchImpl = overrides.fetch ?? fetch.fetch;
	const files = new FakeFileAccess();
	const stagedInputs = overrides.stagedInputs ?? createStagedInputBytes();
	const contentProxy: ContentProxy =
		overrides.contentProxy ??
		createContentProxy({
			fetch: fetchImpl,
			baseUrl: () => "http://tela.test",
			apiKey: () => "engine-test-key",
			maxStreamBytes: MAX_MEDIA_BYTES,
			maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
			firstByteTimeoutMs: CONTENT_FIRST_BYTE_TIMEOUT_MS,
		});
	const sse = new SseHubImpl();
	const accounts = overrides.accounts ?? makeAccountsStore();
	const sessions = overrides.sessions ?? createSessionStore({ now: fixedNow });
	const loginAttempts = createLoginAttempts({ now: fixedNow });
	// The context reads its settings through the store, so a test that changes one setting changes the store's own object.
	const settings = overrides.settings ?? makeSettings();
	const context = createContext({
		settings,
		accounts,
		constants: makeConstants(),
		settingsStore: staticSettingsStore(settings),
		secrets: new MemorySecretsStore(),
		paths: makePaths("/tmp/control-test"),
		webDir: WEB_DIR,
		files,
		logger: new Logger("error", () => {}, null),
		logs: createLogBuffer(),
		stagedInputs,
		auth: new Auth({
			accounts,
			sessions,
			loginAttempts,
			now: fixedNow,
			config: { sessionHours: 1, maxLoginAttempts: 5, lockoutMinutes: 15 },
		}),
		sse,
		massed,
		billing,
		credentials: overrides.credentials ?? credentials,
		ssh,
		tunnels,
		queue,
		admission,
		hostStatus,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		engine,
		contentProxy,
		prerequisites: new MutablePrerequisiteState(),
		controlKeyRegistration: new MutableControlKeyRegistrationState(),
		fetch: fetchImpl,
		now: fixedNow,
		...overrides,
	});
	return {
		context,
		accounts,
		sessions,
		massed,
		billing,
		ssh,
		tunnels,
		admission,
		hostStatus,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		engine,
		fetch,
		files,
		sse,
		stagedInputs,
	};
}

// The whole set of in-memory dependencies buildApp requires, so a test that wants an app over fakes overrides the one or two it is about instead of assembling every store again.
export function makeAppDeps(overrides: Partial<AppDeps> = {}): AppDeps {
	const constants = overrides.constants ?? makeConstants();
	const paths = overrides.paths ?? makePaths("/control-test");
	const configFiles = overrides.configFiles ?? makeConfigFiles();
	const secrets = overrides.secrets ?? new MemorySecretsStore();
	// The settings store derives the SSH key's public line from a stored secret, so the default one reads the same secret store the app is given.
	const settingsStore = overrides.settingsStore ?? createRuntimeSettingsStore({
		path: paths.runtimeConfigPath,
		files: configFiles,
		secrets,
		secretsDir: paths.secrets,
		defaults: defaultRuntimeSettings(),
	});
	const settings = overrides.settings ?? makeSettings();
	const accounts = overrides.accounts ?? makeAccountsStore();
	const sessions = overrides.sessions ?? createSessionStore({ now: fixedNow });
	const now = overrides.now ?? fixedNow;
	const queue = overrides.queue ?? createJobStore({ now });
	const provisioner = overrides.provisioner ?? new FakeProvisioner();
	const fetch = overrides.fetch ?? new FakeFetch().fetch;
	const stagedInputs = overrides.stagedInputs ?? createStagedInputBytes();
	const telaApiKey =
		overrides.telaApiKey ??
		createTelaApiKey({
			path: paths.telaApiKeyPath,
			files: configFiles,
			randomKey: () => "b".repeat(64),
		});
	const deps: AppDeps = {
		settings,
		constants,
		settingsStore,
		secrets,
		accounts,
		sessions,
		configFiles,
		paths,
		webDir: WEB_DIR,
		files: overrides.files ?? new FakeFileAccess(),
		logger: new Logger("error", () => {}, null),
		logs: createLogBuffer(),
		contentProxy: createContentProxy({
			fetch,
			baseUrl: () => "http://tela.test",
			apiKey: () => telaApiKey.telaApiKey(),
			maxStreamBytes: MAX_MEDIA_BYTES,
			maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
			firstByteTimeoutMs: CONTENT_FIRST_BYTE_TIMEOUT_MS,
		}),
		records: createInstanceRecordStore({ path: paths.instancePath, files: configFiles, now }),
		stagedInputs,
		auth: new Auth({
			accounts,
			sessions,
			loginAttempts: createLoginAttempts({ now }),
			now,
			config: {
				sessionHours: constants.web.sessionHours,
				maxLoginAttempts: constants.security.maxLoginAttempts,
				lockoutMinutes: constants.security.lockoutMinutes,
			},
		}),
		sse: new SseHubImpl(),
		massed: new FakeMassed(),
		billing: new FakeBilling(),
		credentials: new FakeCredentialTester(),
		ssh: new FakeSsh(),
		tunnels: new FakeTunnel(),
		queue,
		admission: new FakeAdmission(),
		dispatcher: new FakeDispatcher(queue),
		adapters: new FakeAdapters(),
		provisioner,
		watchdog: new FakeWatchdog(provisioner),
		engine: new FakeEngine(),
		telaApiKey,
		prerequisites: new MutablePrerequisiteState(),
		hostStatus: new FakeHostStatus(),
		controlKeyRegistration: new MutableControlKeyRegistrationState(),
		fetch,
		now,
	};
	return { ...deps, ...overrides };
}

export function grantSession(sessions: SessionStore, userId: number, token: string): void {
	sessions.create(hashToken(token), userId, new Date(FAKE_NOW_MS + 3_600_000).toISOString());
}

export function enqueueJob(jobs: JobStore, ownerUserId: number, model: ModelId = "tela"): Job {
	const input: NewJob = { ownerUserId, model, kind: "t2va", params: {} };
	return jobs.enqueue(input);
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
