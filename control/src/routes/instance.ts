import type { AppContext } from "../context.ts";
import { selectProduct } from "../massed/product-selection.ts";
import { isMassedError } from "../massed/types.ts";
import { toInstanceView } from "../provisioner/instance.ts";
import { body, json, type Router } from "../router.ts";
import type { GpuSku, InstanceView } from "../types.ts";
import { badRequest, computeSpendCents, conflict, deriveInstance, touch } from "./shared.ts";

function derivedFor(ctx: AppContext): "busy" | "idle" | null {
	const running = ctx.queue.list({ status: "running" }).length > 0;
	return deriveInstance(
		ctx.provisioner.current(),
		running,
		ctx.now(),
		ctx.constants.watchdog.reminderMinutes[0] ?? ctx.constants.watchdog.idleMinutes,
	);
}

function currentView(ctx: AppContext): InstanceView {
	return toInstanceView(ctx.provisioner.current(), derivedFor(ctx));
}

export function registerInstance(router: Router<AppContext>): void {
	router.add("GET", "/api/instance", (_req, _params, ctx) => json(currentView(ctx)));

	router.add("GET", "/api/instance/availability", async (_req, _params, ctx) => {
		const record = ctx.provisioner.current();
		const productNames = ctx.constants.massed.productNames;
		let sku: GpuSku | null = null;
		try {
			sku = selectProduct(await ctx.massed.inventory(), productNames).selected;
		} catch (error) {
			if (!isMassedError(error)) throw error;
		}
		return json({
			availability: {
				productNames,
				productName: sku?.name ?? null,
				capacityAvailable: sku !== null,
				regionsWithCapacityAvailable: sku?.regionsWithCapacityAvailable ?? [],
				priceCentsPerHour: record?.priceCentsPerHour ?? sku?.priceCentsPerHour ?? null,
			},
		});
	});

	router.add("GET", "/api/instance/balance", async (_req, _params, ctx) => {
		const balance = await ctx.billing.balance();
		const record = ctx.provisioner.current();
		return json({ balance, spendCents: computeSpendCents(record, ctx.now()) });
	});

	router.add("GET", "/api/instance/price", async (_req, _params, ctx) => {
		const record = ctx.provisioner.current();
		const productNames = ctx.constants.massed.productNames;
		let productName = record !== null && record.productName.length > 0 ? record.productName : null;
		let priceCentsPerHour = record?.priceCentsPerHour ?? null;
		if (productName === null || priceCentsPerHour === null) {
			try {
				const sku = selectProduct(await ctx.massed.inventory(), productNames).selected;
				if (sku !== null) {
					productName ??= sku.name;
					priceCentsPerHour ??= sku.priceCentsPerHour;
				}
			} catch (error) {
				if (!isMassedError(error)) throw error;
			}
		}
		return json({ productNames, productName, priceCentsPerHour });
	});

	router.add(
		"POST",
		"/api/instance/launch",
		async (req, _params, ctx, info) => {
			const payload = await body(req);
			if (payload?.regionName !== undefined && typeof payload.regionName !== "string") {
				return badRequest("regionName must be a string");
			}
			const regionName =
				typeof payload?.regionName === "string" && payload.regionName.trim().length > 0
					? payload.regionName.trim()
					: undefined;
			touch(info, "instance-op", ctx.watchdog);
			const record = await ctx.provisioner.ensureInstance(
				regionName === undefined ? undefined : { regionName },
			);
			return json({ instance: toInstanceView(record, derivedFor(ctx)) });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/instance/restart",
		async (_req, _params, ctx, info) => {
			touch(info, "instance-op", ctx.watchdog);
			const record = await ctx.provisioner.restart();
			return json({ instance: toInstanceView(record, derivedFor(ctx)) });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/instance/terminate",
		async (_req, _params, ctx, info) => {
			touch(info, "instance-op", ctx.watchdog);
			const outcome = await ctx.watchdog.drainAndTeardown("manual terminate", true);
			if (outcome.kind === "drain-timeout") {
				return conflict(`drain timed out: ${outcome.detail}`);
			}
			if (outcome.kind === "busy") return conflict(outcome.detail);
			await ctx.tunnels.closeAll();
			return json({ ok: true });
		},
		{ admin: true },
	);
}
