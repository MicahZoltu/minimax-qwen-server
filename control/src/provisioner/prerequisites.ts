import { errorMessage } from "../logger.ts";
import { isMassedError } from "../massed/types.ts";
import { productSelectionRefusal, selectProduct } from "../massed/product-selection.ts";
import type { ControlConstants } from "../constants.ts";
import type { SettingsProvider } from "../settings.ts";
import type {
	MassedClient,
	PrerequisiteItem,
	PrerequisiteReport,
	Settings,
} from "../types.ts";

export interface PrerequisiteState {
	current(): PrerequisiteReport | null;
	set(report: PrerequisiteReport): void;
}

export class MutablePrerequisiteState implements PrerequisiteState {
	private report: PrerequisiteReport | null = null;

	current(): PrerequisiteReport | null {
		return this.report;
	}

	set(report: PrerequisiteReport): void {
		this.report = report;
	}
}

export interface PrerequisiteProbeDeps {
	massed: MassedClient;
	settings: Settings;
	constants: ControlConstants;
	settingsProvider?: SettingsProvider;
	clock: () => number;
}

export async function runPrerequisiteProbe(
	deps: PrerequisiteProbeDeps,
): Promise<PrerequisiteReport> {
	const massed = deps.massed;
	const settings = deps.settingsProvider !== undefined ? deps.settingsProvider.get() : deps.settings;
	const clock = deps.clock;
	const items: PrerequisiteItem[] = [];

	items.push(
		await probe("token", async () => {
			const result = await massed.validateToken();
			if (!result.valid) return { ok: false, detail: "token rejected by Massed" };
			// Massed's validation response carries no scope field and does not fix what a reported scope is called, so "unknown" covers both an unreported scope and one naming neither full access nor read-only; that is the normal case, and a bare "unknown" reads as a failure the probe does not report.
			if (result.scope === "unknown") {
				return { ok: true, detail: "scope unknown (Massed reports no full-access or read-only scope)" };
			}
			return { ok: true, detail: `scope ${result.scope}` };
		}),
	);

	items.push(
		await probe("product", async () => {
			const selection = selectProduct(await massed.inventory(), deps.constants.massed.productNames);
			if (selection.selected !== null) {
				return {
					ok: true,
					detail: `${selection.selected.name} offered, capacity available`,
				};
			}
			const detail = productSelectionRefusal(selection);
			// A preferred product offered with no capacity is a self-clearing condition the launch path retries, so only a product Massed does not offer at all fails the configuration.
			if (selection.failure === "no-capacity") return { ok: true, detail };
			return { ok: false, detail };
		}),
	);

	items.push(
		await probe("image", async () => {
			const { imageId, imageName } = settings.massed;
			if (imageId !== null && imageName !== null) {
				return { ok: false, detail: "imageId and imageName are mutually exclusive" };
			}
			if (imageId !== null) return { ok: true, detail: `imageId ${imageId}` };
			if (imageName === null) return { ok: false, detail: "no image configured" };
			const images = await massed.images();
			const match = images.find((entry) => entry.name === imageName);
			if (match === undefined) return { ok: false, detail: `image not found: ${imageName}` };
			return { ok: true, detail: `imageId ${match.id}` };
		}),
	);

	items.push(
		await probe("ssh-key", async () => {
			const name = settings.massed.sshKeyName;
			if (name === null || name.length === 0) {
				return { ok: false, detail: "no SSH key name configured" };
			}
			const keys = await massed.listSshKeys();
			if (!keys.some((key) => key.name === name)) {
				return { ok: false, detail: `SSH key not registered: ${name}` };
			}
			return { ok: true, detail: name };
		}),
	);

	return {
		ok: items.every((item) => item.ok),
		checkedAt: new Date(clock()).toISOString(),
		items,
	};
}

async function probe(
	name: string,
	run: () => Promise<{ ok: boolean; detail: string }>,
): Promise<PrerequisiteItem> {
	try {
		const result = await run();
		return { name, ok: result.ok, detail: result.detail };
	} catch (error) {
		if (!isMassedError(error)) throw error;
		return { name, ok: false, detail: errorMessage(error) };
	}
}
