import { describe, expect, test } from "bun:test";
import { runPrerequisiteProbe } from "../src/provisioner/prerequisites.ts";
import type {
	GpuSku,
	MassedClient,
	MassedInstance,
	SshKey,
	VmImage,
} from "../src/types.ts";
import { makeSettings } from "./fakes.ts";

function sku(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_h200_nvl",
		priceCentsPerHour: 362,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

class ProbeMassed implements MassedClient {
	tokenValid = true;
	inventoryResult: GpuSku[] = [sku()];
	imagesResult: VmImage[] = [{ id: 7, name: "sglang-diffusion" }];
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
	async addSshKey(name: string, publicKey: string): Promise<SshKey> {
		return { id: "k", name, publicKey };
	}
	async deleteSshKey(): Promise<void> {}
	async validateToken(): Promise<{ valid: boolean; scope: "full-access" | "read-only" | "unknown" }> {
		return { valid: this.tokenValid, scope: "full-access" };
	}
}

describe("startup prerequisite probe", () => {
	test("reports ok when token, product, image, and key all resolve", async () => {
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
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
		const report = await runPrerequisiteProbe({ massed, settings: makeSettings() });
		expect(report.ok).toBe(false);
		const failing = report.items.filter((item) => !item.ok).map((item) => item.name);
		expect(failing).toEqual(["token", "product", "image", "ssh-key"]);
	});
});
