export type ModelId = "h3" | "qwen" | "comfy";

export type JobStatus =
	| "queued"
	| "running"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type InstanceStatus =
	| "launching"
	| "booting"
	| "ready"
	| "tearing-down"
	| "terminated"
	| "error";

export type VolumeStatus = "creating" | "active" | "deleting" | "error";

export type ArtifactKind = "models" | "image" | "cases";

export type ArtifactSourceName =
	| "massed-persistent"
	| "control-server"
	| "registry"
	| "hf-download";

export type ActivityKind =
	| "login"
	| "ui"
	| "submit"
	| "job-start"
	| "job-end"
	| "output-view"
	| "queue-reorder"
	| "instance-op";

export type OutputState = "copying" | "available" | "lost";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type TunnelName = "comfyui" | "h3" | "qwen";

export interface GpuSku {
	name: string;
	priceCentsPerHour: number;
	specs: {
		gpu?: string;
		vramGb?: number;
		vcpu: number;
		ramGb: number;
		localDiskGb: number;
	};
	regionsWithCapacityAvailable: string[];
	capacityAvailable: boolean;
}

export interface VmImage {
	id: number;
	name: string;
}

export interface MassedInstance {
	uuid: string;
	name: string;
	ip: string | null;
	username: string;
	status: string;
	osBooted: boolean;
	active: boolean;
	commandStartup: string;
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
	volumeIds?: string[];
}

export interface SshKey {
	id: string;
	name: string;
	publicKey: string;
}

export interface MassedClient {
	inventory(): Promise<GpuSku[]>;
	images(): Promise<VmImage[]>;
	listInstances(): Promise<MassedInstance[]>;
	getInstance(uuid: string): Promise<MassedInstance | null>;
	launch(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }>;
	restart(uuids: string[]): Promise<void>;
	terminate(uuids: string[]): Promise<void>;
	listSshKeys(): Promise<SshKey[]>;
	addSshKey(name: string, publicKey: string): Promise<SshKey>;
	deleteSshKey(id: string): Promise<void>;
	validateToken(): Promise<{
		valid: boolean;
		scope: "full-access" | "read-only" | "unknown";
	}>;
}

export interface BillingClient {
	balance(): Promise<
		{ status: "available"; cents: number } | { status: "unavailable"; reason: string }
	>;
	billingConfigured(): Promise<boolean>;
}

export interface Volume {
	id: string;
	name: string;
	status: VolumeStatus;
	statusMessage?: string;
	createdAt: string;
	mountPath: string;
	instanceGroup?: string;
	instanceGroupName?: string;
	canManage: boolean;
	attachedTo: string[];
	hiddenAttachedCount: number;
}

export interface VolumeStore {
	list(): Promise<Volume[]>;
	create(name: string): Promise<Volume>;
	delete(id: string): Promise<void>;
	resolveByName(name: string): Promise<Volume | undefined>;
	ensureActive(name: string): Promise<Volume>;
	attachForLaunch(name: string, allowInstance?: string): Promise<string>;
}

export interface ArtifactSource {
	readonly name: ArtifactSourceName;
	canServe(kind: ArtifactKind): boolean;
	fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void>;
}

export interface LaunchOptions {
	regionName?: string;
}

export interface Provisioner {
	ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord>;
	current(): InstanceRecord | null;
	refresh(): Promise<InstanceRecord>;
	restart(): Promise<InstanceRecord>;
	terminate(reason: string): Promise<void>;
	markIdle(idleSince: string | null): void;
	hostState(): HostState | null;
}

export interface ExclusiveGate {
	exclusive(): boolean;
	acquire(): boolean;
	release(): void;
}

export interface Watchdog {
	touch(userId: number, kind: ActivityKind): void;
	evaluate(now: number): WatchdogDecision;
	drainAndTeardown(reason: string, force?: boolean): Promise<boolean>;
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
	push(localDir: string, remoteDir: string): Promise<void>;
	copyFrom(remotePath: string, localPath: string): Promise<void>;
	close(): Promise<void>;
	on(event: "close", handler: () => void): void;
}

export interface Tunnel {
	open(spec: TunnelSpec): Promise<TunnelHandle>;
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
	setStatus(id: string, status: JobStatus, patch?: Partial<Job>): void;
	cancel(id: string): boolean;
	depth(): number;
	username(userId: number): string;
}

export interface Dispatcher {
	start(): void;
	stop(): void;
	pump(): Promise<void>;
}

export interface Admission {
	admit(job: Job): Promise<AdmissionResult>;
}

export type AdmissionResult =
	| { ok: true }
	| { ok: false; reason: "vram" | "model-down" | "instance-down"; detail: string };

export interface ModelAdapter {
	readonly model: ModelId;
	preflight(): Promise<void>;
	submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle>;
	poll(handle: AdapterHandle): Promise<AdapterProgress>;
	cancel(handle: AdapterHandle): Promise<void>;
	collect(handle: AdapterHandle): Promise<OutputRef[]>;
	resume?(job: Job, ctx: AdapterContext): AdapterHandle | null;
	release?(handle: AdapterHandle): void;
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
	volumeIds: string[];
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
}

export interface NewJob {
	ownerUserId: number;
	model: ModelId;
	kind: string;
	params: Record<string, unknown>;
	tag?: string | null;
	priority?: number;
}

export type JobFilter = {
	status?: JobStatus;
	model?: ModelId;
	ownerUserId?: number;
};

export interface OutputRef {
	id: number;
	jobId: string | null;
	ownerUserId: number;
	model: ModelId;
	filename: string;
	mime: string;
	sizeBytes: number | null;
	state: "copying" | "available" | "lost";
	localPath: string | null;
	persistentPath: string | null;
	createdAt: string;
}

