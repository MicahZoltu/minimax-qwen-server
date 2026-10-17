import type { Logger } from "../logger.ts";
import type {
	GpuSku,
	LaunchSpec,
	MassedClient,
	MassedInstance,
	SshKey,
	VmImage,
} from "../types.ts";
import { MassedHttp, type MassedHttpDeps } from "./http.ts";
import {
	asArray,
	type GpuInventoryEntryWire,
	type GpuInventoryWire,
	isRecord,
	type LaunchResponseWire,
	type LaunchSpecWire,
	type MassedHttpConfig,
	type MassedInstanceWire,
	MassedNotFoundError,
	type SshKeyWire,
	type TokenValidationWire,
	unwrapEnvelope,
	type VmImageWire,
} from "./types.ts";

export interface TokenValidation {
	valid: boolean;
	scope: "full-access" | "read-only" | "unknown";
}

export class MassedHttpClient implements MassedClient {
	private readonly http: MassedHttp;
	private readonly launchTimeoutMs: number | undefined;
	private readonly launchTimeoutProvider: (() => number) | null;

	constructor(config: MassedHttpConfig, deps: MassedHttpDeps = {}) {
		this.http = new MassedHttp(config, deps);
		this.launchTimeoutMs = config.launchTimeoutMs;
		this.launchTimeoutProvider = config.launchTimeoutProvider ?? null;
	}

	async inventory(): Promise<GpuSku[]> {
		const body = await this.http.request<unknown>("GET", "/gpu-inventory");
		const wire = unwrapEnvelope<GpuInventoryWire>(body, "gpu_inventory");
		if (!isRecord(wire)) return [];
		return Object.values(wire).map(toGpuSku);
	}

	async images(): Promise<VmImage[]> {
		const body = await this.http.request<unknown>("GET", "/images");
		const wire = unwrapEnvelope<VmImageWire[]>(body, "images");
		return asArray<VmImageWire>(wire).map((image) => ({
			id: image.vm_image_id,
			name: image.vm_image_name,
		}));
	}

	async listInstances(): Promise<MassedInstance[]> {
		const body = await this.http.request<unknown>("GET", "/instance");
		const wire = unwrapEnvelope<MassedInstanceWire[]>(body, "runningInstances");
		return asArray<MassedInstanceWire>(wire).map(toInstance);
	}

	async getInstance(uuid: string): Promise<MassedInstance | null> {
		try {
			const body = await this.http.request<unknown>(
				"GET",
				`/instance/${encodeURIComponent(uuid)}`,
			);
			const wire = unwrapEnvelope<MassedInstanceWire | null>(body, "runningInstance");
			if (!isRecord(wire)) return null;
			return toInstance(wire as unknown as MassedInstanceWire);
		} catch (err) {
			if (err instanceof MassedNotFoundError) return null;
			throw err;
		}
	}

	async launch(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }> {
		const body: LaunchSpecWire = {
			imageId: spec.imageId,
			productName: spec.productName,
			regionName: spec.regionName,
		};
		if (spec.instanceName !== undefined) body.instanceName = spec.instanceName;
		if (spec.command !== undefined) body.command = spec.command;
		if (spec.sshKeys !== undefined) body.sshKeys = spec.sshKeys;
		if (spec.volumeIds !== undefined) body.volumeIds = spec.volumeIds;

		const options: { retry: false; timeoutMs?: number } = { retry: false };
		const timeoutMs =
			this.launchTimeoutProvider !== null
				? this.launchTimeoutProvider()
				: this.launchTimeoutMs;
		if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;

		const wire = await this.http.request<LaunchResponseWire>(
			"POST",
			"/instance/launch",
			body,
			options,
		);
		const result: { uuid: string; warning?: string } = { uuid: wire.response };
		if (typeof wire.warning === "string" && wire.warning.length > 0) {
			result.warning = wire.warning;
		}
		return result;
	}

	async restart(uuids: string[]): Promise<void> {
		await this.http.request("POST", "/instance/restart", { instanceUuids: uuids });
	}

	async terminate(uuids: string[]): Promise<void> {
		await this.http.request("POST", "/instance/terminate", { instanceUuids: uuids });
	}

	async listSshKeys(): Promise<SshKey[]> {
		const body = await this.http.request<unknown>("GET", "/ssh-keys");
		const wire = unwrapEnvelope<SshKeyWire[]>(body, "sshKeys");
		return asArray<SshKeyWire>(wire).map((key) => toSshKey(key));
	}

