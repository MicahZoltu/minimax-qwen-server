import { join } from "node:path";
import type { Store } from "../db.ts";
import type { Logger } from "../logger.ts";
import { MassedHttp, type MassedHttpDeps } from "../massed/http.ts";
import {
	MassedConflictError,
	MassedError,
	MassedNotFoundError,
	MassedPermissionError,
	MassedUnavailableError,
	type MassedHttpConfig,
	unwrapEnvelope,
} from "../massed/types.ts";
import type { Volume, VolumeStatus, VolumeStore } from "../types.ts";

const VOLUME_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,20}[a-z0-9])?$/;
const MAX_VOLUME_NAME_LENGTH = 22;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_ACTIVE_TIMEOUT_MS = 120_000;
const DEFAULT_DELETE_TIMEOUT_MS = 120_000;

export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

export class VolumeError extends MassedError {
	readonly status: number | null;

	constructor(message: string, status: number | null = null) {
		super(message);
		this.name = new.target.name;
		this.status = status;
	}
}

export class StoragePermissionError extends VolumeError {}

export class VolumeConflictError extends VolumeError {}

export class VolumeAttachedError extends VolumeError {
	readonly attachedTo: string[];

	constructor(message: string, attachedTo: string[] = [], status: number | null = null) {
		super(message, status);
		this.name = new.target.name;
		this.attachedTo = [...attachedTo];
	}
}

export interface VolumeStoreOptions {
	store: Store;
	persistentMount?: string;
	persistentMountProvider?: () => string;
	pollIntervalMs?: number;
	activeTimeoutMs?: number;
	deleteTimeoutMs?: number;
	sleep?: Sleep;
	now?: () => number;
	logger?: Logger;
}

export class MassedVolumeStore implements VolumeStore {
	private readonly http: MassedHttp;
	private readonly store: Store;
	private readonly persistentMount: string;
	private readonly persistentMountProvider: (() => string) | null;
	private readonly pollIntervalMs: number;
	private readonly activeTimeoutMs: number;
	private readonly deleteTimeoutMs: number;
	private readonly sleep: Sleep;
	private readonly now: () => number;
	private readonly logger: Logger | undefined;

	constructor(config: MassedHttpConfig, options: VolumeStoreOptions, deps: MassedHttpDeps = {}) {
		this.http = new MassedHttp(config, deps);
		this.store = options.store;
		this.persistentMount = options.persistentMount ?? "/persistent";
		this.persistentMountProvider = options.persistentMountProvider ?? null;
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.activeTimeoutMs = options.activeTimeoutMs ?? DEFAULT_ACTIVE_TIMEOUT_MS;
		this.deleteTimeoutMs = options.deleteTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
		this.sleep = options.sleep ?? defaultSleep;
		this.now = options.now ?? Date.now;
		this.logger = options.logger;
	}

	private mountValue(): string {
		return this.persistentMountProvider !== null
			? this.persistentMountProvider()
			: this.persistentMount;
	}

	async list(): Promise<Volume[]> {
		const raw = await this.http.request<unknown>("GET", "/storage-volumes");
		const volumes = extractVolumeList(raw).map((wire) =>
			toVolume(wire, this.mountValue(), this.now()),
		);
		for (const volume of volumes) this.store.upsertVolume(volume);
		return volumes;
	}

	async create(name: string): Promise<Volume> {
		validateName(name);
		let raw: unknown;
		try {
			raw = await this.http.request<unknown>("POST", "/storage-volumes", { name });
		} catch (err) {
			this.translate(err, `create volume ${name}`, "name");
		}
		const { volume, warning } = extractCreatedVolume(raw);
		const mapped = toVolume(volume, this.mountValue(), this.now());
		this.store.upsertVolume(mapped);
		if (warning !== null) {
			this.logger?.warn("storage volume create warning", { name, warning });
		}
		return mapped;
	}

	async delete(id: string): Promise<void> {
		try {
			await this.http.request("DELETE", `/storage-volumes/${encodeURIComponent(id)}`);
		} catch (err) {
			if (err instanceof MassedNotFoundError) {
				this.store.deleteVolume(id);
				return;
			}
			if (err instanceof MassedConflictError) {
				const attachedTo = await this.attachedToFor(id);
				throw new VolumeAttachedError(
					`volume ${id} is attached and cannot be deleted`,
					attachedTo,
					err.status,
				);
			}
			this.translate(err, `delete volume ${id}`, "attached");
		}
		const deadline = this.now() + this.deleteTimeoutMs;
		for (;;) {
			const volumes = await this.list();
			if (!volumes.some((volume) => volume.id === id)) {
				this.store.deleteVolume(id);
				return;
			}
			if (this.now() >= deadline) {
				throw new VolumeError(`volume ${id} was not deleted within the timeout`);
			}
			await this.sleep(this.pollIntervalMs);
		}
	}

	async resolveByName(name: string): Promise<Volume | undefined> {
		const volumes = await this.list();
		return volumes.find((volume) => volume.name === name);
	}

	async ensureActive(name: string): Promise<Volume> {
		let volume = await this.resolveByName(name);
		if (volume === undefined) {
			volume = await this.create(name);
		}
		volume = await this.awaitActive(name, volume);
		return volume;
	}

