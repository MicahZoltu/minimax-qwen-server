import type { ModelId, TunnelName } from "./model-identity.ts";

export type { ModelId, TunnelName } from "./model-identity.ts";

export type JobStatus =
	| "queued"
	| "running"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type NonTerminalJobStatus = "queued" | "running" | "interrupted";

export type TerminalJobStatus = Exclude<JobStatus, NonTerminalJobStatus>;

export function isTerminalJobStatus(status: JobStatus): status is TerminalJobStatus {
	return status === "completed" || status === "failed" || status === "cancelled";
}

export type InstanceStatus =
	| "launching"
	| "booting"
	| "ready"
	| "tearing-down"
	| "terminated"
	| "error";

// A completed job holding an engine video id is the output, and every such output reads available: the control plane stores no bytes, so a video the engine no longer holds is answered as gone when it is asked for rather than by a state of its own.
export type OutputState = "available";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface GpuSku {
	name: string;
	priceCentsPerHour: number;
	specs: {
		vcpu: number;
		ramGb: number;
		localDiskGb: number;
	};
	regionsWithCapacityAvailable: string[];
	capacityAvailable: boolean;
	// The servers the vendor reported as available for this product, or null when it answered only whether capacity is available: a yes-or-no verdict is not a count, so the availability reading sums these and never derives a number from one.
	serversAvailable: number | null;
}

export interface MassedInstance {
	uuid: string;
	name: string;
	ip: string | null;
	username: string | null;
	status: string;
	osBooted: boolean;
	active: boolean;
	image: string;
	product: { name: string; priceHr: number; finalPriceHr: number };
}

export interface LaunchSpec {
	imageId: number;
	productName: string;
	regionName: string;
	instanceName?: string;
	command?: string;
	sshKeys?: string[];
}

export interface SshKey {
	id: string;
	name: string;
	publicKey: string | null;
}

export interface MassedClient {
	inventory(): Promise<GpuSku[]>;
	getInstance(uuid: string): Promise<MassedInstance | null>;
	launch(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }>;
	restart(uuids: string[]): Promise<void>;
	terminate(uuids: string[]): Promise<void>;
	createSshKey(name: string, publicKey: string): Promise<void>;
	listSshKeys(options?: { retry?: boolean }): Promise<SshKey[]>;
	validateToken(): Promise<{ valid: boolean }>;
}

// A balance the vendor cannot report is unavailable with its reason rather than zero, so no caller can render an unknown amount as an amount.
export type BillingBalance =
	| { status: "available"; cents: number }
	| { status: "unavailable"; reason: string };

export interface BillingClient {
	balance(): Promise<BillingBalance>;
}

// A failed check of a candidate secret before the control plane stores it: each failure names the check it belongs to, so two failing checks read as two errors the operator can tell apart.
export interface CredentialFailure {
	// The row's own identity on the dashboard's failure list: the check's group label and the subject that failed, because one check can fail for several repositories at once.
	key: string;
	check: string;
	detail: string;
}

// The secrets whose candidate value a vendor is asked about before it is stored; the SSH private key is proved by the launch that reaches an instance with it rather than by a vendor read.
export type TestableSecretName = "massedToken" | "hfToken";

// Tests a candidate secret against the vendor that issues it: one failure per check that failed, and an empty list for a credential that works for what this deployment uses it for.
export interface CredentialTester {
	test(name: TestableSecretName, value: string): Promise<CredentialFailure[]>;
}

export interface LaunchOptions {
	regionName?: string;
}

// A restart answers its caller once the vendor accepted the reboot and hands the boot back to await separately, so a request in front of a slow boot is not held open; the awaited vendor `restart` RPC is retried with backoff that honours `Retry-After`, so a slow vendor answer can still hold the request.
// The boot behind `settled` resolves on a classified failure too, with the record already settled in error or terminated.
// It also rejects on a programming defect and on a `ProvisionError` from `requireUuid()` in `pollBoot` or from `currentRecord()`, which `awaitReady`'s catch settles into a booting record before rethrowing; an unconsumed rejection reaches handleUnhandledRejection and exits the process, so a caller that drops `settled` must attach a handler to it instead, as the instance route's `reportBootFailure` does, logging a `ProvisionError` at warn.
export type RestartStart =
	| { kind: "refused"; error: Error }
	| { kind: "restarting"; settled: Promise<InstanceRecord> };

