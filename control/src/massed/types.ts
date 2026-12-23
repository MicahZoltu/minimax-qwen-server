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
	username: string | null;
	password: string | number | null;
	status: string;
	os_booted: boolean | number;
	active: boolean | number;
	command_startup: string | null;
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

export interface MassedHttpConfig {
	baseUrl: string;
	token: string | null;
	tokenProvider?: () => string | null;
	launchTimeoutMs?: number;
}

export type JsonDecoder<T> = (value: unknown) => T;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStringOrFiniteNumber(value: unknown): value is string | number {
	return isString(value) || isFiniteNumber(value);
}

export function unwrapEnvelope(body: unknown, key: string): unknown {
	if (isRecord(body) && Object.hasOwn(body, key)) return body[key];
	return body;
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

export class MassedDecodeError extends MassedError {}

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

export function isMassedError(error: unknown): error is MassedError {
	return error instanceof MassedError;
}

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

function invalidPayload(description: string): MassedDecodeError {
	return new MassedDecodeError(`malformed response payload: ${description}`);
}

export function decodeGpuInventory(body: unknown): GpuInventoryWire {
	const candidate = unwrapEnvelope(body, "gpu_inventory");
	if (!isRecord(candidate)) throw invalidPayload("gpu inventory must be an object");
	const inventory: GpuInventoryWire = {};
	for (const [name, entry] of Object.entries(candidate)) {
		inventory[name] = decodeGpuInventoryEntry(entry, name);
	}
	return inventory;
}

function decodeGpuInventoryEntry(value: unknown, name: string): GpuInventoryEntryWire {
	if (!isRecord(value)) throw invalidPayload(`gpu inventory entry ${name} must be an object`);
	const instanceType = value.instance_type;
	if (!isRecord(instanceType)) {
		throw invalidPayload(`gpu inventory entry ${name}.instance_type must be an object`);
	}
	const skuName = instanceType.name;
	const price = instanceType.price_cents_per_hour;
	const specs = instanceType.specs;
	if (!isString(skuName)) {
		throw invalidPayload(`gpu inventory entry ${name}.instance_type.name must be a string`);
	}
	if (!isFiniteNumber(price)) {
		throw invalidPayload(`gpu inventory entry ${name}.instance_type.price_cents_per_hour must be a number`);
	}
	if (!isRecord(specs)) {
		throw invalidPayload(`gpu inventory entry ${name}.instance_type.specs must be an object`);
	}
	const vcpuCount = specs.vcpu_count;
	const memoryGib = specs.memory_gib;
	const storageGb = specs.storage_gb;
	if (!isFiniteNumber(vcpuCount) || !isFiniteNumber(memoryGib) || !isFiniteNumber(storageGb)) {
		throw invalidPayload(`gpu inventory entry ${name}.instance_type.specs must carry numeric vcpu_count, memory_gib, and storage_gb`);
	}
	const capacity = value.capacity_available;
	if (!isBoolean(capacity) && !isFiniteNumber(capacity)) {
		throw invalidPayload(`gpu inventory entry ${name}.capacity_available must be a boolean or number`);
	}
	const decoded: GpuInventoryEntryWire = {
		instance_type: {
			name: skuName,
			price_cents_per_hour: price,
			specs: { vcpu_count: vcpuCount, memory_gib: memoryGib, storage_gb: storageGb },
		},
		capacity_available: capacity,
	};
	if (isString(instanceType.description)) decoded.instance_type.description = instanceType.description;
	const regions = decodeGpuRegions(value.regions_with_capacity_available, name);
	if (regions !== undefined) decoded.regions_with_capacity_available = regions;
	return decoded;
}

function decodeGpuRegions(
	value: unknown,
	name: string,
): Array<string | GpuRegionWire> | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw invalidPayload(`gpu inventory entry ${name}.regions_with_capacity_available must be an array`);
	}
	const regions: Array<string | GpuRegionWire> = [];
	for (const entry of value) {
		if (isString(entry)) {
			regions.push(entry);
			continue;
		}
		if (!isRecord(entry) || !isString(entry.name)) {
			throw invalidPayload(`gpu inventory entry ${name}.regions_with_capacity_available entries must be strings or objects with a name`);
		}
		const region: GpuRegionWire = { name: entry.name };
		if (isString(entry.description)) region.description = entry.description;
		regions.push(region);
	}
	return regions;
}

export function decodeVmImages(body: unknown): VmImageWire[] {
	const candidate = unwrapEnvelope(body, "images");
	if (!Array.isArray(candidate)) throw invalidPayload("images must be an array");
	return candidate.map((entry, index) => decodeVmImage(entry, index));
}

