import { artifactsBaseUrl, hostScriptPath } from "../config.ts";
import { newId } from "../db.ts";
import type { Store } from "../db.ts";
import { parseJsonText } from "../json.ts";
import type { LaunchSecrets } from "../launch-secrets.ts";
import { Logger, errorMessage } from "../logger.ts";
import {
	MassedApiError,
	MassedBillingError,
	MassedConflictError,
	MassedNotFoundError,
	MassedPermissionError,
	MassedTimeoutError,
	MassedTransportError,
	MassedValidationError,
	isMassedError,
	isRecord,
} from "../massed/types.ts";
import { isSshError, shellQuote, type Sleep } from "../remote/ssh.ts";
import type { SettingsProvider } from "../settings.ts";
import type {
	ArtifactsSettings,
	GpuSku,
	HostModelState,
	HostState,
	HostVolumeProgress,
	HostVolumeState,
	InstanceRecord,
	InstanceStatus,
	InstanceView,
	LaunchOptions,
	LaunchSpec,
	MassedClient,
	MassedInstance,
	Provisioner,
	Settings,
	SseEvent,
	SshKey,
	SshTarget,
	SshTransport,
	Tunnel,
	VmImage,
	VolumeStore,
} from "../types.ts";

export type { HostModelState, HostState, HostVolumeProgress, HostVolumeState } from "../types.ts";

export type ProvisionFailure =
	| "billing"
	| "permission"
	| "validation"
	| "conflict"
	| "volume"
	| "capacity"
	| "product"
	| "image"
	| "ssh-key"
	| "boot"
	| "ssh"
	| "tunnel"
	| "teardown"
	| "transport";

export class ProvisionError extends Error {
	readonly kind: ProvisionFailure;
	readonly retryable: boolean;

	constructor(
		kind: ProvisionFailure,
		message: string,
		options: { retryable?: boolean; cause?: unknown } = {},
	) {
		super(message, { cause: options.cause });
		this.name = new.target.name;
		this.kind = kind;
		this.retryable = options.retryable ?? false;
	}
}

export interface InstanceEventSink {
	emit(event: SseEvent): void;
}

