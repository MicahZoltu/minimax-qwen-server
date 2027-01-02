import { randomBytes } from "node:crypto";
import { hashPassword, hashToken, weakPasswordMessage } from "../auth.ts";
import type { AppContext } from "../context.ts";
import type { UserPatch } from "../accounts.ts";
import { body, json, type Router } from "../router.ts";
import { tryParseUrl } from "../settings.ts";
import type { User } from "../types.ts";
import { badRequest, conflict, notFound, requireUser, userView } from "./shared.ts";

// The mint answers the creation time it just wrote, so the page that mints the link holds the time the plaintext secret belongs to instead of adopting whatever a later read reports.
type MintedTelaLink = { link: string; createdAt: string | null };

function mintTelaLink(ctx: AppContext, userId: number): MintedTelaLink | null {
	const secret = randomBytes(32).toString("base64url");
	const updated = ctx.accounts.setTelaSecret(userId, hashToken(secret));
	if (updated === null) return null;
	const origin = tryParseUrl(ctx.settings.web.publicOrigin);
	// The settings store validates the origin before it serves it, so an unparsable one here is a defect rather than a missing user.
	if (origin === null) throw new Error("settings.web.publicOrigin is not a valid URL");
	return { link: `${origin.protocol}//${secret}@${origin.host}/tela`, createdAt: updated.telaSecretCreatedAt };
}

// A disabled account holds no Tela link, so both the admin route and the self route answer a disabled account the same way.
function telaLinkResponse(ctx: AppContext, user: User | null): Response {
	if (user === null) return notFound("user not found");
	if (user.disabled) return conflict("user is disabled");
	const minted = mintTelaLink(ctx, user.id);
	if (minted === null) return notFound("user not found");
	return json({ link: minted.link, telaSecretCreatedAt: minted.createdAt }, 201, { "cache-control": "no-store" });
}

export function registerUsers(router: Router<AppContext>): void {
	router.add(
		"GET",
		"/api/users",
		(_req, _params, ctx) => {
			const users = ctx.accounts.listUsers().map(userView);
			return json({ users, items: users });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/users",
		async (req, _params, ctx) => {
			const payload = await body(req);
			const username = typeof payload?.username === "string" ? payload.username : "";
			const password = typeof payload?.password === "string" ? payload.password : "";
			const isAdmin = payload?.isAdmin === true;
			if (username.trim().length === 0 || password.length === 0) {
				return badRequest("username and password are required");
			}
			const weak = weakPasswordMessage(password);
			if (weak !== null) return badRequest(weak);
			if (ctx.accounts.getUserByUsername(username.trim()) !== null) {
				return conflict("username already exists");
			}
			const user = await ctx.auth.createUser(username, password, isAdmin);
			return json({ user }, 201);
		},
		{ admin: true },
	);

	router.add(
		"GET",
		"/api/users/me/tela-secret",
		(_req, _params, ctx, info) => {
			const user = requireUser(info);
			const current = ctx.accounts.getUser(user.id);
			if (current === null) return notFound("user not found");
			// A cached answer here would report a link state a rotation or revocation has already changed, so the read answers no-store like the mint does.
			return json({ telaSecretCreatedAt: current.telaSecretCreatedAt }, 200, { "cache-control": "no-store" });
		},
	);

	router.add(
		"POST",
		"/api/users/me/tela-secret",
		(_req, _params, ctx, info) => {
			const user = requireUser(info);
			return telaLinkResponse(ctx, ctx.accounts.getUser(user.id));
		},
	);

	router.add(
		"DELETE",
		"/api/users/me/tela-secret",
		(_req, _params, ctx, info) => {
			const user = requireUser(info);
			ctx.accounts.clearTelaSecret(user.id);
			return json({ ok: true });
		},
	);

	router.add(
		"PATCH",
		"/api/users/:id",
		async (req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			if (ctx.accounts.getUser(id) === null) return notFound("user not found");
			const payload = await body(req);
			const patch: UserPatch = {};
			if (payload?.isAdmin !== undefined) {
				if (typeof payload.isAdmin !== "boolean") return badRequest("isAdmin must be a boolean");
				patch.isAdmin = payload.isAdmin;
			}
			if (payload?.disabled !== undefined) {
				if (typeof payload.disabled !== "boolean") {
					return badRequest("disabled must be a boolean");
				}
				patch.disabled = payload.disabled;
			}
			const updated = ctx.accounts.updateUser(id, patch);
			if (updated === null) return notFound("user not found");
			// A disabled account holds nothing: the store clears its Tela link, and every session it opened ends here, so re-enabling the account later resumes nothing from before the disable.
			if (patch.disabled === true) ctx.auth.deleteUserSessions(id);
			return json({ user: userView(updated) });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/users/:id/password",
		async (req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			if (ctx.accounts.getUser(id) === null) return notFound("user not found");
			const payload = await body(req);
			const password = typeof payload?.password === "string" ? payload.password : "";
			if (password.length === 0) return badRequest("password is required");
			const weak = weakPasswordMessage(password);
			if (weak !== null) return badRequest(weak);
			ctx.accounts.updateUser(id, { passwordHash: await hashPassword(password) });
			// A reset is how an administrator evicts someone else's access to the account, so every session the account already has ends with the old password, and the Tela link's bearer secret ends with them because it authenticates without a session.
			ctx.auth.deleteUserSessions(id);
			ctx.accounts.clearTelaSecret(id);
			return json({ ok: true });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/users/:id/tela-secret",
		(_req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			return telaLinkResponse(ctx, ctx.accounts.getUser(id));
		},
		{ admin: true },
	);

	router.add(
		"DELETE",
		"/api/users/:id/tela-secret",
		(_req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			if (ctx.accounts.getUser(id) === null) return notFound("user not found");
			ctx.accounts.clearTelaSecret(id);
			return json({ ok: true });
		},
		{ admin: true },
	);

	router.add(
		"DELETE",
		"/api/users/:id",
		(_req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			if (!ctx.accounts.disableUser(id)) return notFound("user not found");
			ctx.auth.deleteUserSessions(id);
			return json({ ok: true });
		},
		{ admin: true },
	);
}
