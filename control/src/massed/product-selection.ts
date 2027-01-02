import type { GpuSku } from "../types.ts";

// One preferred product as the live inventory reports it: absent, or present with or without capacity.
export interface ProductTrial {
	productName: string;
	offered: boolean;
	capacityAvailable: boolean;
	sku: GpuSku | null;
}

export type ProductFailure = "none-offered" | "no-capacity";

export interface ProductSelection {
	// The first preferred product that is offered and has capacity available, or null when none is launchable.
	selected: GpuSku | null;
	// One trial per preferred product, in preference order, so a refusal names every product that was tried.
	trials: ProductTrial[];
	// Why no product was selected, and null when one was.
	failure: ProductFailure | null;
}

// An empty preference list would silently refuse every launch, so it fails fast instead.
export function selectProduct(inventory: readonly GpuSku[], productNames: readonly string[]): ProductSelection {
	if (productNames.length === 0) throw new Error("product preference list is empty");
	const trials: ProductTrial[] = [];
	let selected: GpuSku | null = null;
	for (const productName of productNames) {
		const sku = inventory.find((entry) => entry.name === productName);
		if (sku === undefined) {
			trials.push({ productName, offered: false, capacityAvailable: false, sku: null });
			continue;
		}
		trials.push({ productName, offered: true, capacityAvailable: sku.capacityAvailable, sku });
		if (selected === null && sku.capacityAvailable) selected = sku;
	}
	return { selected, trials, failure: failureFor(selected, trials) };
}

// The servers the vendor reports as available for what a launch would take: the preferred products it offers, summed from the counts it reported, and null when none of them reported a count, because a yes-or-no capacity verdict is not a number of servers to report as one.
export function serversAvailable(selection: ProductSelection): number | null {
	let total = 0;
	let counted = false;
	for (const trial of selection.trials) {
		const sku = trial.sku;
		if (sku === null || sku.serversAvailable === null) continue;
		total += sku.serversAvailable;
		counted = true;
	}
	return counted ? total : null;
}

function failureFor(selected: GpuSku | null, trials: readonly ProductTrial[]): ProductFailure | null {
	if (selected !== null) return null;
	return trials.some((trial) => trial.offered) ? "no-capacity" : "none-offered";
}

// The refusal names every preferred product with its capacity state, so an operator sees why the launch did not proceed.
function productRefusalMessage(trials: readonly ProductTrial[]): string {
	const states = trials.map((trial) => `${trial.productName} (${capacityState(trial)})`).join(", ");
	return `no capacity for any preferred product: ${states}`;
}

// The refusal an operator sees for a failed selection, which is either a product Massed does not offer or every offered product being out of capacity.
export function productSelectionRefusal(selection: ProductSelection): string {
	if (selection.failure === "none-offered") {
		return `product not offered: ${selection.trials.map((trial) => trial.productName).join(", ")}`;
	}
	return productRefusalMessage(selection.trials);
}

// The product a capacity refusal is about: the first preferred product Massed offers, which is the one whose capacity was wanted.
export function refusedProduct(selection: ProductSelection): GpuSku | null {
	return selection.trials.find((trial) => trial.offered)?.sku ?? null;
}

function capacityState(trial: ProductTrial): string {
	if (!trial.offered) return "not offered";
	return trial.capacityAvailable ? "capacity available" : "no capacity";
}
