import type { AppContext } from "../context.ts";
import { errorMessage } from "../logger.ts";
import { productSelectionRefusal, selectProduct, type ProductSelection } from "../massed/product-selection.ts";
import { isMassedError } from "../massed/types.ts";
import { ProvisionError, toInstanceView } from "../provisioner/instance.ts";
import { redactText } from "../redaction.ts";
import { body, json, type Router } from "../router.ts";
import type { InstanceRecord, InstanceView } from "../types.ts";
import { badRequest, computeSpendCents, conflict, deriveInstance, errorResponse, touch } from "./shared.ts";

// The cooldown keeps a member from restarting the shared instance as soon as it turns ready, which would keep that instance booting and out of the idle watchdog's reach, so the number must outlast the longest boot a restart can spend: `awaitReady` allows three fresh `provision.bootTimeoutSec` windows — two `pollBoot` waits and the `waitForHealth` wait — plus two `provision.sshTimeoutSec` windows, 7800 s at the shipped values, and the two auto-restart RPCs inside that chain can each run four attempts at a 15 s timeout with a `Retry-After` capped at 300 s, which puts the worst case near three hours.
const RESTART_COOLDOWN_MS = 4 * 60 * 60_000;
// A region name is a short vendor label, so an oversized request is refused before the inventory read rather than forwarded.
const MAX_REGION_NAME_CHARS = 64;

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

// A launch on a record that is launching, booting, ready, or tearing down starts nothing — the provisioner answers the live record instead of a new instance — so the request is refused with the state that blocks it instead of being accepted as a launch that does nothing.
function launchStateRefusal(record: InstanceRecord | null): string | null {
	if (record === null) return null;
	switch (record.status) {
		case "launching":
			return "the instance is already launching; wait for it to become ready";
		case "booting":
			return "the instance is already booting; wait for it to become ready";
		case "ready":
			return "the instance is already running; terminate it before launching another";
		case "tearing-down":
			return "the instance is being terminated; launch once it is gone";
		case "error":
		case "terminated":
			return null;
	}
}

// A launch body's regionName is the one value a member sends that would outlive their request, so it is checked here against the regions Massed reports capacity in for the product a launch would buy: a value outside that list fails this request instead of reaching the provisioner and every launch after it.
type RequestedRegion =
	| { kind: "none" }
	| { kind: "named"; regionName: string }
	| { kind: "refused"; response: Response };

async function requestedRegion(ctx: AppContext, raw: unknown): Promise<RequestedRegion> {
	if (raw === undefined) return { kind: "none" };
	if (typeof raw !== "string") return { kind: "refused", response: badRequest("regionName must be a string") };
	const regionName = raw.trim();
	if (regionName.length === 0) return { kind: "none" };
	if (regionName.length > MAX_REGION_NAME_CHARS) {
		return {
			kind: "refused",
			response: badRequest(`regionName must be at most ${MAX_REGION_NAME_CHARS} characters`),
		};
	}
	const selection = await preferredSelection(ctx);
	if (selection.kind === "failed") {
		return {
			kind: "refused",
			response: errorResponse(`regionName not checked: the product inventory read failed: ${selection.reason}`, 503),
		};
	}
	const sku = selection.selection.selected;
	// No product has capacity, so the launch refuses for capacity whatever region it names; the override is dropped rather than forwarded unvalidated, so the launch proceeds with the configured region and the capacity refusal lands in lastError.
	if (sku === null) return { kind: "none" };
	if (sku.regionsWithCapacityAvailable.includes(regionName)) return { kind: "named", regionName };
	const available = sku.regionsWithCapacityAvailable.join(", ");
	return {
		kind: "refused",
		response: badRequest(
			`regionName ${regionName} has no capacity available for ${sku.name}; regions with capacity: ${available.length > 0 ? available : "none"}`,
		),
	};
}

// A terminate the provisioner classified — a teardown that ran out of attempts — is answered with its reason rather than the router's generic 500, while an unclassified defect is not this helper's to answer and propagates.
function provisionFailureResponse(error: unknown): Response | null {
	if (!(error instanceof ProvisionError)) return null;
	return conflict(error.message);
}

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
	let lastRestartAt: number | null = null;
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

	// The shared instance is deliberately operable by every signed-in user, so none of the three instance operations carries an admin flag; `docs/deployment.md` "A user who queues without administering" records that behavior, its admin parity, and the guards that keep one member out of another's running job.
	router.add("POST", "/api/instance/launch", async (req, _params, ctx, info) => {
		const blocked = launchStateRefusal(ctx.provisioner.current());
		if (blocked !== null) return conflict(blocked);
		const payload = await body(req);
		const region = await requestedRegion(ctx, payload?.regionName);
		if (region.kind === "refused") return region.response;
		// The body read and the region's inventory read both await, so the same guard runs again here: a launch that lost that race answers the state that now blocks it instead of touching the watchdog for a launch that starts nothing.
		const changed = launchStateRefusal(ctx.provisioner.current());
		if (changed !== null) return conflict(changed);
		// The watchdog is touched only once the launch is admitted, so a member repeating a refused launch cannot hold an idle instance past its idle window.
		touch(info, "instance-op", ctx.watchdog, "launch");
		reportBootFailure(
			ctx,
			"launch",
			ctx.provisioner.ensureInstance(region.kind === "named" ? { regionName: region.regionName } : undefined),
		);
		return json({ instance: currentView(ctx) }, 202);
	});

	router.add("POST", "/api/instance/restart", async (_req, _params, ctx, info) => {
		const now = ctx.now();
		if (lastRestartAt !== null && now - lastRestartAt < RESTART_COOLDOWN_MS) {
			return conflict("the instance was restarted recently; wait before restarting it again");
		}
		const start = await ctx.provisioner.startRestart();
		if (start.kind === "refused") return conflict(start.error.message);
		lastRestartAt = now;
		touch(info, "instance-op", ctx.watchdog, "restart");
		reportBootFailure(ctx, "restart", start.settled);
		return json({ instance: currentView(ctx) }, 202);
	});

	router.add("POST", "/api/instance/terminate", async (_req, _params, ctx, info) => {
		// `current()` answers null only for an absent record or one in status `terminated`, while a record left in `error` keeps the termination time a failed launch or an out-of-band teardown wrote, so both are read here: a repeat terminate is refused instead of writing `tearing-down` and a fresh termination time over a record whose vendor instance is already gone.
		const current = ctx.provisioner.current();
		if (current === null || current.terminatedAt !== null) return conflict("there is no live instance to terminate");
		// A record with no vendor id yet is a launch still asking Massed for an instance, so a teardown here has nothing to terminate and the launch chain would go on to buy one afterwards; the refusal sends the caller back once the instance exists.
		if (current.status === "launching") {
			return conflict("the instance is still launching; terminate it once it has started");
		}
		try {
			const outcome = await ctx.watchdog.drainAndTeardown("manual terminate", true);
			if (outcome.kind === "drain-timeout") {
				return conflict(`drain timed out: ${outcome.detail}`);
			}
			if (outcome.kind === "busy") return conflict(outcome.detail);
			// The watchdog is touched only once the teardown is admitted, so a refused terminate cannot hold an idle instance past its idle window.
			touch(info, "instance-op", ctx.watchdog, "terminate");
			await ctx.tunnels.closeAll();
			return json({ ok: true });
		} catch (error) {
			const failure = provisionFailureResponse(error);
			if (failure !== null) return failure;
			throw error;
		}
	});
}