export interface Provisioner {
	ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord>;
	current(): InstanceRecord | null;
	// `current()` answers null for a record the control plane has torn down, so the instance view reads the failure that settled the last instance here instead of losing it at the teardown.
	settledError(): string | null;
	refresh(): Promise<InstanceRecord>;
	startRestart(): Promise<RestartStart>;
	terminate(reason: string): Promise<void>;
	// Tears the instance down and keeps the reason on the row, for a record nothing could finish; no caller reads the settled record back.
	terminateAndFail(reason: string): Promise<unknown>;
	// Reports whether this process is driving the current record's launch or boot, so a launching or booting record nothing drives can be told from one still making progress.
	bootInFlight(): boolean;
	// Asks the instance what it holds and pushes the payload archive and the secrets document again when it lost what it was given, bounded; an abandoned outcome means the instance cannot be made to serve.
	reconcileHostDelivery(): Promise<HostDeliveryReconcile>;
	markIdle(idleSince: string | null): void;
}

// The outcome of asking an instance whether it still holds the payload archive and the secrets document it was given: nothing to do, a fresh push landed, or the payload could not be made to land and the paid instance is abandoned with the reason recorded.
export type HostDeliveryReconcile =
	| { kind: "none"; reason: string }
	| { kind: "delivered" }
	| { kind: "abandoned"; reason: string };

export interface ExclusiveGate {
	exclusive(): boolean;
	acquire(): boolean;
	release(): void;
}

export type TeardownOutcome =
	| { kind: "terminated" }
	| {
			kind: "busy";
			reason: "already-tearing-down" | "queued-work" | "work-admitted";
			detail: string;
	  }
	| { kind: "drain-timeout"; detail: string };

export interface Watchdog {
	// Marks activity at the current clock reading, which is what the idle decision resets the termination deadline to.
	touch(): void;
	evaluate(now: number): WatchdogDecision;
	// The moment the idle decision would terminate the current instance, read from the same last activity it reads, or null while no instance is subject to the idle window.
	idleDeadline(): number | null;
	drainAndTeardown(reason: string, force?: boolean): Promise<TeardownOutcome>;
	start(): void;
	stop(): void;
}

export interface WatchdogDecision {
	action: "none" | "remind" | "teardown";
	idleMs: number;
	queueDepth: number;
	reason: string;
}

export interface SshTransport {
	connect(target: SshTarget): Promise<void>;
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
	close(): Promise<void>;
	on(event: "close", handler: () => void): void;
}

export interface Tunnel {
	openNamed(target: SshTarget, name: TunnelName): Promise<TunnelHandle>;
	closeAll(): Promise<void>;
}

export interface QueueStore {
	enqueue(input: NewJob): Job;
	list(filter?: JobFilter): Job[];
	get(id: string): Job | null;
	next(): Job | null;
	claimNext(): Job | null;
	reorder(id: string, position: number): void;
	setStatus(id: string, status: NonTerminalJobStatus, patch?: JobPatch): boolean;
	settle(id: string, status: TerminalJobStatus, patch?: JobPatch): boolean;
	cancel(id: string): boolean;
	depth(): number;
}

export interface Dispatcher {
	start(): void;
	stop(): void;
	pump(): Promise<void>;
}

export type CancelOutcome = "cancelled" | "stopping" | "finished";

export type RequeueOutcome =
	| { kind: "requeued"; job: Job }
	| { kind: "exhausted"; job: Job }
	| { kind: "refused"; job: Job };

export interface Admission {
	admit(job: Job): Promise<AdmissionResult>;
}

export type AdmissionResult =
	| { ok: true }
	| { ok: false; reason: "vram" | "model-down" | "instance-down" | "gpu-probe-failed" | "status-probe-failed"; detail: string };

export interface ModelAdapter {
	readonly model: ModelId;
	preflight(): Promise<void>;
	submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle>;
	poll(handle: AdapterHandle): Promise<AdapterProgress>;
	cancel(handle: AdapterHandle): Promise<void>;
	resume?(job: Job, ctx: AdapterContext): AdapterHandle | null;
	release?(handle: AdapterHandle): void;
}

export interface EngineHealth {
	ok: boolean;
	abiVersion: number | null;
	residency: Record<string, unknown>;
}

export interface EngineHealthProbe {
	health(): Promise<EngineHealth | null>;
}

