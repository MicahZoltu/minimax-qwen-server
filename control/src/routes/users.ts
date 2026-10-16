import { hashPassword } from "../auth.ts";
import type { AppContext } from "../context.ts";
import type { UserPatch } from "../db.ts";
import { body, json, type Router } from "../router.ts";
import { badRequest, conflict, notFound, userView } from "./shared.ts";

export function registerUsers(router: Router<AppContext>): void {
	router.add(
		"GET",
		"/api/users",
		(_req, _params, ctx) => {
			const users = ctx.store.listUsers().map(userView);
			return json({ users, items: users });
		},
		{ admin: true },
	);

	router.add(
		"POST",
		"/api/users",
		async (req, _params, ctx) => {
			const payload = await body<Record<string, unknown>>(req);
			const username = typeof payload?.username === "string" ? payload.username : "";
			const password = typeof payload?.password === "string" ? payload.password : "";
			const isAdmin = payload?.isAdmin === true;
			if (username.trim().length === 0 || password.length === 0) {
				return badRequest("username and password are required");
			}
			if (ctx.store.getUserByUsername(username.trim()) !== null) {
				return conflict("username already exists");
			}
			try {
				const user = await ctx.auth.createUser(username, password, isAdmin);
				return json({ user }, 201);
			} catch (err) {
				return conflict(err instanceof Error ? err.message : "could not create user");
			}
		},
		{ admin: true },
	);

	router.add(
		"PATCH",
		"/api/users/:id",
		async (req, params, ctx) => {
			const id = Number(params.id);
			if (!Number.isInteger(id)) return badRequest("invalid user id");
			if (ctx.store.getUser(id) === null) return notFound("user not found");
			const payload = await body<Record<string, unknown>>(req);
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
			const updated = ctx.store.updateUser(id, patch);
			if (updated === null) return notFound("user not found");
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
			if (ctx.store.getUser(id) === null) return notFound("user not found");
			const payload = await body<Record<string, unknown>>(req);
			const password = typeof payload?.password === "string" ? payload.password : "";
			if (password.length === 0) return badRequest("password is required");
			ctx.store.updateUser(id, { passwordHash: await hashPassword(password) });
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
			if (!ctx.store.deleteUser(id)) return notFound("user not found");
			return json({ ok: true });
		},
		{ admin: true },
	);
}