export interface ProvisionerDeps {
	store: Store;
	massed: MassedClient;
	volumes: VolumeStore;
	ssh: SshTransport;
	tunnels: Tunnel;
	settings: Settings;
	settingsProvider: SettingsProvider | null;
	hub: InstanceEventSink | null;
	logger: Logger;
	clock: () => number;
	sleep: Sleep;
	random: () => number;
	sessionId: string;
	instanceName?: string;
	pollIntervalMs?: number;
	maxLaunchAttempts?: number;
	maxTeardownAttempts?: number;
	launchSecrets?: LaunchSecrets;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_LAUNCH_ATTEMPTS = 4;
const DEFAULT_MAX_TEARDOWN_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;
const SSH_PROBE_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 30_000;
const CONTAINER_RECOVER_TIMEOUT_MS = 600_000;

const ARTIFACT_KINDS = ["models", "image"] as const;

export interface LaunchCommandOptions {
	payloadDir: string;
	bootstrapScript?: string;
	env?: Record<string, string>;
	launchToken?: string | null;
}

export function buildLaunchCommand(
	controlUrl: string,
	sessionId: string,
	options: LaunchCommandOptions,
): string {
	const base = controlUrl.replace(/\/+$/, "");
	const payloadDir = options.payloadDir;
	const bootstrap = hostScriptPath(payloadDir, options.bootstrapScript ?? "host/bootstrap.sh");
	const env: Record<string, string> = {
		...options.env,
		MASSED_CP_URL: base,
		HOST_SESSION_ID: sessionId,
		HOST_LAUNCH_TOKEN: options.launchToken ?? "",
	};
	const inner =
		`set -euo pipefail; curl -fsSL -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$MASSED_CP_URL/host/payload.tar.gz" -o /tmp/host-payload.tar.gz; mkdir -p ${shellQuote(payloadDir)}; tar -xzf /tmp/host-payload.tar.gz -C ${shellQuote(payloadDir)}; exec bash ${shellQuote(bootstrap)}`;
	const prefix = Object.entries(env)
		.map(([key, value]) => `${key}=${shellQuote(value)}`)
		.join(" ");
	return `${prefix} bash -lc ${shellQuote(inner)}`;
}

export function parseHostState(text: string): HostState {
	const parsed = parseJsonText(text);
	if (parsed.kind === "not-json") {
		throw new ProvisionError("ssh", `status.sh output was not valid JSON: ${parsed.description}`);
	}
	const payload = isRecord(parsed.value) ? parsed.value : {};
	const host = isRecord(payload.host) ? payload.host : {};
	const models: HostModelState[] = [];
	if (Array.isArray(payload.models)) {
		for (const entry of payload.models) {
			if (!isRecord(entry)) continue;
			if (typeof entry.name !== "string") continue;
			const health =
				entry.health === "ok" || entry.health === "starting" || entry.health === "down"
					? entry.health
					: "down";
			models.push({ name: entry.name, running: entry.running === true, health });
		}
	}
	return {
		phase: typeof host.phase === "string" ? host.phase : "unknown",
		ready: host.ready === true,
		error: typeof host.error === "string" ? host.error : null,
		models,
		volume: parseHostVolume(host.volume),
	};
}

function isoOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function parseHostVolumeProgress(value: unknown): HostVolumeProgress | null {
	if (!isRecord(value)) return null;
	if (typeof value.step !== "string" || value.step.length === 0) return null;
	return {
		step: value.step,
		index: typeof value.index === "number" ? value.index : 0,
		total: typeof value.total === "number" ? value.total : 0,
	};
}

function parseHostVolume(value: unknown): HostVolumeState | null {
	if (!isRecord(value)) return null;
	const populated = value.populated === true;
	const state =
		value.state === "empty" ||
		value.state === "populating" ||
		value.state === "populated" ||
		value.state === "error"
			? value.state
			: populated
				? "populated"
				: "empty";
	return {
		name: typeof value.name === "string" ? value.name : "",
		mounted: value.mounted === true,
		populated,
		state,
		populatedAt: isoOrNull(value.populated_at),
		syncedAt: isoOrNull(value.synced_at),
		progress: parseHostVolumeProgress(value.progress),
	};
}

export function hasPersistentSource(artifacts: ArtifactsSettings): boolean {
	return ARTIFACT_KINDS.some((kind) => artifacts[kind].source === "massed-persistent");
}

export function toInstanceView(
	record: InstanceRecord | null,
	derived: "busy" | "idle" | null,
): InstanceView {
	if (record === null) {
		return {
			uuid: null,
			status: "absent",
			derived: null,
			degraded: false,
			ip: null,
			productName: null,
			priceCentsPerHour: null,
			launchedAt: null,
			readyAt: null,
			idleSince: null,
			launchWarning: null,
			lastError: null,
		};
	}
	return {
		uuid: record.uuid.length > 0 ? record.uuid : null,
		status: record.status,
		derived,
		degraded: record.degraded,
		ip: record.ip,
		productName: record.productName.length > 0 ? record.productName : null,
		priceCentsPerHour: record.priceCentsPerHour,
		launchedAt: record.launchedAt,
		readyAt: record.readyAt,
		idleSince: record.idleSince,
		launchWarning: record.launchWarning,
		lastError: record.lastError,
	};
}

interface Classified {
	kind: ProvisionFailure;
	message: string;
	retryable: boolean;
}

function classifyMassedError(error: unknown): Classified {
	const message = errorMessage(error);
	if (error instanceof MassedBillingError) return { kind: "billing", message, retryable: false };
	if (error instanceof MassedPermissionError) {
		return { kind: "permission", message, retryable: false };
	}
	if (error instanceof MassedValidationError) {
		return { kind: "validation", message, retryable: false };
	}
	if (error instanceof MassedConflictError) {
		return { kind: "conflict", message, retryable: false };
	}
	if (error instanceof MassedTransportError) return { kind: "transport", message, retryable: true };
	if (error instanceof MassedApiError) {
		return { kind: "transport", message, retryable: error.retryable };
	}
	// Every remaining MassedError (for example a decode failure) is a response-level failure; anything that is not a MassedError is a programming error and propagates rather than being mislabeled as transport.
	if (isMassedError(error)) return { kind: "transport", message, retryable: false };
	throw error;
}

function blankRecord(now: string): InstanceRecord {
	return {
		uuid: "",
		name: "",
		productName: "",
		region: "",
		imageId: 0,
		ip: null,
		sshUser: null,
		status: "launching",
		osBooted: false,
		active: false,
		degraded: false,
		priceCentsPerHour: null,
		volumeIds: [],
		launchWarning: null,
		launchedAt: null,
		readyAt: null,
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: now,
		updatedAt: now,
	};
}

export class InstanceProvisioner implements Provisioner {
	private readonly store: Store;
	private readonly massed: MassedClient;
	private readonly volumes: VolumeStore;
	private readonly ssh: SshTransport;
	private readonly tunnels: Tunnel;
	private readonly baseSettings: Settings;
	private readonly settingsProvider: SettingsProvider | null;
	private readonly hub: InstanceEventSink | null;
	private readonly log: Logger;
	private readonly clock: () => number;
	private readonly sleep: Sleep;
	private readonly random: () => number;
	private readonly sessionId: string;
	private readonly instanceNameOverride: string | null;
	private readonly pollIntervalMs: number;
	private readonly maxLaunchAttempts: number;
	private readonly maxTeardownAttempts: number;
	private readonly launchSecrets: LaunchSecrets | null;
	private readonly recovered = new Set<string>();

