import type { AppContext } from "../context.ts";
import { productSelectionRefusal, selectProduct, type ProductSelection } from "../massed/product-selection.ts";
import { isMassedError } from "../massed/types.ts";
import { ProvisionError, toInstanceView } from "../provisioner/instance.ts";
import { body, json, type Router } from "../router.ts";
import type { InstanceView } from "../types.ts";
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

// The inventory is a live vendor read, so a failed one leaves the preferred product unknown rather than failing the request that reports it.
async function preferredSelection(ctx: AppContext): Promise<ProductSelection | null> {
	try {
		return selectProduct(await ctx.massed.inventory(), ctx.constants.massed.productNames);
	} catch (error) {
		if (!isMassedError(error)) throw error;
		return null;
	}
}

// Restart and terminate both ask Massed to act on the instance a record names, so a failure the provisioner classified — no instance to restart, a vendor instance that is gone, a teardown that ran out of attempts — is answered with its reason rather than the router's generic 500.
function provisionFailureResponse(error: unknown): Response | null {
	if (!(error instanceof ProvisionError)) return null;
	return conflict(error.message);
}

export function registerInstance(router: Router<AppContext>): void {
	router.add("GET", "/api/instance", (_req, _params, ctx) => json(currentView(ctx)));

	router.add("GET", "/api/instance/availability", async (_req, _params, ctx) => {
		const selection = await preferredSelection(ctx);
		const sku = selection === null ? null : selection.selected;
		return json({
			availability: {
				productName: sku?.name ?? null,
				launchable: sku !== null,
				regionsWithCapacityAvailable: sku?.regionsWithCapacityAvailable ?? [],
				priceCentsPerHour: sku?.priceCentsPerHour ?? null,
				// The refusal is the message the prerequisite probe and a failed launch report, so the screen names the reason no product is launchable instead of leaving an offered account and a busy one looking alike.
				refusal: selection === null || sku !== null ? null : productSelectionRefusal(selection),
				// A failed read runs no selection, so it reports no refusal: naming the read here is what tells an operator a vendor outage apart from an account with no preferred product offered.
				inventoryRead: selection === null ? "failed" : "ok",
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
		if (record !== null && record.productName.length > 0) {
			return json({
				productName: record.productName,
				priceCentsPerHour: record.priceCentsPerHour,
			});
		}
		const selection = await preferredSelection(ctx);
		const sku = selection === null ? null : selection.selected;
		return json({
			productName: sku?.name ?? null,
			priceCentsPerHour: sku?.priceCentsPerHour ?? null,
		});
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
			try {
				const record = await ctx.provisioner.restart();
				return json({ instance: toInstanceView(record, derivedFor(ctx)) });
			} catch (error) {
				const failure = provisionFailureResponse(error);
				if (failure !== null) return failure;
				throw error;
			}
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/instance/terminate",
		async (_req, _params, ctx, info) => {
			touch(info, "instance-op", ctx.watchdog);
			try {
				const outcome = await ctx.watchdog.drainAndTeardown("manual terminate", true);
				if (outcome.kind === "drain-timeout") {
					return conflict(`drain timed out: ${outcome.detail}`);
				}
				if (outcome.kind === "busy") return conflict(outcome.detail);
				await ctx.tunnels.closeAll();
				return json({ ok: true });
			} catch (error) {
				const failure = provisionFailureResponse(error);
				if (failure !== null) return failure;
				throw error;
			}
		},
		{ admin: true },
	);
}
