import type { AppContext } from "../context.ts";
import { isMassedError } from "../massed/types.ts";
import { body, json, type Router } from "../router.ts";
import { isSecretName, SECRET_NAMES } from "../secrets.ts";
import { validateRuntimeSettings } from "../settings.ts";
import type { RuntimeSettings } from "../types.ts";
import { badRequest } from "./shared.ts";

// The settings validator reports invalid input with a plain Error, so this distinguishes that expected failure from a subclass (for example TypeError) that signals a programming error.
function isPlainError(error: unknown): error is Error {
	return error instanceof Error && error.constructor === Error;
}

function secretStatus(ctx: AppContext): Record<string, boolean> {
	const status: Record<string, boolean> = {};
	for (const name of SECRET_NAMES) status[name] = ctx.secrets.has(name);
	return status;
}

function reprobeInBackground(ctx: AppContext): void {
	void ctx.reprobe().catch((error) => {
		if (!isMassedError(error)) throw error;
		ctx.logger.error("prerequisite reprobe failed", { error: error.message });
	});
}

// The settings validator reports invalid input only by throwing a plain Error, so this boundary turns that failure into a message; validating before persisting keeps a storage write failure out of the validation path so it still propagates.
function validateSettingsPatch(patch: unknown, defaults: RuntimeSettings): string | null {
	try {
		validateRuntimeSettings(patch, defaults);
		return null;
	} catch (error) {
		if (isPlainError(error)) return error.message;
		throw error;
	}
}

export function registerSettings(router: Router<AppContext>): void {
	router.add(
		"GET",
		"/api/settings",
		(_req, _params, ctx) => {
			const { host, port, trustProxy } = ctx.settings.web;
			return json({
				deployment: { host, port, trustProxy },
				runtime: ctx.settingsStore.runtime(),
			});
		},
		{ admin: true },
	);

	router.add(
		"PUT",
		"/api/settings",
		async (req, _params, ctx) => {
			const payload = await body<Record<string, unknown>>(req);
			if (payload === null || typeof payload !== "object") {
				return badRequest("settings body must be an object");
			}
			const invalid = validateSettingsPatch(payload, ctx.settingsStore.runtime());
			if (invalid !== null) return badRequest(invalid);
			const runtime = ctx.settingsStore.update(payload);
			reprobeInBackground(ctx);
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
			const payload = await body<Record<string, unknown>>(req);
			const value = typeof payload?.value === "string" ? payload.value : "";
			if (value.length === 0) return badRequest("value is required");
			ctx.secrets.write(name, value);
			reprobeInBackground(ctx);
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
			reprobeInBackground(ctx);
			return json({ ok: true });
		},
		{ admin: true },
	);
}
