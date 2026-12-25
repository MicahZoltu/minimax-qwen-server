import { describe, expect, test } from "bun:test";
import { MassedTransportError } from "../src/massed/types.ts";
import { runPrerequisiteProbe } from "../src/provisioner/prerequisites.ts";
import type {
	GpuSku,
	MassedClient,
	MassedInstance,
	SshKey,
	VmImage,
} from "../src/types.ts";
import { makeConstants, makeSettings } from "./fakes.ts";

function sku(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

class ProbeMassed implements MassedClient {
	tokenValid = true;
	tokenError: Error | null = null;
	tokenScope: "full-access" | "read-only" | "unknown" = "full-access";
	inventoryResult: GpuSku[] = [sku()];
	imagesResult: VmImage[] = [{ id: 7, name: "tela-runtime" }];
	keysResult: SshKey[] = [{ id: "k1", name: "control", publicKey: "ssh-ed25519 AAAA" }];

	async inventory(): Promise<GpuSku[]> {
		return this.inventoryResult;
	}
	async images(): Promise<VmImage[]> {
		return this.imagesResult;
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
		return this.keysResult;
	}
	async validateToken(): Promise<{ valid: boolean; scope: "full-access" | "read-only" | "unknown" }> {
		if (this.tokenError !== null) throw this.tokenError;
		return { valid: this.tokenValid, scope: this.tokenScope };
	}
}

describe("startup prerequisite probe", () => {
	test("reports ok when token, product, image, and key all resolve", async () => {
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		expect(report.ok).toBe(true);
		expect(report.items.map((item) => item.name)).toEqual(["token", "product", "image", "ssh-key"]);
	});

	test("reports the failing prerequisites without throwing", async () => {
		const massed = new ProbeMassed();
		massed.tokenValid = false;
		massed.inventoryResult = [sku({ name: "other" })];
		massed.imagesResult = [];
		massed.keysResult = [];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		expect(report.ok).toBe(false);
		const failing = report.items.filter((item) => !item.ok).map((item) => item.name);
		expect(failing).toEqual(["token", "product", "image", "ssh-key"]);
	});

	test("names the missing capacity without failing the configuration when every offered product is full", async () => {
		const massed = new ProbeMassed();
		massed.inventoryResult = [sku({ capacityAvailable: false })];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		const product = report.items.find((item) => item.name === "product");
		expect(product?.ok).toBe(true);
		expect(product?.detail).toContain("no capacity for any preferred product");
	});

	test("reports the preferred products as not offered when Massed offers none of them", async () => {
		const massed = new ProbeMassed();
		massed.inventoryResult = [sku({ name: "other" })];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		const product = report.items.find((item) => item.name === "product");
		expect(product?.ok).toBe(false);
		expect(product?.detail).toContain("product not offered");
		expect(product?.detail).not.toContain("no capacity");
	});

	test("reports an unknown scope as ok rather than a failed prerequisite", async () => {
		const massed = new ProbeMassed();
		massed.tokenScope = "unknown";
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		const token = report.items.find((item) => item.name === "token");
		expect(token?.ok).toBe(true);
		expect(token?.detail).toContain("scope unknown");
		expect(report.ok).toBe(true);
	});

	test("classifies a massed failure as a failed prerequisite item", async () => {
		const massed = new ProbeMassed();
		massed.tokenError = new MassedTransportError("network down");
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			clock: () => 0,
		});
		expect(report.ok).toBe(false);
		const token = report.items.find((item) => item.name === "token");
		expect(token?.ok).toBe(false);
		expect(token?.detail).toContain("network down");
	});

	test("propagates a non-massed programming error", async () => {
		const massed = new ProbeMassed();
		massed.tokenError = new TypeError("probe bug");
		await expect(
			runPrerequisiteProbe({
				massed,
				settings: makeSettings(),
				constants: makeConstants(),
				clock: () => 0,
			}),
		).rejects.toThrow("probe bug");
	});
});
