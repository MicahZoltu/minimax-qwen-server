import { MIN_PASSWORD_LENGTH, toAuthUser } from "../auth.ts";
import {
	body,
	clearSessionCookie,
	COOKIE_NAME,
	cookieValue,
	json,
	sessionCookie,
	type Router,
} from "../router.ts";
import type { AppContext } from "../context.ts";
import { badRequest, errorResponse, requireUser, touch } from "./shared.ts";

function secureCookie(ctx: AppContext): boolean {
	return ctx.settings.web.publicOrigin.startsWith("https");
}

export function registerAuth(router: Router<AppContext>): void {
	router.add(
		"POST",
		"/api/auth/login",
		async (req, _params, ctx, info) => {
			const payload = await body(req);
			const username = typeof payload?.username === "string" ? payload.username : "";
			const password = typeof payload?.password === "string" ? payload.password : "";
			if (username.length === 0 || password.length === 0) {
				return badRequest("username and password are required");
			}
			const result = await ctx.auth.verifyLogin(username, password, info.clientIp);
			if ("error" in result) {
				if (result.error === "locked") return errorResponse("too many failed attempts", 429);
				return errorResponse("invalid credentials", 401);
			}
			ctx.watchdog.touch();
			return json(
				{ user: result.user },
				200,
				{ "set-cookie": sessionCookie(result.token, result.expiresAt, secureCookie(ctx)) },
			);
		},
		{ public: true },
	);

	router.add(
		"POST",
		"/api/auth/logout",
		(req, _params, ctx) => {
			const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
			if (token !== undefined) ctx.auth.logout(token);
			return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(secureCookie(ctx)) });
		},
		{ passwordChangeAllowed: true },
	);

	router.add(
		"GET",
		"/api/auth/session",
		(_req, _params, _ctx, info) => json({ user: info.user }),
		{ passwordChangeAllowed: true },
	);

	router.add(
		"POST",
		"/api/auth/change-password",
		async (req, _params, ctx, info) => {
			const payload = await body(req);
			const currentPassword =
				typeof payload?.currentPassword === "string" ? payload.currentPassword : "";
			const newPassword = typeof payload?.newPassword === "string" ? payload.newPassword : "";
			if (currentPassword.length === 0 || newPassword.length === 0) {
				return badRequest("currentPassword and newPassword are required");
			}
			const user = requireUser(info);
			const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
			// The router authenticated this request through the session cookie, so a request that reached here without one is a defect rather than a signed-out caller.
			if (token === undefined) throw new Error("the change-password route was reached without the session cookie it was authenticated by");
			const result = await ctx.auth.changePassword(user.id, currentPassword, newPassword, token);
			if ("error" in result) {
				if (result.error === "weak") {
					return badRequest(`new password must be at least ${MIN_PASSWORD_LENGTH} characters`);
				}
				return errorResponse("current password is incorrect", 401);
			}
			touch(info, ctx.watchdog);
			const updated = ctx.accounts.getUser(user.id);
			return json({ user: updated === null ? null : toAuthUser(updated) });
		},
		{ passwordChangeAllowed: true },
	);
}
