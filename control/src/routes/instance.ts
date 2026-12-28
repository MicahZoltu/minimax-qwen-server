import type { AppContext } from "../context.ts";
import { errorMessage } from "../logger.ts";
import { productSelectionRefusal, selectProduct, type ProductSelection } from "../massed/product-selection.ts";
import { isMassedError } from "../massed/types.ts";
import { ProvisionError, toInstanceView } from "../provisioner/instance.ts";
import { redactText } from "../redaction.ts";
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
	return toInstanceView(ctx.provisioner.current(), derivedFor(ctx), ctx.provisioner.settledError());
}

// A failed vendor read is a reported outcome rather than a failed request, so the selection it could not make and the redacted vendor reason ride together: the reason is what tells an operator a vendor outage apart from an account with no preferred product offered.
type PreferredSelection =
	| { kind: "selected"; selection: ProductSelection }
	| { kind: "failed"; reason: string };

// The inventory is a live vendor read, so a failed one leaves the preferred product unknown rather than failing the request that reports it.
async function preferredSelection(ctx: AppContext): Promise<PreferredSelection> {
	try {
		return {
			kind: "selected",
			selection: selectProduct(await ctx.massed.inventory(), ctx.constants.massed.productNames),
		};
	} catch (error) {
		if (!isMassedError(error)) throw error;
		return { kind: "failed", reason: redactText(errorMessage(error)) };
	}
}

// A terminate the provisioner classified — a teardown that ran out of attempts — is answered with its reason rather than the router's generic 500, while an unclassified defect is not this helper's to answer and propagates.
function provisionFailureResponse(error: unknown): Response | null {
	if (!(error instanceof ProvisionError)) return null;
	return conflict(error.message);
}

// A proxy in front of the host abandons a request at its own read timeout and answers its own page while the boot continues, so launch and restart answer as soon as the request is admitted and report the outcome through the record and its status event.
// The voided chain has no caller to catch a rejection, so a failed boot is logged here rather than left to reach the process-exit handler an unhandled rejection triggers.
function reportBootFailure(ctx: AppContext, operation: "launch" | "restart", boot: Promise<unknown>): void {
	void boot.catch((error: unknown) => {
		if (error instanceof ProvisionError) {
			ctx.logger.warn(`instance ${operation} failed`, { reason: errorMessage(error) });
			return;
		}
		ctx.logger.error(`instance ${operation} failed unexpectedly`, { reason: errorMessage(error) });
	});
}

export function registerInstance(router: Router<AppContext>): void {
	router.add("GET", "/api/instance", (_req, _params, ctx) => json(currentView(ctx)));

	router.add("GET", "/api/instance/availability", async (_req, _params, ctx) => {
		const selection = await preferredSelection(ctx);
		const sku = selection.kind === "selected" ? selection.selection.selected : null;
		return json({
			availability: {
				productName: sku?.name ?? null,
				launchable: sku !== null,
				regionsWithCapacityAvailable: sku?.regionsWithCapacityAvailable ?? [],
				priceCentsPerHour: sku?.priceCentsPerHour ?? null,
				// The refusal is the message the prerequisite probe and a failed launch report, so the screen names the reason no product is launchable instead of leaving an offered account and a busy one looking alike.
				refusal: selection.kind === "selected" && sku === null ? productSelectionRefusal(selection.selection) : null,
				// A failed read runs no selection, so it reports no refusal: naming the read here is what tells an operator a vendor outage apart from an account with no preferred product offered.
				inventoryRead: selection.kind === "selected" ? "ok" : "failed",
				// The vendor's own words for a failed read, already redacted, so the screen says what the vendor said rather than only that the read failed.
				inventoryReadReason: selection.kind === "failed" ? selection.reason : null,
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
				inventoryReadReason: null,
			});
		}
		const selection = await preferredSelection(ctx);
		const sku = selection.kind === "selected" ? selection.selection.selected : null;
		return json({
			productName: sku?.name ?? null,
			priceCentsPerHour: sku?.priceCentsPerHour ?? null,
			// The price comes from the same inventory read, so a failed read leaves the price unknown with the vendor's redacted reason beside it instead of an unexplained null.
			inventoryReadReason: selection.kind === "failed" ? selection.reason : null,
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
			reportBootFailure(
				ctx,
				"launch",
				ctx.provisioner.ensureInstance(regionName === undefined ? undefined : { regionName }),
			);
			return json({ instance: currentView(ctx) }, 202);
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/instance/restart",
		async (_req, _params, ctx, info) => {
			touch(info, "instance-op", ctx.watchdog);
			const start = await ctx.provisioner.startRestart();
			if (start.kind === "refused") return conflict(start.error.message);
			reportBootFailure(ctx, "restart", start.settled);
			return json({ instance: currentView(ctx) }, 202);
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
