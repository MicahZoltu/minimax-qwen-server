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
import { badRequest, errorResponse, touch } from "./shared.ts";

function secureCookie(ctx: AppContext): boolean {
	return ctx.settings.web.publicOrigin.startsWith("https");
}

export function registerAuth(router: Router<AppContext>): void {
	router.add(
		"POST",
		"/api/auth/login",
		async (req, _params, ctx, info) => {
			const payload = await body<Record<string, unknown>>(req);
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
			ctx.watchdog.touch(result.user.id, "login");
			return json(
				{ user: result.user },
				200,
				{ "set-cookie": sessionCookie(result.token, result.expiresAt, secureCookie(ctx)) },
			);
		},
		{ public: true },
	);

	router.add("POST", "/api/auth/logout", (req, _params, ctx) => {
		const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
		if (token !== undefined) ctx.auth.logout(token);
		return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(secureCookie(ctx)) });
	});

	router.add("GET", "/api/auth/session", (_req, _params, _ctx, info) => json({ user: info.user }));
}
