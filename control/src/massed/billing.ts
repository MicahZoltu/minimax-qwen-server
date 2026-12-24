import type { BillingClient } from "../types.ts";

// Massed exposes no account balance endpoint, so the client answers from a constant; the account billing endpoint reports only recharge settings, which no part of the product consumes.
export class MassedBillingClient implements BillingClient {
	async balance(): Promise<
		{ status: "available"; cents: number } | { status: "unavailable"; reason: string }
	> {
		return {
			status: "unavailable",
			reason: "Massed does not expose an account balance endpoint",
		};
	}
}

export function createBillingClient(): BillingClient {
	return new MassedBillingClient();
}
