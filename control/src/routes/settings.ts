import type { AppContext } from "../context.ts";
import { errorMessage } from "../logger.ts";
import { isMassedError } from "../massed/types.ts";
import { clearControlKeyMarker } from "../provisioner/control-key.ts";
import { redactText } from "../redaction.ts";
import { body, json, type Router } from "../router.ts";
import { isSecretName, SECRET_NAMES, secretValueProblem } from "../secrets.ts";
import { validateRuntimeSettings } from "../settings.ts";
import type { RuntimeSettings } from "../types.ts";
import { badRequest } from "./shared.ts";

// The settings validator and the ssh tunnel manager report expected failures with a plain Error, so this distinguishes them from a subclass (for example TypeError) that signals a programming error.
export function isPlainError(error: unknown): error is Error {
	return error instanceof Error && error.constructor === Error;
}

const ENVELOPE_KEY = "runtime";
const BARE_KEYS = ["web", "massed", "tela"];

// PUT /api/settings takes the bare {web, massed, tela} document the admin UI sends and the {"runtime": {...}} envelope GET returns; any other top-level key is refused instead of ignored, so a mis-shaped write cannot answer 200 while leaving the settings at their previous values.
function unwrapSettingsPatch(payload: Record<string, unknown>): unknown {
	const keys = Object.keys(payload);
	if (keys.includes(ENVELOPE_KEY)) {
		const extra = keys.find((key) => key !== ENVELOPE_KEY);
		if (extra !== undefined) {
			throw new Error(`settings has an unexpected top-level key "${extra}" alongside "${ENVELOPE_KEY}"`);
		}
		return payload[ENVELOPE_KEY];
	}
	const unexpected = keys.find((key) => !BARE_KEYS.includes(key));
	if (unexpected !== undefined) {
		throw new Error(`settings has an unexpected top-level key "${unexpected}"`);
	}
	return payload;
}

function secretStatus(ctx: AppContext): Record<string, boolean> {
	const status: Record<string, boolean> = {};
	for (const name of SECRET_NAMES) status[name] = ctx.secrets.has(name);
	return status;
}

// A settings or secret write is where the operator supplies the token the control plane registers its key with, so the re-check retries the registration before it probes.
// The voided chain has no caller to catch a rejection, so an unexpected defect is logged here rather than going unhandled.
function refreshPrerequisitesInBackground(ctx: AppContext): void {
	void ctx.refreshPrerequisites().catch((error) => {
		if (!isMassedError(error)) {
			ctx.logger.error("prerequisite reprobe failed unexpectedly", { error: errorMessage(error) });
			return;
		}
		ctx.logger.error("prerequisite reprobe failed", { error: error.message });
	});
}

type SettingsPatchResult =
	| { kind: "ok"; patch: unknown }
	| { kind: "invalid"; message: string };

// The settings validator reports invalid input only by throwing a plain Error, so this boundary turns that failure into a message; validating before persisting keeps a storage write failure out of the validation path so it still propagates.
function validateSettingsPatch(
	payload: Record<string, unknown>,
	defaults: RuntimeSettings,
): SettingsPatchResult {
	try {
		const patch = unwrapSettingsPatch(payload);
		validateRuntimeSettings(patch, defaults);
		return { kind: "ok", patch };
	} catch (error) {
		if (isPlainError(error)) return { kind: "invalid", message: error.message };
		throw error;
	}
}

interface SshKeyListing {
	sshKeys: Array<{ id: string; name: string }>;
	sshKeysRead: "ok" | "failed";
	sshKeysReadReason: string | null;
}

// The dropdown that picks massed.extraSshKeyName offers the account's keys, which is a live vendor read, so a failed read reports itself as failed rather than emptying the list without a word or failing the request that draws the settings panel, and the vendor's redacted reason rides with it so the panel can say why the listing failed.
async function sshKeyListing(ctx: AppContext): Promise<SshKeyListing> {
	try {
		// The Admin view reads this listing each time it opens, so a slow vendor gets one attempt here rather than the whole retry budget, for the same reason the balance read in control/src/massed/billing.ts sets retry: false.
		const keys = await ctx.massed.listSshKeys({ retry: false });
		return {
			sshKeys: keys.map((key) => ({ id: key.id, name: key.name })),
			sshKeysRead: "ok",
			sshKeysReadReason: null,
		};
	} catch (error) {
		if (!isMassedError(error)) throw error;
		return { sshKeys: [], sshKeysRead: "failed", sshKeysReadReason: redactText(errorMessage(error)) };
	}
}

export function registerSettings(router: Router<AppContext>): void {
	router.add(
		"GET",
		"/api/settings",
		(_req, _params, ctx) => json({ runtime: ctx.settingsStore.runtime() }),
		{ admin: true },
	);

	router.add(
		"GET",
		"/api/settings/ssh-keys",
		async (_req, _params, ctx) => json(await sshKeyListing(ctx)),
		{ admin: true },
	);

	router.add(
		"PUT",
		"/api/settings",
		async (req, _params, ctx) => {
			const payload = await body(req);
			if (payload === null || typeof payload !== "object") {
				return badRequest("settings body must be an object");
			}
			const validated = validateSettingsPatch(payload, ctx.settingsStore.runtime());
			if (validated.kind === "invalid") return badRequest(validated.message);
			const runtime = ctx.settingsStore.update(validated.patch);
			refreshPrerequisitesInBackground(ctx);
			return json({ runtime });
		},
		{ admin: true },
	);

	router.add(
		"GET",
		"/api/settings/secrets",
		(_req, _params, ctx) => json({ secrets: secretStatus(ctx) }),
		{ admin: true },
	);

	router.add(
		"PUT",
		"/api/settings/secrets/:name",
		async (req, params, ctx) => {
			const name = params.name ?? "";
			if (!isSecretName(name)) return badRequest("unknown secret name");
			const payload = await body(req);
			const value = typeof payload?.value === "string" ? payload.value : "";
			if (value.length === 0) return badRequest("value is required");
			const problem = secretValueProblem(name, value);
			if (problem !== null) return badRequest(problem);
			if (name !== "sshPrivateKey") {
				// A secret is stored only once its test proves it works for what this deployment uses it for, and each check it failed rides beside the refusal so two failures read as two errors the operator can tell apart.
				const failures = await ctx.credentials.test(name, value);
				if (failures.length > 0) {
					return json({ error: `${name} was not saved: its test failed`, failures }, 400);
				}
			}
			ctx.secrets.write(name, value);
			refreshPrerequisitesInBackground(ctx);
			return json({ ok: true });
		},
		{ admin: true },
	);

	router.add(
		"DELETE",
		"/api/settings/secrets/:name",
		(_req, params, ctx) => {
			const name = params.name ?? "";
			if (!isSecretName(name)) return badRequest("unknown secret name");
			ctx.secrets.remove(name);
			// The claim records the public line of the key the control plane generated, so deleting that key would leave an ownership claim over a key that is gone.
			if (name === "sshPrivateKey") clearControlKeyMarker(ctx.settingsStore);
			refreshPrerequisitesInBackground(ctx);
			return json({ ok: true });
		},
		{ admin: true },
	);
}
