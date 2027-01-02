import { redactText } from "../redaction.ts";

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
	status: string;
	os_booted: boolean | number;
	active: boolean | number;
	image: string | MassedInstanceImageWire;
	product: MassedInstanceProductWire | null;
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

// The registration answer names the key the account now holds; the public line itself is not echoed back, so the shape is validated and only the registered identity is kept.
export interface SshKeyRegistrationWire {
	id: string;
	name: string;
}

export interface TokenValidationWire {
	valid?: boolean;
	message?: string;
}

// A live `GET /account/billing` answer carries the integer `balanceCents` beside a dollar-formatted `balance` string of the same amount ("27.48" for 2748 cents) and recharge settings, so the decode reads the integer cents and the reason an unreadable balance carries; reading the string instead would mean assuming its scale from the amount beside it.
export interface AccountBillingWire {
	balanceCents: number | null;
	balanceError: string | null;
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

// A count of servers is a non-negative whole number, so a negative or fractional capacity the vendor answers is not a number of servers this control plane can read it as.
function isServerCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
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

	constructor(status: number, code: string | null, message: string) {
		super(message);
		this.name = new.target.name;
		this.status = status;
		this.code = code;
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
): MassedApiError {
	switch (status) {
		case 401:
			return new MassedAuthError(status, code, message);
		case 402:
			return new MassedBillingError(status, code, message);
		case 403:
			return new MassedPermissionError(status, code, message);
		case 404:
			return new MassedNotFoundError(status, code, message);
		case 409:
			return new MassedConflictError(status, code, message);
		case 422:
			return new MassedValidationError(status, code, message);
		case 429:
			return new MassedRateLimitError(status, code, message);
		default:
			if (status >= 500) return new MassedUnavailableError(status, code, message);
			return new MassedApiError(status, code, message);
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
	if (!isBoolean(capacity) && !isServerCount(capacity)) {
		throw invalidPayload(`gpu inventory entry ${name}.capacity_available must be a boolean or a whole number of servers`);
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

// The single-instance route answers the envelope the vendor's list route does, so the wanted instance is located by uuid before anything is decoded: a malformed entry the vendor listed beside it cannot fail the lookup of a well-formed wanted instance.
export function decodeRunningInstance(body: unknown, uuid: string): MassedInstanceWire | null {
	const match = runningInstanceCandidates(body).find((candidate) => candidateUuid(candidate.value) === uuid);
	if (match === undefined) return null;
	return decodeInstance(match.value, match.where);
}

interface InstanceCandidate {
	value: unknown;
	// Where the candidate sits in the response, so a decode error names the key the vendor actually sent.
	where: string;
}

// An entry whose uuid is not a string matches no uuid, and the decoder reports that shape when the entry is decoded.
function candidateUuid(value: unknown): string | null {
	if (!isRecord(value)) return null;
	const uuid = value.uuid;
	return isString(uuid) ? uuid : null;
}

// The live API answers both instance routes with the same runningInstances envelope, holding the running instances or nothing at all when Massed has not listed the instance, while an older single-instance answer wraps one object in runningInstance or sends the bare instance object; a bare array is the list without an envelope, and an object carrying neither key is an instance answer only when it carries a string uuid.
function runningInstanceCandidates(body: unknown): InstanceCandidate[] {
	if (body === null || body === undefined) return [];
	if (Array.isArray(body)) return listCandidates(body, "instances");
	if (!isRecord(body)) throw invalidPayload("running instances must be an array or an object");
	if (Object.hasOwn(body, "runningInstances")) {
		return listCandidates(instanceListValue(body.runningInstances), "runningInstances");
	}
	if (Object.hasOwn(body, "runningInstance")) {
		const value = body.runningInstance;
		if (value === null || value === undefined) return [];
		return [{ value, where: "runningInstance" }];
	}
	if (candidateUuid(body) !== null) return [{ value: body, where: "instance" }];
	throw invalidPayload("response must carry runningInstances, runningInstance, or an instance with a string uuid");
}

function listCandidates(values: readonly unknown[], key: string): InstanceCandidate[] {
	return values.map((value, index) => ({ value, where: `${key}[${index}]` }));
}

// An absent or null envelope is an instance Massed has not listed yet rather than a malformed answer.
function instanceListValue(value: unknown): unknown[] {
	if (value === null || value === undefined) return [];
	if (!Array.isArray(value)) throw invalidPayload("runningInstances must be an array");
	return value;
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
	validateInstanceCommandStartup(value.command_startup, where);
	validateInstancePassword(value.password, where);
	// The uuid keys the instance's host-key pin, which is the known-hosts line whose host field is the uuid, so a value carrying whitespace or a control character would write a line no pin check can match.
	if (!isString(uuid)) throw invalidPayload(`${where}.uuid must be a string`);
	if (hasWhitespaceOrControlCharacter(uuid)) {
		throw invalidPayload(`${where}.uuid must not carry whitespace or a control character`);
	}
	if (!isString(name)) throw invalidPayload(`${where}.name must be a string`);
	if (ip !== null && !isString(ip)) throw invalidPayload(`${where}.ip must be a string or null`);
	// The address is the other half of the `user@host` destination token, so an empty address names no host at all and an address carrying `@` would re-point the login user ssh splits that token at; unlike the login user, whose resolution trims before the destination is composed, the address reaches the destination as it arrives, so padding the vendor sends around it is refused here rather than normalized away.
	if (isString(ip) && (ip.length === 0 || ip.includes("@") || hasWhitespaceOrControlCharacter(ip))) {
		throw invalidPayload(`${where}.ip must not be empty or carry "@", whitespace, or a control character`);
	}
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
		status,
		os_booted: osBooted,
		active,
		image: decodeInstanceImage(value.image, `${where}.image`),
		product: decodeInstanceProduct(value.product, `${where}.product`),
	};
}

// An instance launched without a startup command reports command_startup as null, so the field is optional; its value echoes the startup command Massed stored, so the shape is validated and the value is not retained.
function validateInstanceCommandStartup(value: unknown, where: string): void {
	if (value === undefined || value === null) return;
	if (!isString(value)) throw invalidPayload(`${where}.command_startup must be a string or null`);
}

// A value carrying whitespace or a control character splits the token it lands in: whitespace ends the field on an ssh command line, and a newline starts a line of its own in the known-hosts file.
function hasWhitespaceOrControlCharacter(value: string): boolean {
	return /[\s\u0000-\u001f\u007f-\u009f]/.test(value);
}

// The API reports the login user of the instance image, which an Ubuntu image sets to a non-root account; a response that omits it leaves the login user unknown so the record still decodes and the caller falls back to the configured user.
// The login user becomes part of the one ssh destination token this deployment reaches the instance with, where a leading `-` is read as an option, so the shape is refused both here and where that token is built: the destination's refusal arrives as an ssh fault, while this one names the vendor field.
// The check runs on the value the destination token is composed from, which the login-user resolution trims, so padding the vendor sends around an otherwise usable user is not a decode failure that would take the whole account's listing down with it.
function decodeInstanceUsername(value: unknown, where: string): string | null {
	if (value === undefined || value === null) return null;
	if (!isString(value)) throw invalidPayload(`${where}.username must be a string or null`);
	const composed = value.trim();
	if (composed.startsWith("-") || hasWhitespaceOrControlCharacter(composed)) {
		throw invalidPayload(`${where}.username must not start with "-" or carry whitespace or a control character`);
	}
	return value;
}

// The vendor reports the instance login password on the same payload, which nothing here signs in with, so the shape is validated and the value is not retained.
function validateInstancePassword(value: unknown, where: string): void {
	if (value === undefined || value === null) return;
	if (!isString(value) && !isFiniteNumber(value)) {
		throw invalidPayload(`${where}.password must be a string, number, or null`);
	}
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
	// The launch answer's uuid is the host field of the instance's host-key pin, the host-key alias every ssh connection to it carries, and the fact the record file names it by after a restart, so a value carrying whitespace or a control character records a pin nothing can match and leaves the vendor instance with nothing naming it; a leading `-` is read as an option where the uuid reaches a command line.
	if (response.length === 0 || response.startsWith("-") || hasWhitespaceOrControlCharacter(response)) {
		throw invalidPayload(
			"launch response.response must not be empty, start with \"-\", or carry whitespace or a control character",
		);
	}
	const decoded: LaunchResponseWire = { response };
	if (isString(body.warning)) decoded.warning = redactText(body.warning);
	return decoded;
}

export function decodeSshKeys(body: unknown): SshKeyWire[] {
	const candidate = unwrapEnvelope(body, "sshKeys");
	if (!Array.isArray(candidate)) throw invalidPayload("sshKeys must be an array");
	return candidate.map((entry, index) => decodeSshKey(entry, `sshKeys[${index}]`));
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

export function decodeSshKeyRegistration(body: unknown): SshKeyRegistrationWire {
	const candidate = unwrapEnvelope(body, "sshKey");
	if (!isRecord(candidate)) throw invalidPayload("ssh key registration must carry an sshKey object");
	const id = candidate.id;
	const name = candidate.name;
	if (!isString(id)) throw invalidPayload("sshKey.id must be a string");
	if (!isString(name)) throw invalidPayload("sshKey.name must be a string");
	return { id, name };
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
	return decoded;
}

// Massed answers a token it accepts with a `valid` boolean or with a message saying so, so a payload carrying neither is read as a token it does not accept.
export function isTokenValid(wire: TokenValidationWire): boolean {
	if (typeof wire.valid === "boolean") return wire.valid;
	if (typeof wire.message !== "string") return false;
	const message = wire.message.trim().toLowerCase();
	if (message.length === 0) return false;
	if (message.includes("invalid") || message.includes("fail") || message.includes("expired")) {
		return false;
	}
	return message.includes("valid");
}

export function decodeAccountBilling(body: unknown): AccountBillingWire {
	const candidate = unwrapEnvelope(body, "billing");
	if (!isRecord(candidate)) throw invalidPayload("account billing must be an object");
	const rawCents = candidate.balanceCents;
	if (rawCents !== undefined && rawCents !== null && !isFiniteNumber(rawCents)) {
		throw invalidPayload("account billing.balanceCents must be a number or null");
	}
	const rawError = candidate.balanceError;
	if (rawError !== undefined && rawError !== null && !isString(rawError)) {
		throw invalidPayload("account billing.balanceError must be a string or null");
	}
	return {
		balanceCents: typeof rawCents === "number" ? rawCents : null,
		balanceError: typeof rawError === "string" ? redactText(rawError) : null,
	};
}
