import type { AppContext } from "../context.ts";
import { body, json, type Router } from "../router.ts";
import { isSecretName, SECRET_NAMES, type SecretName } from "../secrets.ts";
import { badRequest } from "./shared.ts";

function secretStatus(ctx: AppContext): Record<string, boolean> {
	const status: Record<string, boolean> = {};
	for (const name of SECRET_NAMES) status[name] = ctx.secrets.has(name);
	return status;
}

function reprobeInBackground(ctx: AppContext): void {
	void ctx.reprobe().catch(() => {});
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
			try {
				const runtime = ctx.settingsStore.update(payload);
				reprobeInBackground(ctx);
				return json({ runtime });
			} catch (err) {
				return badRequest(err instanceof Error ? err.message : "invalid settings");
			}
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
			ctx.secrets.write(name as SecretName, value);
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
			ctx.secrets.remove(name as SecretName);
			reprobeInBackground(ctx);
			return json({ ok: true });
		},
		{ admin: true },
	);
}