export interface OutputView extends OutputRef {
	owner: string;
}

export interface JobView extends Job {
	owner: string;
	tag: string | null;
	outputs: OutputView[];
}

export interface ModelStatus {
	name: string;
	container: string;
	port: number;
	running: boolean;
	health: "ok" | "starting" | "down";
	vramUsedMb: number;
	vramUsedGb: number;
}

export interface HostModelState {
	name: string;
	running: boolean;
	health: "ok" | "starting" | "down";
}

export interface HostVolumeProgress {
	step: string;
	index: number;
	total: number;
}

export interface HostVolumeState {
	name: string;
	mounted: boolean;
	populated: boolean;
	state: "empty" | "populating" | "populated" | "error";
	populatedAt: string | null;
	syncedAt: string | null;
	progress: HostVolumeProgress | null;
}

export interface HostState {
	phase: string;
	ready: boolean;
	error: string | null;
	models: HostModelState[];
	volume?: HostVolumeState | null;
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
	models: ModelStatus[];
	volume: HostVolumeState | null;
	queueDepth: number;
	spendCents: number | null;
	prerequisites: PrerequisiteReport | null;
}

export interface Tool {
	id: string;
	name: string;
	path: string;
	description?: string;
}

export interface AdapterContext {
	baseUrl(port: number): string;
	mediaMount: string;
	outputsDir: string;
	fetch: typeof fetch;
	now(): string;
	signal: AbortSignal;
	log(stream: "stdout" | "stderr", line: string): void;
	progress(patch: Partial<AdapterProgress>): void;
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
}

export interface ExecOptions {
	timeoutMs?: number;
	cwd?: string;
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
	| { phase: "awaiting"; jobId: string; remoteId: string | null }
	| { phase: "collecting"; jobId: string };

export interface User {
	id: number;
	username: string;
	passwordHash: string;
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

export interface Output {
	id: number;
	jobId: string | null;
	ownerUserId: number;
	model: ModelId;
	filename: string;
	mime: string;
	sizeBytes: number | null;
	state: OutputState;
	localPath: string | null;
	persistentPath: string | null;
	createdAt: string;
}

export type OutputFilter = {
	ownerUserId?: number;
	model?: ModelId;
	jobId?: string;
	state?: OutputState;
};

export interface Activity {
	id: number;
	userId: number | null;
	kind: ActivityKind;
	detail: string | null;
	ts: string;
}

export interface ArtifactRecord {
	id: string;
	kind: ArtifactKind;
	strategy: ArtifactSourceName;
	location: string;
	sizeBytes: number | null;
	checksum: string | null;
	updatedAt: string;
}

export interface JobSubmit {
	model: ModelId;
	kind: string;
	params: Record<string, unknown>;
}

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
	| { type: "instance.teardown"; synced: boolean; detail: string }
	| { type: "watchdog.reminder"; minutesRemaining: number; deadline: string };

export interface WebRuntimeSettings {
	publicOrigin: string;
	sessionHours: number;
}

export interface WebSettings extends WebRuntimeSettings {
	host: string;
	port: number;
	trustProxy: boolean;
}

export interface MassedRuntimeSettings {
	baseUrl: string;
	regionName: string;
	productName: string;
	imageId: number | null;
	imageName: string | null;
	volumeName: string;
	instanceNamePrefix: string;
	sshKeyName: string | null;
	inventoryPollSec: number;
	launchTimeoutSec: number;
}

export interface MassedSettings extends MassedRuntimeSettings {
	token: string | null;
}

export interface ProvisionSettings {
	bootTimeoutSec: number;
	sshTimeoutSec: number;
	teardownTimeoutSec: number;
}

export interface WatchdogSettings {
	idleMinutes: number;
	reminderMinutes: number[];
	pollIntervalSec: number;
	activityDebounceSec: number;
}

export interface StorageSettings {
	localRoot: string;
	persistentMount: string;
	artifactsDir: string;
	outputCopyTimeoutSec: number;
	syncTimeoutSec: number;
}

export interface ArtifactConfig {
	source: ArtifactSourceName;
}

export type ArtifactsSettings = Record<ArtifactKind, ArtifactConfig>;

export interface QueueSettings {
	concurrency: number;
	maxDepth: number;
	defaultTimeoutSec: number;
	maxAttempts: number;
}

export interface SecuritySettings {
	maxLoginAttempts: number;
	lockoutMinutes: number;
}

export interface SshTunnels {
	comfyui: number;
	h3: number;
	qwen: number;
}

export interface SshRuntimeSettings {
	user: string;
	port: number;
	knownHostsPath: string | null;
	connectTimeoutSec: number;
	keepaliveSec: number;
	tunnels: SshTunnels;
}

export interface SshSettings extends SshRuntimeSettings {
	privateKeyPath: string | null;
}

export interface HostSettings {
	payloadDir: string;
	bootstrapScript: string;
	upScript: string;
	teardownScript: string;
	statusScript: string;
}

export interface DeploymentSettings {
	host: string;
	port: number;
	trustProxy: boolean;
}

export interface RuntimeSettings {
	web: WebRuntimeSettings;
	massed: MassedRuntimeSettings;
	provision: ProvisionSettings;
	watchdog: WatchdogSettings;
	storage: StorageSettings;
	artifacts: ArtifactsSettings;
	queue: QueueSettings;
	security: SecuritySettings;
	ssh: SshRuntimeSettings;
	host: HostSettings;
}

export interface Settings {
	web: WebSettings;
	massed: MassedSettings;
	provision: ProvisionSettings;
	watchdog: WatchdogSettings;
	storage: StorageSettings;
	artifacts: ArtifactsSettings;
	queue: QueueSettings;
	security: SecuritySettings;
	ssh: SshSettings;
	host: HostSettings;
}