function decodeVmImage(value: unknown, index: number): VmImageWire {
	if (!isRecord(value)) throw invalidPayload(`images[${index}] must be an object`);
	const id = value.vm_image_id;
	const name = value.vm_image_name;
	if (!isFiniteNumber(id)) throw invalidPayload(`images[${index}].vm_image_id must be a number`);
	if (!isString(name)) throw invalidPayload(`images[${index}].vm_image_name must be a string`);
	const image: VmImageWire = { vm_image_id: id, vm_image_name: name };
	if (isString(value.vm_image_description)) image.vm_image_description = value.vm_image_description;
	return image;
}

export function decodeRunningInstances(body: unknown): MassedInstanceWire[] {
	const candidate = unwrapEnvelope(body, "runningInstances");
	if (!Array.isArray(candidate)) throw invalidPayload("runningInstances must be an array");
	return candidate.map((entry, index) => decodeInstance(entry, `runningInstances[${index}]`));
}

export function decodeRunningInstance(body: unknown): MassedInstanceWire | null {
	if (isRecord(body) && Object.hasOwn(body, "runningInstances")) {
		return decodeSingleRunningInstance(body.runningInstances);
	}
	const candidate = unwrapEnvelope(body, "runningInstance");
	if (candidate === null) return null;
	if (!isRecord(candidate)) throw invalidPayload("runningInstance must be an object or null");
	return decodeInstance(candidate, "runningInstance");
}

// The live API answers the single-instance route with the same runningInstances envelope as the list route, holding that one instance or nothing at all when the uuid is not running.
function decodeSingleRunningInstance(value: unknown): MassedInstanceWire | null {
	if (!Array.isArray(value)) throw invalidPayload("runningInstances must be an array");
	if (value.length === 0) return null;
	if (value.length > 1) throw invalidPayload(`runningInstances must hold at most one instance, got ${value.length}`);
	return decodeInstance(value[0], "runningInstances[0]");
}

function decodeInstance(value: unknown, where: string): MassedInstanceWire {
	if (!isRecord(value)) throw invalidPayload(`${where} must be an object`);
	const uuid = value.uuid;
	const name = value.name;
	const ip = value.ip;
	const username = decodeInstanceUsername(value.username, where);
	const status = value.status;
	const osBooted = value.os_booted;
	const active = value.active;
	const commandStartup = decodeInstanceCommandStartup(value.command_startup, where);
	if (!isString(uuid)) throw invalidPayload(`${where}.uuid must be a string`);
	if (!isString(name)) throw invalidPayload(`${where}.name must be a string`);
	if (ip !== null && !isString(ip)) throw invalidPayload(`${where}.ip must be a string or null`);
	if (!isString(status)) throw invalidPayload(`${where}.status must be a string`);
	if (!isBoolean(osBooted) && !isFiniteNumber(osBooted)) {
		throw invalidPayload(`${where}.os_booted must be a boolean or number`);
	}
	if (!isBoolean(active) && !isFiniteNumber(active)) {
		throw invalidPayload(`${where}.active must be a boolean or number`);
	}
	return {
		uuid,
		name,
		ip,
		username,
		password: decodeInstancePassword(value.password),
		status,
		os_booted: osBooted,
		active,
		command_startup: commandStartup,
		image: decodeInstanceImage(value.image, `${where}.image`),
		product: decodeInstanceProduct(value.product, `${where}.product`),
	};
}

// An instance launched without a startup command reports command_startup as null, so the field is optional.
function decodeInstanceCommandStartup(value: unknown, where: string): string | null {
	if (value === undefined || value === null) return null;
	if (!isString(value)) throw invalidPayload(`${where}.command_startup must be a string or null`);
	return value;
}

// The API reports the login user of the instance image, which an Ubuntu image sets to a non-root account; a response that omits it leaves the login user unknown so the record still decodes and the caller falls back to the configured user.
function decodeInstanceUsername(value: unknown, where: string): string | null {
	if (value === undefined || value === null) return null;
	if (!isString(value)) throw invalidPayload(`${where}.username must be a string or null`);
	return value;
}

function decodeInstancePassword(value: unknown): string | number | null {
	if (isString(value) || isFiniteNumber(value)) return value;
	return null;
}

function decodeInstanceImage(value: unknown, where: string): string | MassedInstanceImageWire {
	if (isString(value)) return value;
	if (!isRecord(value)) throw invalidPayload(`${where} must be a string or an object`);
	const image: MassedInstanceImageWire = {};
	if (value.id !== undefined) {
		if (!isFiniteNumber(value.id)) throw invalidPayload(`${where}.id must be a number`);
		image.id = value.id;
	}
	if (value.name !== undefined) {
		if (!isString(value.name)) throw invalidPayload(`${where}.name must be a string`);
		image.name = value.name;
	}
	if (value.description !== undefined) {
		if (!isString(value.description)) throw invalidPayload(`${where}.description must be a string`);
		image.description = value.description;
	}
	return image;
}