export interface InstanceRecord {
	uuid: string;
	name: string;
	productName: string;
	region: string;
	imageId: number;
	ip: string | null;
	sshUser: string | null;
	status: InstanceStatus;
	osBooted: boolean;
	active: boolean;
	degraded: boolean;
	priceCentsPerHour: number | null;
	launchWarning: string | null;
	launchedAt: string | null;
	readyAt: string | null;
	idleSince: string | null;
	terminatedAt: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface InstanceView {
	uuid: string | null;
	status: InstanceStatus | "absent";
	derived: "busy" | "idle" | null;
	degraded: boolean;
	ip: string | null;
	productName: string | null;
	priceCentsPerHour: number | null;
	launchedAt: string | null;
	readyAt: string | null;
	idleSince: string | null;
	// The moment the idle watchdog would terminate this instance, or null while no instance is subject to the idle window; the dashboard counts down to this deadline rather than to one of its own.
	idleDeadline: string | null;
	// The length of that window, so the countdown reads its colour against the window the watchdog enforces.
	idleTimeoutMs: number;
	// The time left until idleDeadline as of this reading, so a browser whose own clock is behind the control plane's counts down from the moment it received the answer rather than from its own clock.
	idleRemainingMs: number | null;
	// A record the control plane tore down keeps its vendor id, so the view carries the termination time that tells a reader the instance behind that id is gone.
	terminatedAt: string | null;
	launchWarning: string | null;
	lastError: string | null;
}

export interface Job {
	id: string;
	ownerUserId: number;
	model: ModelId;
	kind: string;
	status: JobStatus;
	position: number;
	params: Record<string, unknown>;
	remoteId: string | null;
	outputId: number | null;
	error: string | null;
	attempt: number;
	submittedAt: string;
	admittedAt: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	deletedAt: string | null;
}

export interface NewJob {
	ownerUserId: number;
	model: ModelId;
	kind: string;
	params: Record<string, unknown>;
	tag?: string | null;
	priority?: number;
}

// A job row patch that cannot carry a status, so the only way to change a job's status is the guarded moveJob writer, which refuses to leave a terminal status.
export type JobPatch = Partial<Omit<Job, "status">> & { status?: never };

export type JobFilter = {
	status?: JobStatus;
	model?: ModelId;
	ownerUserId?: number;
};

// What every API surface carries about an output: the engine video id behind it is hidden implementation, so no response and no event names it.
export interface OutputView {
	id: number;
	jobId: string;
	ownerUserId: number;
	owner: string;
	model: ModelId;
	filename: string;
	mime: string;
	sizeBytes: number | null;
	state: OutputState;
	createdAt: string;
}

export interface JobView extends Job {
	owner: string;
	tag: string | null;
	outputs: OutputView[];
}

// The host status document has one model shape, so the readers of status.sh and the status snapshot report the same fields.
export interface HostModelState {
	name: string;
	container: string;
	port: number;
	running: boolean;
	health: "ok" | "starting" | "down";
	vramUsedMb: number;
	vramUsedGb: number;
}

export interface HostState {
	phase: string;
	step: string | null;
	ready: boolean;
	error: string | null;
	guardOk: boolean;
	admit: boolean;
	models: HostModelState[];
}

export interface PrerequisiteItem {
	name: string;
	ok: boolean;
	detail: string;
}

export interface PrerequisiteReport {
	ok: boolean;
	checkedAt: string | null;
	items: PrerequisiteItem[];
}

export interface StatusSnapshot {
	instance: InstanceView;
	models: HostModelState[];
	// A failed host status read leaves the model rows empty, so the redacted reason it failed rides in the snapshot the Logs view prints; null means the read either answered or did not run.
	modelsReadReason: string | null;
	queueDepth: number;
	// The shared instance serves every user, so these counts span every owner's jobs rather than the caller's own: pendingJobs totals queued, running, and interrupted jobs, which the three individual counts name.
	pendingJobs: number;
	runningJobs: number;
	interruptedJobs: number;
	spendCents: number | null;
	prerequisites: PrerequisiteReport | null;
}

export interface AdapterContext {
	fetch: typeof fetch;
	now(): string;
	signal: AbortSignal;
}

export interface AdapterHandle {
	jobId: string;
	model: ModelId;
	remoteId: string | null;
}

export interface AdapterProgress {
	status: JobStatus;
	current: number | null;
	total: number | null;
	step: string | null;
}

export interface SshTarget {
	host: string;
	user: string;
	port: number;
	privateKeyPath: string;
	// The name the instance's host key is pinned under, which is the instance uuid: Massed reuses instance addresses across launches and a reused address presents a different host key, so an entry keyed on the address would conflict with the next instance to receive it.
	hostKeyAlias: string;
}

export interface ExecOptions {
	timeoutMs?: number;
	cwd?: string;
	// Bytes delivered to the command on standard input; a connection that carries them carries a credential, so its host key is only ever verified against a pin an earlier connection recorded.
	stdin?: Uint8Array;
	// Whether this connection may record a host key the known-hosts file does not hold yet; only a connection that carries no credential sets it.
	acceptNewHostKey?: boolean;
}

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface TunnelSpec {
	localPort: number;
	remotePort: number;
}

export interface TunnelHandle {
	localPort: number;
	close(): Promise<void>;
}

export type DispatcherPhase =
	| { phase: "idle"; instance: InstanceStatus | "absent" }
	| { phase: "admission_wait"; jobId: string; reason: string; retryAt: string }
	| { phase: "dispatching"; jobId: string }
	| { phase: "awaiting"; jobId: string; remoteId: string | null };

export interface User {
	id: number;
	username: string;
	passwordHash: string;
	telaSecretHash: string | null;
	telaSecretCreatedAt: string | null;
	isAdmin: boolean;
	disabled: boolean;
	mustChangePassword: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface Session {
	tokenHash: string;
	userId: number;
	expiresAt: string;
	createdAt: string;
	lastSeenAt: string;
}

export interface LoginAttempt {
	clientKey: string;
	count: number;
	lockedUntil: string | null;
}

// An output is a completed job holding its engine video id: the control plane stores no bytes, so the output list is derived from the jobs and the content routes proxy to that video id.
export interface Output {
	id: number;
	jobId: string;
	ownerUserId: number;
	model: ModelId;
	filename: string;
	mime: string;
	sizeBytes: number | null;
	state: OutputState;
	createdAt: string;
	videoId: string;
}

export type OutputFilter = {
	ownerUserId?: number;
	model?: ModelId;
	jobId?: string;
	state?: OutputState;
};

export type SseEvent =
	| { type: "queue.updated"; jobs: JobView[]; depth: number }
	| {
			type: "job.updated";
			jobId: string;
			status: JobStatus;
			admittedAt: string | null;
			startedAt: string | null;
			finishedAt: string | null;
			error: string | null;
	  }
	| {
			type: "job.progress";
			jobId: string;
			current: number | null;
			total: number | null;
			step: string | null;
	  }
	| { type: "output.updated"; output: OutputView }
	| { type: "admission"; jobId: string; ok: boolean; reason: string; detail: string }
	| { type: "instance.status"; status: InstanceStatus }
	| { type: "instance.deadline"; deadline: string; remainingMs: number }
	| { type: "watchdog.reminder"; minutesRemaining: number; deadline: string };

export interface WebRuntimeSettings {
	publicOrigin: string;
}

export interface MassedRuntimeSettings {
	// An optional key the operator registered with Massed out of band and wants attached to every instance so they can SSH in for troubleshooting; null attaches no extra key.
	extraSshKeyName: string | null;
}

export interface MassedSettings extends MassedRuntimeSettings {
	token: string | null;
}

export interface TelaRuntimeSettings {
	// null runs the engine on its base checkpoint with no LoRA.
	loraUrl: string | null;
	loraStrength: number;
	// A null sampler, sigmaKnots, steps, shift, or cfg leaves that engine flag off the command.
	sampler: string | null;
	// Upstream reads --knots and --steps as mutually exclusive with the last flag winning, so the two cannot both be set.
	sigmaKnots: string | null;
	steps: number | null;
	shift: string | null;
	cfg: number | null;
}

export type SshTunnels = Record<TunnelName, number>;

// Only a private key the control plane generated itself is registered and attached under the control-plane key name; a key the operator supplied is theirs and is attached only when they name it in massed.extraSshKeyName.
export type SshKeyOwner = "control-plane" | "operator" | "none";

export interface SshSettings {
	privateKeyPath: string | null;
	keyOwner: SshKeyOwner;
	// The public line of the stored private key, whichever side supplied it, which is the key every instance has to be reachable with; it is null when no key is stored or this build cannot derive a line from it.
	storedPublicKeyLine: string | null;
}

export interface RuntimeSettings {
	web: WebRuntimeSettings;
	massed: MassedRuntimeSettings;
	tela: TelaRuntimeSettings;
}

export interface Settings {
	web: WebRuntimeSettings;
	massed: MassedSettings;
	ssh: SshSettings;
	tela: TelaRuntimeSettings;
}