	private record: InstanceRecord | null = null;
	private regionOverride: string | null = null;
	private lastHostState: HostState | null = null;

	constructor(deps: ProvisionerDeps) {
		this.store = deps.store;
		this.massed = deps.massed;
		this.volumes = deps.volumes;
		this.ssh = deps.ssh;
		this.tunnels = deps.tunnels;
		this.baseSettings = deps.settings;
		this.settingsProvider = deps.settingsProvider;
		this.hub = deps.hub;
		this.log = deps.logger;
		this.clock = deps.clock;
		this.sleep = deps.sleep;
		this.random = deps.random;
		this.sessionId = deps.sessionId;
		this.instanceNameOverride = deps.instanceName ?? null;
		this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.maxLaunchAttempts = deps.maxLaunchAttempts ?? DEFAULT_MAX_LAUNCH_ATTEMPTS;
		this.maxTeardownAttempts = deps.maxTeardownAttempts ?? DEFAULT_MAX_TEARDOWN_ATTEMPTS;
		this.launchSecrets = deps.launchSecrets ?? null;
	}

	private get settings(): Settings {
		return this.settingsProvider !== null ? this.settingsProvider.get() : this.baseSettings;
	}

	current(): InstanceRecord | null {
		const record = this.record ?? this.store.latestInstance();
		if (record === null) return null;
		this.record = record;
		return record.status === "terminated" ? null : record;
	}

	hostState(): HostState | null {
		return this.lastHostState;
	}

	async ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord> {
		if (opts?.regionName !== undefined && opts.regionName.length > 0) {
			this.regionOverride = opts.regionName;
		}
		const pendingError = this.pendingErrorRecord();
		if (pendingError !== null) return pendingError;
		const live = this.liveRecord();
		if (live === null) return this.launch();
		if (live.status === "ready" || live.status === "tearing-down") return live;
		if (live.status === "booting" && live.uuid.length > 0) return this.awaitReady();
		return this.launch();
	}

	markIdle(idleSince: string | null): void {
		const record = this.record ?? this.store.latestInstance();
		if (record === null || record.status !== "ready") return;
		if (record.idleSince === idleSince) return;
		this.record = record;
		this.persist({ idleSince });
	}

