import { errorMessage, type Logger } from "../logger.ts";
import { redactText } from "../redaction.ts";
import type { BillingBalance, BillingClient } from "../types.ts";
import { MassedHttp, type MassedHttpDeps } from "./http.ts";
import {
	type AccountBillingWire,
	type MassedError,
	type MassedHttpConfig,
	MassedPermissionError,
	decodeAccountBilling,
	isMassedError,
} from "./types.ts";

// A null balance is never zero, so a read without one names why the amount is missing instead of reporting an amount the account does not have.
const MISSING_BALANCE_REASON = "Massed reported no account balance";

export class MassedBillingClient implements BillingClient {
	private readonly http: MassedHttp;

	constructor(config: MassedHttpConfig, deps: MassedHttpDeps) {
		this.http = new MassedHttp(config, deps);
	}

	async balance(): Promise<BillingBalance> {
		let wire: AccountBillingWire;
		try {
			// The dashboard reads the balance on every page load and on every instance-status event, so a slow or unavailable vendor gets one attempt here rather than a retried burst of outbound calls holding request slots.
			wire = await this.http.requestDecoded(
				"GET",
				"/account/billing",
				decodeAccountBilling,
				undefined,
				{ retry: false },
			);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			return { status: "unavailable", reason: unavailableReason(error) };
		}
		if (wire.balanceCents === null) {
			return { status: "unavailable", reason: wire.balanceError ?? MISSING_BALANCE_REASON };
		}
		return { status: "available", cents: wire.balanceCents };
	}
}

export function createBillingClient(
	config: MassedHttpConfig,
	logger: Logger | undefined,
	deps: MassedHttpDeps,
): BillingClient {
	return new MassedBillingClient(config, { ...deps, logger: deps.logger ?? logger });
}

// Massed answers a token without the account's "View billing" permission with a 403, so the reason names the permission the operator has to grant rather than only the vendor's status text; the reason is the text the Balance row shows, so a vendor or platform message that echoes a secret is scrubbed here.
function unavailableReason(error: MassedError): string {
	const message = redactText(errorMessage(error));
	if (!(error instanceof MassedPermissionError)) return message;
	return `Massed refused the account billing read: the API token needs the account's "View billing" permission (${message})`;
}
