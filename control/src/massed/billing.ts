import type { BillingClient } from "../types.ts";
import { MassedHttp, type MassedHttpDeps } from "./http.ts";
import { type BillingInfoWire, type MassedHttpConfig, isRecord, unwrapEnvelope } from "./types.ts";

export interface BillingClientOptions {
	config?: MassedHttpConfig;
	deps?: MassedHttpDeps;
}

export class MassedBillingClient implements BillingClient {
	private readonly http: MassedHttp | null;

	constructor(options: BillingClientOptions = {}) {
		this.http = options.config ? new MassedHttp(options.config, options.deps) : null;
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
			const body = await this.http.request<unknown>("GET", "/account/billing");
			const info = unwrapEnvelope<BillingInfoWire | null>(body, "billing");
			if (!isRecord(info)) return false;
			return hasRechargeSettings(info as BillingInfoWire);
		} catch {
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
