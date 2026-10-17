export interface GpuSpecsWire {
	vcpu_count: number;
	memory_gib: number;
	storage_gb: number;
}

export interface GpuRegionWire {
	name: string;
	description?: string;
}

export interface GpuInventoryEntryWire {
	instance_type: {
		name: string;
		description?: string;
		price_cents_per_hour: number;
		specs: GpuSpecsWire;
	};
	regions_with_capacity_available?: Array<string | GpuRegionWire>;
	capacity_available: number | boolean;
}

export type GpuInventoryWire = Record<string, GpuInventoryEntryWire>;

export interface GpuInventoryEnvelopeWire {
	gpu_inventory: GpuInventoryWire;
}

export interface VmImageWire {
	vm_image_id: number;
	vm_image_name: string;
	vm_image_description?: string;
}

export interface MassedInstanceImageWire {
	id?: number;
	name?: string;
	description?: string;
}

export interface MassedInstanceProductWire {
	name: string;
	price_hr: number | string;
	final_price_hr: number | string;
}

export interface MassedInstanceWire {
	uuid: string;
	name: string;
	ip: string | null;
	username: string;
	password: string | number | null;
	status: string;
	os_booted: boolean | number;
	active: boolean | number;
	command_startup: string;
	image: string | MassedInstanceImageWire;
	product: MassedInstanceProductWire | null;
}

export interface RunningInstancesEnvelopeWire {
	runningInstances: MassedInstanceWire[];
}

export interface RunningInstanceEnvelopeWire {
	runningInstance: MassedInstanceWire | null;
}

export interface LaunchSpecWire {
	imageId: number;
	productName: string;
	regionName: string;
	instanceName?: string;
	coupon?: string;
	command?: string;
	sshKeys?: string[];
	volumeIds?: string[];
}

export interface LaunchResponseWire {
	response: string;
	warning?: string;
}

export interface SshKeyWire {
	id: string;
	name: string;
	public_key?: string;
	publicKey?: string;
}

export interface SshKeysEnvelopeWire {
	sshKeys: SshKeyWire[];
}

export interface SshKeyEnvelopeWire {
	sshKey: SshKeyWire;
}

export interface NewSshKeyWire {
	name: string;
	publicKey: string;
}

export interface TokenValidationWire {
	valid?: boolean;
	message?: string;
	scope?: string;
	scopes?: string[];
}

export interface BillingInfoWire {
	billingMethod?: string;
	rechargeThresholdCents?: number;
	rechargeThreshold?: number;
	rechargeAmountCents?: number;
	rechargeAmount?: number;
}

export interface StorageVolumeAttachmentWire {
	uuid: string;
	name: string;
	status: string;
}

export interface StorageVolumeWire {
	id: string;
	name: string;
	status: string;
	statusMessage?: string;
	createdAt: string;
	mountPath: string;
	instanceGroup?: string;
	instanceGroupName?: string;
	canManage: boolean;
	attachedTo: StorageVolumeAttachmentWire[];
	hiddenAttachedCount: number;
}

export interface StorageVolumeListWire {
	storageVolumes: StorageVolumeWire[];
}

export interface StorageVolumeCreateWire {
	storageVolume: StorageVolumeWire;
	warning?: string;
}

export interface MassedHttpConfig {
	baseUrl: string;
	token: string | null;
	baseUrlProvider?: () => string;
	tokenProvider?: () => string | null;
	launchTimeoutMs?: number;
	launchTimeoutProvider?: () => number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function unwrapEnvelope<T>(body: unknown, key: string): T {
	if (isRecord(body) && Object.hasOwn(body, key)) {
		return body[key] as T;
	}
	return body as T;
}

export function asArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

export class MassedError extends Error {}

export class MassedTransportError extends MassedError {
	readonly retryable = true;

	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = new.target.name;
	}
}

export class MassedTimeoutError extends MassedTransportError {}

export class MassedApiError extends MassedError {
	readonly status: number;
	readonly code: string | null;
	readonly body: string | null;

	constructor(status: number, code: string | null, message: string, body: string | null = null) {
		super(message);
		this.name = new.target.name;
		this.status = status;
		this.code = code;
		this.body = body;
	}

	get retryable(): boolean {
		return this.status === 429 || this.status >= 500;
	}
}

export class MassedAuthError extends MassedApiError {}
export class MassedBillingError extends MassedApiError {}
export class MassedPermissionError extends MassedApiError {}
export class MassedNotFoundError extends MassedApiError {}
export class MassedConflictError extends MassedApiError {}
export class MassedValidationError extends MassedApiError {}
export class MassedRateLimitError extends MassedApiError {}
export class MassedUnavailableError extends MassedApiError {}

export function createMassedApiError(
	status: number,
	code: string | null,
	message: string,
	body: string | null = null,
): MassedApiError {
	switch (status) {
		case 401:
			return new MassedAuthError(status, code, message, body);
		case 402:
			return new MassedBillingError(status, code, message, body);
		case 403:
			return new MassedPermissionError(status, code, message, body);
		case 404:
			return new MassedNotFoundError(status, code, message, body);
		case 409:
			return new MassedConflictError(status, code, message, body);
		case 422:
			return new MassedValidationError(status, code, message, body);
		case 429:
			return new MassedRateLimitError(status, code, message, body);
		default:
			if (status >= 500) return new MassedUnavailableError(status, code, message, body);
			return new MassedApiError(status, code, message, body);
	}
}