	async addSshKey(name: string, publicKey: string): Promise<SshKey> {
		const body = await this.http.request<unknown>("POST", "/ssh-keys", { name, publicKey });
		const wire = unwrapEnvelope<SshKeyWire>(body, "sshKey");
		if (!isRecord(wire)) return { id: "", name, publicKey };
		return toSshKey(wire as unknown as SshKeyWire, publicKey);
	}

	async deleteSshKey(id: string): Promise<void> {
		await this.http.request("DELETE", `/ssh-keys/${encodeURIComponent(id)}`);
	}

	async validateToken(): Promise<TokenValidation> {
		const body = await this.http.request<unknown>("POST", "/account/token/validation", {});
		const wire = unwrapEnvelope<TokenValidationWire>(body, "tokenValidation");
		const parsed = isRecord(wire) ? (wire as TokenValidationWire) : {};
		return { valid: isTokenValid(parsed), scope: parseScope(parsed) };
	}
}

export function createMassedClient(
	config: MassedHttpConfig,
	logger?: Logger,
	deps: MassedHttpDeps = {},
): MassedClient {
	return new MassedHttpClient(config, { ...deps, logger: deps.logger ?? logger });
}

function toGpuSku(entry: GpuInventoryEntryWire): GpuSku {
	const instanceType = entry.instance_type;
	const specs = instanceType?.specs;
	return {
		name: instanceType?.name ?? "",
		priceCentsPerHour: toNumber(instanceType?.price_cents_per_hour),
		specs: {
			vcpu: toNumber(specs?.vcpu_count),
			ramGb: toNumber(specs?.memory_gib),
			localDiskGb: toNumber(specs?.storage_gb),
		},
		regionsWithCapacityAvailable: toRegionNames(entry.regions_with_capacity_available),
		capacityAvailable: toCapacity(entry.capacity_available),
	};
}

function toRegionNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry === "string" && entry.length > 0) {
			out.push(entry);
			continue;
		}
		if (isRecord(entry) && typeof entry.name === "string" && entry.name.length > 0) {
			out.push(entry.name);
		}
	}
	return out;
}

function toCapacity(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value > 0;
	return false;
}

function toInstance(wire: MassedInstanceWire): MassedInstance {
	const product = wire.product ?? null;
	return {
		uuid: wire.uuid,
		name: wire.name,
		ip: typeof wire.ip === "string" && wire.ip.length > 0 ? wire.ip : null,
		username: wire.username,
		status: wire.status,
		osBooted: toBool(wire.os_booted),
		active: toBool(wire.active),
		commandStartup: typeof wire.command_startup === "string" ? wire.command_startup : "",
		image: toImageName(wire.image),
		product: {
			name: typeof product?.name === "string" ? product.name : "",
			priceHr: toNumber(product?.price_hr),
			finalPriceHr: toNumber(product?.final_price_hr),
		},
	};
}

function toImageName(image: MassedInstanceWire["image"]): string {
	if (typeof image === "string") return image;
	if (isRecord(image) && typeof image.name === "string") return image.name;
	return "";
}

function toBool(value: boolean | number | null | undefined): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	return false;
}

function toNumber(value: number | string | null | undefined): number {
	const parsed = typeof value === "string" ? Number(value) : value;
	return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : 0;
}

function toSshKey(wire: SshKeyWire, fallbackPublicKey = ""): SshKey {
	const publicKey =
		typeof wire.public_key === "string" && wire.public_key.length > 0
			? wire.public_key
			: typeof wire.publicKey === "string" && wire.publicKey.length > 0
				? wire.publicKey
				: fallbackPublicKey;
	return { id: wire.id, name: wire.name, publicKey };
}

function isTokenValid(wire: TokenValidationWire): boolean {
	if (typeof wire.valid === "boolean") return wire.valid;
	if (typeof wire.message !== "string") return false;
	const message = wire.message.trim().toLowerCase();
	if (message.length === 0) return false;
	if (message.includes("invalid") || message.includes("fail") || message.includes("expired")) {
		return false;
	}
	return message.includes("valid");
}

function parseScope(wire: TokenValidationWire): "full-access" | "read-only" | "unknown" {
	const candidates: string[] = [];
	if (typeof wire.scope === "string") candidates.push(wire.scope);
	if (Array.isArray(wire.scopes)) {
		for (const scope of wire.scopes) {
			if (typeof scope === "string") candidates.push(scope);
		}
	}
	const joined = candidates.join(" ").toLowerCase();
	if (joined.includes("full")) return "full-access";
	if (joined.includes("read")) return "read-only";
	return "unknown";
}