	async attachForLaunch(name: string, allowInstance?: string): Promise<string> {
		const volume = await this.ensureActive(name);
		const attachedTo = volume.attachedTo.filter((uuid) => uuid !== allowInstance);
		if (attachedTo.length > 0 || volume.hiddenAttachedCount > 0) {
			throw new VolumeAttachedError(
				`volume ${name} is already attached to another instance`,
				attachedTo,
				null,
			);
		}
		return volume.id;
	}

	private async awaitActive(name: string, initial: Volume): Promise<Volume> {
		const deadline = this.now() + this.activeTimeoutMs;
		let volume = initial;
		for (;;) {
			this.assertNotFatal(name, volume);
			if (volume.status === "active") return volume;
			if (this.now() >= deadline) {
				throw new VolumeError(
					`volume ${name} did not become active within the timeout`,
					null,
				);
			}
			await this.sleep(this.pollIntervalMs);
			const current = await this.resolveByName(name);
			if (current === undefined) {
				throw new VolumeError(`volume ${name} disappeared while activating`);
			}
			volume = current;
		}
	}

	private assertNotFatal(name: string, volume: Volume): void {
		if (volume.status === "error") {
			throw new VolumeError(
				`volume ${name} is in error: ${volume.statusMessage ?? "unknown"}`,
			);
		}
		if (volume.status === "deleting") {
			throw new VolumeError(`volume ${name} is being deleted`);
		}
	}

	private async attachedToFor(id: string): Promise<string[]> {
		try {
			const volumes = await this.list();
			return volumes.find((volume) => volume.id === id)?.attachedTo ?? [];
		} catch {
			return [];
		}
	}

	private translate(err: unknown, context: string, conflict: "name" | "attached"): never {
		if (err instanceof MassedPermissionError) {
			throw new StoragePermissionError(
				`${context}: ${err.message} (full-access key, "Manage persistent storage", and beta required)`,
				err.status,
			);
		}
		if (err instanceof MassedConflictError) {
			if (conflict === "name") {
				throw new VolumeConflictError(`${context}: ${err.message}`, err.status);
			}
			throw new VolumeAttachedError(`${context}: ${err.message}`, [], err.status);
		}
		if (err instanceof MassedUnavailableError) {
			throw new VolumeError(`${context}: ${err.message}`, err.status);
		}
		throw err;
	}
}

export function createVolumeStore(
	config: MassedHttpConfig,
	options: VolumeStoreOptions,
	deps: MassedHttpDeps = {},
): VolumeStore {
	return new MassedVolumeStore(config, options, deps);
}

function validateName(name: string): void {
	if (name.length === 0 || name.length > MAX_VOLUME_NAME_LENGTH || !VOLUME_NAME_PATTERN.test(name)) {
		throw new VolumeError(
			`invalid volume name ${JSON.stringify(name)}: must match ${VOLUME_NAME_PATTERN.source} and be at most ${MAX_VOLUME_NAME_LENGTH} characters`,
		);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractVolumeList(raw: unknown): Record<string, unknown>[] {
	const candidate = unwrapEnvelope<unknown>(raw, "storageVolumes");
	if (Array.isArray(candidate)) return candidate.filter(isRecord);
	if (isRecord(raw)) {
		const alt = raw.volumes;
		if (Array.isArray(alt)) return alt.filter(isRecord);
	}
	return [];
}

function extractCreatedVolume(raw: unknown): {
	volume: Record<string, unknown>;
	warning: string | null;
} {
	const candidate = unwrapEnvelope<unknown>(raw, "storageVolume");
	if (isRecord(candidate)) {
		const warning =
			isRecord(raw) && typeof raw.warning === "string" && raw.warning.length > 0
				? raw.warning
				: null;
		return { volume: candidate, warning };
	}
	throw new VolumeError("unexpected create-volume response");
}

function toVolumeStatus(value: unknown): VolumeStatus {
	if (value === "creating" || value === "active" || value === "deleting" || value === "error") {
		return value;
	}
	return "error";
}

function extractAttachedTo(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry === "string" && entry.length > 0) {
			out.push(entry);
			continue;
		}
		if (isRecord(entry)) {
			const uuid = entry.uuid;
			if (typeof uuid === "string" && uuid.length > 0) {
				out.push(uuid);
				continue;
			}
			const name = entry.name;
			if (typeof name === "string" && name.length > 0) out.push(name);
		}
	}
	return out;
}

function toVolume(wire: Record<string, unknown>, persistentMount: string, nowMs: number): Volume {
	const name = typeof wire.name === "string" ? wire.name : "";
	const id = typeof wire.id === "string" && wire.id.length > 0 ? wire.id : name;
	const mountPath =
		typeof wire.mountPath === "string" && wire.mountPath.length > 0
			? wire.mountPath
			: join(persistentMount, name);
	const volume: Volume = {
		id,
		name,
		status: toVolumeStatus(wire.status),
		createdAt:
			typeof wire.createdAt === "string" && wire.createdAt.length > 0
				? wire.createdAt
				: new Date(nowMs).toISOString(),
		mountPath,
		canManage: wire.canManage === true,
		attachedTo: extractAttachedTo(wire.attachedTo),
		hiddenAttachedCount:
			typeof wire.hiddenAttachedCount === "number" ? wire.hiddenAttachedCount : 0,
	};
	if (typeof wire.statusMessage === "string") volume.statusMessage = wire.statusMessage;
	if (typeof wire.instanceGroup === "string") volume.instanceGroup = wire.instanceGroup;
	if (typeof wire.instanceGroupName === "string") {
		volume.instanceGroupName = wire.instanceGroupName;
	}
	return volume;
}
