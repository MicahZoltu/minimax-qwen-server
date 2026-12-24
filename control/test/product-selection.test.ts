import { describe, expect, test } from "bun:test";
import { selectProduct } from "../src/massed/product-selection.ts";
import type { GpuSku } from "../src/types.ts";

function sku(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { gpu: "RTX PRO 6000 Blackwell", vramGb: 96, vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

describe("product selection", () => {
	test("refuses an empty preference list instead of selecting nothing", () => {
		expect(() => selectProduct([sku()], [])).toThrow("product preference list is empty");
	});
});
