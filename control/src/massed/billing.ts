import type { BillingClient, MassedInstance } from "../types.ts";
import { MassedHttp, type MassedHttpDeps } from "./http.ts";
import { type BillingInfoWire, type MassedHttpConfig, isRecord, unwrapEnvelope } from "./types.ts";

export interface BillingClientOptions {
	now?: () => number;
	startedAt?: number;
	config?: MassedHttpConfig;
	deps?: MassedHttpDeps;
}

export class MassedBillingClient implements BillingClient {
	private readonly now: () => number;
	private readonly fixedStart: number | null;
	private readonly starts = new Map<string, number>();
	private readonly http: MassedHttp | null;

	constructor(options: BillingClientOptions = {}) {
		this.now = options.now ?? Date.now;
		this.fixedStart = options.startedAt ?? null;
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

	sessionSpend(instance: MassedInstance): number {
		const start = this.startFor(instance.uuid);
		const elapsedMs = Math.max(0, this.now() - start);
		const billedMinutes = Math.ceil(elapsedMs / 60_000);
		const priceCentsPerHour = Math.round(instance.product.priceHr * 100);
		return Math.ceil((billedMinutes * priceCentsPerHour) / 60);
	}

	private startFor(uuid: string): number {
		if (this.fixedStart !== null) return this.fixedStart;
		const existing = this.starts.get(uuid);
		if (existing !== undefined) return existing;
		const start = this.now();
		this.starts.set(uuid, start);
		return start;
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
