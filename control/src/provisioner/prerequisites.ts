import { errorMessage } from "../logger.ts";
import { isMassedError } from "../massed/types.ts";
import { productSelectionRefusal, selectProduct } from "../massed/product-selection.ts";
import { redactText } from "../redaction.ts";
import type { ControlConstants } from "../constants.ts";
import type { SettingsProvider } from "../settings.ts";
import type {
	MassedClient,
	PrerequisiteItem,
	PrerequisiteReport,
	Settings,
} from "../types.ts";
import {
	sshKeyNamesToAttach,
	unattachableSshKeyDetail,
	unattachableSshKeyNames,
	type ControlKeyRegistrationState,
} from "./control-key.ts";
import { launchRefusal } from "./launch-preconditions.ts";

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
	controlKeyRegistration: ControlKeyRegistrationState;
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
			return { ok: true, detail: "token validated" };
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

	// The launch image is built in rather than a setting, so this row reports the pinned image and can never fail for want of one.
	items.push(
		await probe("image", async () => ({
			ok: true,
			detail: `imageId ${deps.constants.massed.launchImageId}`,
		})),
	);

	// The control plane attaches its own generated key plus any extra key the operator named, so this row reports the same names a launch would attach and names the one Massed cannot attach.
	items.push(
		await probe("ssh-key", async () => {
			const attachment = sshKeyNamesToAttach(settings, deps.constants);
			if (attachment.kind === "refusal") return { ok: false, detail: attachment.reason };
			const registered = await massed.listSshKeys();
			const detail = unattachableSshKeyDetail(
				unattachableSshKeyNames(attachment.names, registered, settings, deps.constants),
				deps.constants.massed.controlKeyName,
				deps.controlKeyRegistration.lastFailure(),
			);
			if (detail !== null) return { ok: false, detail };
			// Massed holds the control-plane key this control plane derived, so a refusal recorded for an earlier registration attempt is no longer true of the state this row reports.
			deps.controlKeyRegistration.clear();
			return { ok: true, detail: attachment.names.join(", ") };
		}),
	);

	// The launch path refuses on this same verdict, and the detail names only the failing check because the status snapshot is readable by non-admin members.
	items.push(
		await probe("launch", async () => {
			const refusal = launchRefusal(settings, deps.constants);
			if (refusal !== null) return { ok: false, detail: refusal };
			return { ok: true, detail: "launch preconditions satisfied" };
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
		// The row is rendered in the dashboard and printed in the Logs snapshot, so a vendor message is scrubbed here whatever the vendor client already did to it.
		return { name, ok: false, detail: redactText(errorMessage(error)) };
	}
}
