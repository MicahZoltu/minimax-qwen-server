import { describe, expect, test } from "bun:test";
import { selectProduct, serversAvailable } from "../src/massed/product-selection.ts";
import type { GpuSku } from "../src/types.ts";

const PREFERRED = ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"];

function sku(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		serversAvailable: 1,
		...overrides,
	};
}

describe("product selection", () => {
	test("refuses an empty preference list instead of selecting nothing", () => {
		expect(() => selectProduct([sku()], [])).toThrow();
	});
});

describe("eligible server count", () => {
	test("sums the servers the vendor reports for the products a launch could take", () => {
		const selection = selectProduct(
			[
				sku({ name: "gpu_1x_pro_6000_blackwell_low_storage", serversAvailable: 2 }),
				sku({ name: "gpu_1x_pro_6000_blackwell", serversAvailable: 3 }),
				sku({ name: "gpu_1x_a100", serversAvailable: 40 }),
			],
			PREFERRED,
		);
		expect(serversAvailable(selection)).toBe(5);
	});

	test("reports no count when every preferred product answered only whether capacity is available", () => {
		const selection = selectProduct(
			[sku({ name: "gpu_1x_pro_6000_blackwell", capacityAvailable: true, serversAvailable: null })],
			PREFERRED,
		);
		expect(serversAvailable(selection)).toBeNull();
	});

	test("leaves a verdict-only product out of the total rather than counting it as one server", () => {
		const selection = selectProduct(
			[
				sku({ name: "gpu_1x_pro_6000_blackwell_low_storage", capacityAvailable: true, serversAvailable: null }),
				sku({ name: "gpu_1x_pro_6000_blackwell", serversAvailable: 4 }),
			],
			PREFERRED,
		);
		expect(serversAvailable(selection)).toBe(4);
	});

	test("reports no count when the vendor offers none of the preferred products", () => {
		const selection = selectProduct([sku({ name: "gpu_1x_a100", serversAvailable: 40 })], PREFERRED);
		expect(serversAvailable(selection)).toBeNull();
	});
});