	async refresh(): Promise<InstanceRecord> {
		const record = this.record ?? this.store.latestInstance();
		if (record === null || record.uuid.length === 0) return this.ensureInstance();
		this.record = record;
		let instance: MassedInstance | null;
		try {
			instance = await this.massed.getInstance(record.uuid);
		} catch (error) {
			if (error instanceof MassedNotFoundError) {
				if (record.status === "tearing-down") {
					return this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false });
				}
				return this.persist({
					status: "error",
					active: false,
					lastError: "instance terminated out-of-band",
				});
			}
			if (!isMassedError(error)) throw error;
			const cls = classifyMassedError(error);
			throw new ProvisionError(cls.kind, cls.message, { retryable: cls.retryable, cause: error });
		}
		if (instance === null || !instance.active) {
			if (record.status === "tearing-down") {
				return this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false });
			}
			return this.persist({
				status: "error",
				active: false,
				lastError: "instance terminated out-of-band",
			});
		}
		if (record.status === "tearing-down") {
			await this.terminate("retry teardown");
			const terminated = this.record;
			if (terminated === null) {
				throw new ProvisionError("teardown", "terminate completed without an instance record");
			}
			return terminated;
		}
		const updated = this.persist({
			ip: instance.ip,
			osBooted: instance.osBooted,
			active: instance.active,
			sshUser: instance.username,
		});
		if (updated.status === "booting" && instance.osBooted && instance.active && instance.ip !== null) {
			return this.awaitReady();
		}
		return updated;
	}

	async restart(): Promise<InstanceRecord> {
		const record = this.record ?? this.store.latestInstance();
		if (record === null || record.uuid.length === 0) {
			throw new ProvisionError("boot", "no instance to restart");
		}
		await this.massed.restart([record.uuid]);
		this.persist({ status: "booting", readyAt: null, lastError: null });
		return this.awaitReady();
	}

	async terminate(reason: string): Promise<void> {
		const record = this.record ?? this.store.latestInstance();
		if (record === null) return;
		if (record.uuid.length === 0) {
			this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false, lastError: reason });
			return;
		}
		this.persist({ status: "tearing-down", lastError: null });
		let attempt = 0;
		for (;;) {
			try {
				await this.massed.terminate([record.uuid]);
				if (await this.confirmGone(record.uuid)) {
					this.persist({
						status: "terminated",
						terminatedAt: this.nowIso(),
						active: false,
						osBooted: false,
					});
					return;
				}
			} catch (error) {
				if (error instanceof MassedNotFoundError) {
					this.persist({
						status: "terminated",
						terminatedAt: this.nowIso(),
						active: false,
						osBooted: false,
					});
					return;
				}
				if (!isMassedError(error)) throw error;
				this.log.warn("terminate attempt failed", { attempt: attempt + 1, error: errorMessage(error) });
			}
			attempt += 1;
			if (attempt >= this.maxTeardownAttempts) {
				this.persist({ status: "tearing-down", lastError: `terminate failed: ${reason}` });
				throw new ProvisionError(
					"teardown",
					`terminate failed after ${attempt} attempts`,
					{ retryable: true },
				);
			}
			await this.sleep(this.backoff(attempt));
		}
	}

	private async launch(): Promise<InstanceRecord> {
		const previous = this.record ?? this.store.latestInstance();
		const allowInstance =
			previous !== null && previous.uuid.length > 0 ? previous.uuid : undefined;
		const regionName = this.regionOverride ?? this.settings.massed.regionName;
		this.record = blankRecord(this.nowIso());
		this.emitStatus("launching");

		let sku: GpuSku;
		let imageId: number;
		try {
			const target = await this.resolveTarget();
			sku = target.sku;
			imageId = target.imageId;
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			return this.failRecord(error.message);
		}

		this.persist({
			productName: sku.name,
			region: regionName,
			imageId,
			priceCentsPerHour: sku.priceCentsPerHour,
		});

		if (!sku.capacityAvailable) {
			return this.persist({
				status: "launching",
				lastError: `no capacity for ${sku.name}`,
			});
		}

		let volumeId: string | null = null;
		try {
			volumeId = await this.volumes.attachForLaunch(
				this.settings.massed.volumeName,
				allowInstance,
			);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			if (hasPersistentSource(this.settings.artifacts)) {
				return this.failRecord(`volume unavailable: ${errorMessage(error)}`);
			}
			this.log.warn("launching degraded without persistent volume", {
				error: errorMessage(error),
			});
		}
		if (volumeId !== null) this.persist({ volumeIds: [volumeId] });

		let sshKeyName: string;
		try {
			sshKeyName = await this.resolveSshKey();
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			return this.failRecord(error.message);
		}

		const instanceName = this.instanceNameOverride ?? this.deriveInstanceName();
		const launchToken = this.launchSecrets?.issue(this.sessionId) ?? null;
		const spec: LaunchSpec = {
			imageId,
			productName: this.settings.massed.productName,
			regionName,
			instanceName,
			command: buildLaunchCommand(this.settings.web.publicOrigin, this.sessionId, {
				payloadDir: this.settings.host.payloadDir,
				bootstrapScript: this.settings.host.bootstrapScript,
				env: this.launchEnv(),
				launchToken,
			}),
			sshKeys: [sshKeyName],
		};
		if (volumeId !== null) spec.volumeIds = [volumeId];

		let result: { uuid: string; warning?: string };
		try {
			result = await this.launchWithRetry(spec);
		} catch (error) {
			if (error instanceof ProvisionError) return this.failRecord(error.message);
			if (!isMassedError(error)) throw error;
			return this.failRecord(classifyMassedError(error).message);
		}

		this.persist({
			uuid: result.uuid,
			name: instanceName,
			status: "booting",
			launchedAt: this.nowIso(),
			launchWarning: result.warning ?? null,
			ip: null,
			osBooted: false,
			active: false,
			lastError: null,
		});

		if (result.warning !== undefined) {
			if (hasPersistentSource(this.settings.artifacts)) {
				return this.failRecord(`volume failed to attach: ${result.warning}`);
			}
			this.persist({ degraded: true });
		}

		return this.awaitReady();
	}

	private async resolveTarget(): Promise<{ sku: GpuSku; imageId: number }> {
		let inventory: GpuSku[];
		try {
			inventory = await this.massed.inventory();
		} catch (error) {
			if (!isMassedError(error)) throw error;
			throw new ProvisionError("transport", `inventory failed: ${errorMessage(error)}`, {
				retryable: true,
				cause: error,
			});
		}
		const sku = inventory.find((entry) => entry.name === this.settings.massed.productName);
		if (sku === undefined) {
			throw new ProvisionError("product", `product not offered: ${this.settings.massed.productName}`);
		}
		const imageId = await this.resolveImageId();
		return { sku, imageId };
	}

	private async resolveImageId(): Promise<number> {
		const imageId = this.settings.massed.imageId;
		const imageName = this.settings.massed.imageName;
		if (imageId !== null && imageName !== null) {
			throw new ProvisionError("image", "imageId and imageName are mutually exclusive");
		}
		if (imageId !== null) return imageId;
		if (imageName === null) throw new ProvisionError("image", "no image configured");
		let images: VmImage[];
		try {
			images = await this.massed.images();
		} catch (error) {
			if (!isMassedError(error)) throw error;
			throw new ProvisionError("transport", `images failed: ${errorMessage(error)}`, { cause: error });
		}
		const match = images.find((entry) => entry.name === imageName);
		if (match === undefined) throw new ProvisionError("image", `image not found: ${imageName}`);
		return match.id;
	}

	private async resolveSshKey(): Promise<string> {
		const sshKeyName = this.settings.massed.sshKeyName;
		if (sshKeyName === null || sshKeyName.length === 0) {
			throw new ProvisionError("ssh-key", "no SSH key name configured (set massed.sshKeyName)");
		}
		let keys: SshKey[];
		try {
			keys = await this.massed.listSshKeys();
		} catch (error) {
			if (!isMassedError(error)) throw error;
			throw new ProvisionError("ssh-key", `could not list SSH keys: ${errorMessage(error)}`, {
				retryable: true,
				cause: error,
			});
		}
		if (!keys.some((key) => key.name === sshKeyName)) {
			throw new ProvisionError("ssh-key", `SSH key not registered with Massed: ${sshKeyName}`);
		}
		return sshKeyName;
	}

	private async launchWithRetry(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }> {
		let attempt = 0;
		for (;;) {
			try {
				return await this.massed.launch(spec);
			} catch (error) {
				if (error instanceof MassedTimeoutError || error instanceof MassedConflictError) {
					const adopted = await this.adoptExisting();
					if (adopted !== null) return { uuid: adopted };
					if (error instanceof MassedConflictError) {
						throw new ProvisionError("conflict", errorMessage(error), { cause: error });
					}
				}
				if (!isMassedError(error)) throw error;
				const cls = classifyMassedError(error);
				if (!cls.retryable || attempt + 1 >= this.maxLaunchAttempts) {
					throw new ProvisionError(cls.kind, cls.message, {
						retryable: cls.retryable,
						cause: error,
					});
				}
				attempt += 1;
				await this.sleep(this.backoff(attempt));
			}
		}
	}

	private async adoptExisting(): Promise<string | null> {
		try {
			const instances = await this.massed.listInstances();
			const prefix = this.settings.massed.instanceNamePrefix;
			const owned = instances.find((instance) => instance.name.startsWith(prefix));
			return owned?.uuid ?? null;
		} catch (error) {
			if (!isMassedError(error)) throw error;
			return null;
		}
	}

	private async awaitReady(): Promise<InstanceRecord> {
		const first = await this.pollBoot();
		if (first === "gone") return this.failRecord("instance terminated out-of-band");
		if (first === "timeout") {
			await this.restartOnce();
			const second = await this.pollBoot();
			if (second === "gone") return this.failRecord("instance terminated out-of-band");
			if (second === "timeout") return this.terminateAndFail("instance never booted");
		}
		if (!(await this.pollSshOnce())) {
			await this.restartOnce();
			if (!(await this.pollSshOnce())) return this.terminateAndFail("SSH unreachable");
		}
		try {
			await this.openTunnels();
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			return this.failRecord(`tunnel setup failed: ${error.message}`);
		}
		return this.waitForHealth();
	}

	private async openTunnels(): Promise<void> {
		const target = this.sshTarget();
		for (const name of ["h3", "qwen", "comfyui"] as const) {
			try {
				await this.tunnels.openNamed(target, name);
			} catch (error) {
				if (!isSshError(error)) throw error;
				throw new ProvisionError("tunnel", `failed to open ${name} tunnel: ${errorMessage(error)}`, {
					retryable: true,
					cause: error,
				});
			}
		}
	}

	private async pollBoot(): Promise<"booted" | "timeout" | "gone"> {
		const uuid = this.requireUuid();
		const deadline = this.clock() + this.settings.provision.bootTimeoutSec * 1000;
		for (;;) {
			let instance: MassedInstance | null;
			try {
				instance = await this.massed.getInstance(uuid);
			} catch (error) {
				if (error instanceof MassedNotFoundError) return "gone";
				if (!isMassedError(error)) throw error;
				this.log.warn("getInstance failed during boot; will retry", {
					error: errorMessage(error),
				});
				if (this.clock() >= deadline) return "timeout";
				await this.sleep(this.pollIntervalMs);
				continue;
			}
			if (instance === null || !instance.active) return "gone";
			this.persist({
				ip: instance.ip,
				osBooted: instance.osBooted,
				active: instance.active,
				sshUser: instance.username,
			});
			if (instance.osBooted && instance.active && instance.ip !== null) return "booted";
			if (this.clock() >= deadline) return "timeout";
			await this.sleep(this.pollIntervalMs);
		}
	}

	private async pollSshOnce(): Promise<boolean> {
		const deadline = this.clock() + this.settings.provision.sshTimeoutSec * 1000;
		for (;;) {
			try {
				await this.ssh.connect(this.sshTarget());
				const result = await this.ssh.exec("true", { timeoutMs: SSH_PROBE_TIMEOUT_MS });
				if (result.code === 0) return true;
			} catch (error) {
				if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
				this.log.debug("ssh probe failed", { error: errorMessage(error) });
			}
			if (this.clock() >= deadline) return false;
			await this.sleep(this.pollIntervalMs);
		}
	}

	private async waitForHealth(): Promise<InstanceRecord> {
		const deadline = this.clock() + this.settings.provision.bootTimeoutSec * 1000;
		for (;;) {
			let status: HostState | null = null;
			try {
				status = await this.readHostState();
			} catch (error) {
				if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
				this.log.debug("status read failed", { error: errorMessage(error) });
			}
			if (status !== null) {
				if (status.phase === "failed") {
					return this.failRecord(status.error ?? "bootstrap failed");
				}
				await this.recoverContainers(status);
				if (status.ready) {
					return this.persist({
						status: "ready",
						readyAt: this.nowIso(),
						osBooted: true,
						active: true,
						lastError: null,
					});
				}
			}
			if (this.clock() >= deadline) {
				return this.terminateAndFail("host never became ready");
			}
			await this.sleep(this.pollIntervalMs);
		}
	}

	private async readHostState(): Promise<HostState> {
		const script = hostScriptPath(this.settings.host.payloadDir, this.settings.host.statusScript);
		const result = await this.ssh.exec(`${shellQuote(script)} --json`, {
			timeoutMs: STATUS_TIMEOUT_MS,
		});
		if (result.code !== 0) {
			throw new ProvisionError("ssh", `status.sh exit ${result.code}`);
		}
		const state = parseHostState(result.stdout);
		this.lastHostState = state;
		return state;
	}

	private launchEnv(): Record<string, string> {
		const { massed, storage, artifacts, web } = this.settings;
		const env: Record<string, string> = {
			VOLUME_NAME: massed.volumeName,
			WORK_DIR: storage.localRoot,
			MODELS_SOURCE: artifacts.models.source,
			IMAGE_SOURCE: artifacts.image.source,
			ARTIFACT_BASE_URL: artifactsBaseUrl(web.publicOrigin),
		};
		return env;
	}

	private async recoverContainers(status: HostState): Promise<void> {
		for (const model of status.models) {
			if (model.health !== "down") {
				this.recovered.delete(model.name);
				continue;
			}
			if (this.recovered.has(model.name)) continue;
			this.recovered.add(model.name);
			try {
				const upScript = hostScriptPath(
					this.settings.host.payloadDir,
					this.settings.host.upScript,
				);
				await this.ssh.exec(
					`${shellQuote(upScript)} ${shellQuote(model.name)}`,
					{ timeoutMs: CONTAINER_RECOVER_TIMEOUT_MS },
				);
			} catch (error) {
				if (!isSshError(error)) throw error;
				this.log.warn("container recovery failed", {
					model: model.name,
					error: errorMessage(error),
				});
			}
		}
	}

	private async restartOnce(): Promise<void> {
		const uuid = this.record?.uuid;
		if (uuid === undefined || uuid.length === 0) return;
		try {
			await this.massed.restart([uuid]);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			this.log.warn("restart attempt failed", { error: errorMessage(error) });
		}
	}

	private async terminateAndFail(reason: string): Promise<InstanceRecord> {
		try {
			await this.terminate(reason);
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			this.log.warn("terminate during failure path failed", { error: errorMessage(error) });
		}
		return this.failRecord(reason);
	}

	private async confirmGone(uuid: string): Promise<boolean> {
		for (let i = 0; i < 3; i += 1) {
			let instance: MassedInstance | null;
			try {
				instance = await this.massed.getInstance(uuid);
			} catch (error) {
				if (!isMassedError(error)) throw error;
				return false;
			}
			if (instance === null || !instance.active) return true;
			await this.sleep(this.pollIntervalMs);
		}
		return false;
	}

	private sshTarget(): SshTarget {
		const record = this.record;
		if (record === null || record.ip === null) {
			throw new ProvisionError("ssh", "instance IP is not known");
		}
		const privateKeyPath = this.settings.ssh.privateKeyPath;
		if (privateKeyPath === null) {
			throw new ProvisionError("ssh", "no SSH private key configured");
		}
		return {
			host: record.ip,
			user: this.settings.ssh.user,
			port: this.settings.ssh.port,
			privateKeyPath,
		};
	}

	private requireUuid(): string {
		const uuid = this.record?.uuid;
		if (uuid === undefined || uuid.length === 0) {
			throw new ProvisionError("boot", "instance uuid is not known");
		}
		return uuid;
	}

	private liveRecord(): InstanceRecord | null {
		const record = this.record ?? this.store.latestInstance();
		if (record === null) return null;
		if (record.status === "terminated" || record.status === "error") return null;
		this.record = record;
		return record;
	}

	private pendingErrorRecord(): InstanceRecord | null {
		const record = this.record ?? this.store.latestInstance();
		if (record === null || record.status !== "error") return null;
		if (record.uuid.length === 0 || record.terminatedAt !== null) return null;
		this.record = record;
		return record;
	}

	private failRecord(message: string): InstanceRecord {
		return this.persist({ status: "error", lastError: message });
	}

	private persist(patch: Partial<InstanceRecord>): InstanceRecord {
		const now = this.nowIso();
		const base = this.record ?? blankRecord(now);
		const next: InstanceRecord = { ...base, ...patch, updatedAt: now };
		this.record = next;
		if (next.uuid.length > 0) this.store.upsertInstance(next);
		if (patch.status !== undefined) this.emitStatus(next.status);
		return next;
	}

	private emitStatus(status: InstanceStatus): void {
		this.hub?.emit({ type: "instance.status", status });
	}

	private deriveInstanceName(): string {
		return `${this.settings.massed.instanceNamePrefix}-${newId().slice(0, 8).toLowerCase()}`;
	}

	private backoff(attempt: number): number {
		const ceiling = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
		return Math.max(1, Math.floor(this.random() * ceiling));
	}

	private nowIso(): string {
		return new Date(this.clock()).toISOString();
	}
}

export function createProvisioner(deps: ProvisionerDeps): InstanceProvisioner {
	return new InstanceProvisioner(deps);
}
