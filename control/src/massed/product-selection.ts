import type { GpuSku } from "../types.ts";

// One preferred product as the live inventory reports it: absent, or present with or without capacity.
export interface ProductTrial {
	productName: string;
	offered: boolean;
	capacityAvailable: boolean;
}

export interface ProductSelection {
	// The first preferred product that is offered and has capacity available, or null when none is launchable.
	selected: GpuSku | null;
	// One trial per preferred product, in preference order, so a refusal names every product that was tried.
	trials: ProductTrial[];
}

// An empty preference list would silently refuse every launch, so it fails fast instead.
export function selectProduct(inventory: readonly GpuSku[], productNames: readonly string[]): ProductSelection {
	if (productNames.length === 0) throw new Error("product preference list is empty");
	const trials: ProductTrial[] = [];
	let selected: GpuSku | null = null;
	for (const productName of productNames) {
		const sku = inventory.find((entry) => entry.name === productName);
		if (sku === undefined) {
			trials.push({ productName, offered: false, capacityAvailable: false });
			continue;
		}
		trials.push({ productName, offered: true, capacityAvailable: sku.capacityAvailable });
		if (selected === null && sku.capacityAvailable) selected = sku;
	}
	return { selected, trials };
}

// The refusal names every preferred product with its capacity state, so an operator sees why the launch did not proceed.
export function productRefusalMessage(trials: readonly ProductTrial[]): string {
	const states = trials.map((trial) => `${trial.productName} (${capacityState(trial)})`).join(", ");
	return `no capacity for any preferred product: ${states}`;
}

function capacityState(trial: ProductTrial): string {
	if (!trial.offered) return "not offered";
	return trial.capacityAvailable ? "capacity available" : "no capacity";
}
