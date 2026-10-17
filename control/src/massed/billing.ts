import type { BillingClient } from "../types.ts";
import { MassedHttp, type MassedHttpDeps } from "./http.ts";
import { type BillingInfoWire, type MassedHttpConfig, decodeBillingInfo, isMassedError } from "./types.ts";

export type BillingClientOptions =
	| { config: MassedHttpConfig; deps: MassedHttpDeps }
	| { config?: undefined; deps?: MassedHttpDeps };

export class MassedBillingClient implements BillingClient {
	private readonly http: MassedHttp | null;

	constructor(options: BillingClientOptions = {}) {
		this.http = options.config !== undefined ? new MassedHttp(options.config, options.deps) : null;
	}

	async balance(): Promise<
		{ status: "available"; cents: number } | { status: "unavailable"; reason: string }
	> {
		return {
			status: "unavailable",
			reason: "Massed does not expose an account balance endpoint",
		};
	}

	async billingConfigured(): Promise<boolean> {
		if (this.http === null) return false;
		try {
			const info = await this.http.requestDecoded("GET", "/account/billing", decodeBillingInfo);
			return hasRechargeSettings(info);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			return false;
		}
	}
}

function hasRechargeSettings(info: BillingInfoWire): boolean {
	return (
		typeof info.billingMethod === "string" ||
		typeof info.rechargeAmountCents === "number" ||
		typeof info.rechargeThresholdCents === "number"
	);
}

export function createBillingClient(options: BillingClientOptions = {}): BillingClient {
	return new MassedBillingClient(options);
}