function decodeInstanceProduct(value: unknown, where: string): MassedInstanceProductWire | null {
	if (value === null || value === undefined) return null;
	if (!isRecord(value)) throw invalidPayload(`${where} must be an object or null`);
	const name = value.name;
	const priceHr = value.price_hr;
	const finalPriceHr = value.final_price_hr;
	if (!isString(name)) throw invalidPayload(`${where}.name must be a string`);
	if (!isStringOrFiniteNumber(priceHr)) throw invalidPayload(`${where}.price_hr must be a number or string`);
	if (!isStringOrFiniteNumber(finalPriceHr)) {
		throw invalidPayload(`${where}.final_price_hr must be a number or string`);
	}
	return { name, price_hr: priceHr, final_price_hr: finalPriceHr };
}

export function decodeLaunchResponse(body: unknown): LaunchResponseWire {
	if (!isRecord(body)) throw invalidPayload("launch response must be an object");
	const response = body.response;
	if (!isString(response)) throw invalidPayload("launch response.response must be a string");
	const decoded: LaunchResponseWire = { response };
	if (isString(body.warning)) decoded.warning = body.warning;
	return decoded;
}

export function decodeSshKeys(body: unknown): SshKeyWire[] {
	const candidate = unwrapEnvelope(body, "sshKeys");
	if (!Array.isArray(candidate)) throw invalidPayload("sshKeys must be an array");
	return candidate.map((entry, index) => decodeSshKey(entry, `sshKeys[${index}]`));
}

export function decodeSshKeyEnvelope(body: unknown): SshKeyWire {
	const candidate = unwrapEnvelope(body, "sshKey");
	if (!isRecord(candidate)) throw invalidPayload("sshKey must be an object");
	return decodeSshKey(candidate, "sshKey");
}

function decodeSshKey(value: unknown, where: string): SshKeyWire {
	if (!isRecord(value)) throw invalidPayload(`${where} must be an object`);
	const id = value.id;
	const name = value.name;
	if (!isString(id)) throw invalidPayload(`${where}.id must be a string`);
	if (!isString(name)) throw invalidPayload(`${where}.name must be a string`);
	const key: SshKeyWire = { id, name };
	if (isString(value.public_key)) key.public_key = value.public_key;
	if (isString(value.publicKey)) key.publicKey = value.publicKey;
	return key;
}

export function decodeTokenValidation(body: unknown): TokenValidationWire {
	const candidate = unwrapEnvelope(body, "tokenValidation");
	if (!isRecord(candidate)) throw invalidPayload("token validation must be an object");
	const decoded: TokenValidationWire = {};
	if (candidate.valid !== undefined) {
		if (!isBoolean(candidate.valid)) throw invalidPayload("token validation.valid must be a boolean");
		decoded.valid = candidate.valid;
	}
	if (candidate.message !== undefined) {
		if (!isString(candidate.message)) throw invalidPayload("token validation.message must be a string");
		decoded.message = candidate.message;
	}
	if (candidate.scope !== undefined) {
		if (!isString(candidate.scope)) throw invalidPayload("token validation.scope must be a string");
		decoded.scope = candidate.scope;
	}
	if (candidate.scopes !== undefined) {
		if (!Array.isArray(candidate.scopes)) throw invalidPayload("token validation.scopes must be an array of strings");
		const scopes: string[] = [];
		for (const scope of candidate.scopes) {
			if (!isString(scope)) throw invalidPayload("token validation.scopes must be an array of strings");
			scopes.push(scope);
		}
		decoded.scopes = scopes;
	}
	return decoded;
}

export function decodeBillingInfo(body: unknown): BillingInfoWire {
	const candidate = unwrapEnvelope(body, "billing");
	if (!isRecord(candidate)) throw invalidPayload("billing info must be an object");
	const decoded: BillingInfoWire = {};
	if (candidate.billingMethod !== undefined) {
		if (!isString(candidate.billingMethod)) throw invalidPayload("billing info.billingMethod must be a string");
		decoded.billingMethod = candidate.billingMethod;
	}
	for (const key of ["rechargeThresholdCents", "rechargeThreshold", "rechargeAmountCents", "rechargeAmount"] as const) {
		const value = candidate[key];
		if (value === undefined) continue;
		if (!isFiniteNumber(value)) throw invalidPayload(`billing info.${key} must be a number`);
		decoded[key] = value;
	}
	return decoded;
}
