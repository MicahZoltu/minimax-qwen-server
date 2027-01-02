import { beforeEach, describe, expect, test } from "bun:test";
import type { AccountsStore } from "../src/accounts.ts";
import { Auth, hashToken, type AuthConfig } from "../src/auth.ts";
import { createLoginAttempts, type LoginAttempts } from "../src/login-attempts.ts";
import { Semaphore } from "../src/semaphore.ts";
import { createSessionStore, type SessionStore } from "../src/sessions.ts";
import { immediateSleep, makeAccountsStore } from "./fakes.ts";

let accounts: AccountsStore;
let sessions: SessionStore;
let loginAttempts: LoginAttempts;

function makeAuth(overrides: Partial<AuthConfig> = {}, now: () => number = () => Date.now()): Auth {
	const config: AuthConfig = {
		sessionHours: 1,
		maxLoginAttempts: 5,
		lockoutMinutes: 15,
	};
	return new Auth({ accounts, sessions, loginAttempts, now, config: { ...config, ...overrides } });
}

beforeEach(() => {
	accounts = makeAccountsStore();
	sessions = createSessionStore({ now: () => Date.now() });
	loginAttempts = createLoginAttempts({ now: () => Date.now() });
});

describe("createUser", () => {
	test("hashes the password and returns a safe user", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("alice", "secret", true);
		expect(user.username).toBe("alice");
		expect(user.isAdmin).toBe(true);
		expect(user.disabled).toBe(false);
		expect("passwordHash" in user).toBe(false);

		const stored = accounts.getUserByUsername("alice");
		expect(stored).not.toBeNull();
		expect(stored?.passwordHash).not.toBe("secret");
		expect(stored?.passwordHash.startsWith("scrypt$")).toBe(true);
	});

	test("rejects duplicate and empty credentials", async () => {
		const auth = makeAuth();
		await auth.createUser("bob", "pw");
		await expect(auth.createUser("bob", "pw2")).rejects.toThrow();
		await expect(auth.createUser("  ", "pw")).rejects.toThrow();
		await expect(auth.createUser("carol", "")).rejects.toThrow();
	});

	test("trims the username", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("  dave  ", "pw");
		expect(user.username).toBe("dave");
		expect(accounts.getUserByUsername("dave")?.id).toBe(user.id);
	});
});

describe("verifyLogin", () => {
	test("issues a session that can be validated and revoked", async () => {
		const auth = makeAuth();
		const created = await auth.createUser("alice", "secret");
		const result = await auth.verifyLogin("alice", "secret", "1.2.3.4");
		expect("token" in result).toBe(true);
		if (!("token" in result)) return;

		expect(result.user.id).toBe(created.id);
		expect((await auth.validate(result.token))?.id).toBe(created.id);
		expect(auth.expiry(result.token)).toBe(result.expiresAt);
		expect(await auth.validate(undefined)).toBeNull();
		expect(await auth.validate("not-a-token")).toBeNull();

		auth.logout(result.token);
		expect(await auth.validate(result.token)).toBeNull();
		expect(auth.expiry(result.token)).toBeNull();
	});

	test("stores only the session token hash", async () => {
		const auth = makeAuth();
		await auth.createUser("alice", "secret");
		const result = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		if (!("token" in result)) throw new Error("expected a token");
		expect(sessions.get(result.token)).toBeNull();
		expect(sessions.get(hashToken(result.token))).not.toBeNull();
	});

	test("keeps sessions independent across users", async () => {
		const auth = makeAuth();
		const alice = await auth.createUser("alice", "a");
		const bob = await auth.createUser("bob", "b");
		const aliceLogin = await auth.verifyLogin("alice", "a", "k1");
		const bobLogin = await auth.verifyLogin("bob", "b", "k2");
		if (!("token" in aliceLogin) || !("token" in bobLogin)) throw new Error("expected tokens");

		expect((await auth.validate(aliceLogin.token))?.id).toBe(alice.id);
		expect((await auth.validate(bobLogin.token))?.id).toBe(bob.id);
		auth.logout(aliceLogin.token);
		expect(await auth.validate(aliceLogin.token)).toBeNull();
		expect((await auth.validate(bobLogin.token))?.id).toBe(bob.id);
	});

	test("rejects a wrong password", async () => {
		const auth = makeAuth();
		await auth.createUser("alice", "secret");
		expect(await auth.verifyLogin("alice", "wrong", "1.1.1.1")).toEqual({ error: "invalid" });
		expect(await auth.verifyLogin("nobody", "secret", "1.1.1.1")).toEqual({ error: "invalid" });
	});

	test("treats a stored hash with malformed scrypt parameters as an invalid login", async () => {
		accounts.createUser({
			username: "broken",
			passwordHash: "scrypt$3$8$1$00112233445566778899aabbccddeeff$deadbeef",
		});
		const auth = makeAuth();
		expect(await auth.verifyLogin("broken", "whatever", "1.1.1.1")).toEqual({ error: "invalid" });
	});

	test("refuses disabled users", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("alice", "secret");
		accounts.updateUser(user.id, { disabled: true });
		expect(await auth.verifyLogin("alice", "secret", "1.1.1.1")).toEqual({ error: "invalid" });
	});

	test("clears failures after a successful login", async () => {
		const auth = makeAuth();
		await auth.createUser("alice", "secret");
		await auth.verifyLogin("alice", "wrong", "1.1.1.1");
		expect(loginAttempts.get("1.1.1.1").count).toBe(1);
		const result = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		expect("token" in result).toBe(true);
		expect(loginAttempts.get("1.1.1.1").count).toBe(0);
	});

	test("locks out the client key after the maximum attempts", async () => {
		const auth = makeAuth({ maxLoginAttempts: 3 });
		await auth.createUser("alice", "secret");
		expect(await auth.verifyLogin("alice", "wrong-1", "9.9.9.9")).toEqual({ error: "invalid" });
		expect(await auth.verifyLogin("alice", "wrong-2", "9.9.9.9")).toEqual({ error: "invalid" });
		expect(await auth.verifyLogin("alice", "wrong-3", "9.9.9.9")).toEqual({ error: "invalid" });
		expect(await auth.verifyLogin("alice", "secret", "9.9.9.9")).toEqual({ error: "locked" });
		expect("token" in (await auth.verifyLogin("alice", "secret", "8.8.8.8"))).toBe(true);
	});

	test("expires sessions by the configured lifetime", async () => {
		let now = 1_000_000;
		const auth = makeAuth({ sessionHours: 1 }, () => now);
		await auth.createUser("alice", "secret");
		const result = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		if (!("token" in result)) throw new Error("expected a token");
		expect(await auth.validate(result.token)).not.toBeNull();
		now += 2 * 3_600_000;
		expect(await auth.validate(result.token)).toBeNull();
		expect(auth.expiry(result.token)).toBeNull();
	});

	test("ends every session an account holds when an administrator resets it", async () => {
		const auth = makeAuth();
		const alice = await auth.createUser("alice", "secret");
		const bob = await auth.createUser("bob", "secret");
		const aliceLogin = await auth.verifyLogin("alice", "secret", "k1");
		const bobLogin = await auth.verifyLogin("bob", "secret", "k2");
		if (!("token" in aliceLogin) || !("token" in bobLogin)) throw new Error("expected tokens");

		auth.deleteUserSessions(alice.id);

		expect(await auth.validate(aliceLogin.token)).toBeNull();
		expect((await auth.validate(bobLogin.token))?.id).toBe(bob.id);
	});
});

describe("admin bootstrap", () => {
	test("creates the hardcoded admin only once and forces a password change", async () => {
		const auth = makeAuth();
		const created = await auth.bootstrapAdmin("pw");
		expect(created).toMatchObject({ user: { username: "admin", isAdmin: true } });
		expect(accounts.getUserByUsername("admin")?.mustChangePassword).toBe(true);
		expect(await auth.bootstrapAdmin("other")).toBeNull();
		expect(accounts.listUsers().map((user) => user.username)).toEqual(["admin"]);
	});

	test("generates a random password when none is supplied", async () => {
		const auth = makeAuth();
		const created = await auth.bootstrapAdmin();
		expect(created).not.toBeNull();
		expect(created?.password.length ?? 0).toBeGreaterThanOrEqual(16);
	});

	test("changes the password and clears the must-change flag", async () => {
		const auth = makeAuth();
		await auth.bootstrapAdmin("initial-pw");
		const admin = accounts.getUserByUsername("admin");
		if (admin === null) throw new Error("admin missing");

		expect(await auth.changePassword(admin.id, "wrong", "new-password", "own-token")).toEqual({
			error: "invalid",
		});
		expect(await auth.changePassword(admin.id, "initial-pw", "short", "own-token")).toEqual({
			error: "weak",
		});
		expect(await auth.changePassword(admin.id, "initial-pw", "new-password", "own-token")).toEqual({
			ok: true,
		});
		expect(accounts.getUser(admin.id)?.mustChangePassword).toBe(false);
		expect("token" in (await auth.verifyLogin("admin", "new-password", "1.1.1.1"))).toBe(true);
	});

	// A leaked password leaves a live session behind, so the change that closes the leak ends every session but the one that made it, and the Tela link with them because it authenticates without a session at all.
	test("ends every other session of the account and clears its Tela link", async () => {
		const auth = makeAuth();
		await auth.bootstrapAdmin("initial-pw");
		const admin = accounts.getUserByUsername("admin");
		if (admin === null) throw new Error("admin missing");
		const own = await auth.verifyLogin("admin", "initial-pw", "1.1.1.1");
		const attacker = await auth.verifyLogin("admin", "initial-pw", "2.2.2.2");
		if (!("token" in own) || !("token" in attacker)) throw new Error("expected two sessions");
		accounts.setTelaSecret(admin.id, hashToken("tela-secret"));

		const result = await auth.changePassword(admin.id, "initial-pw", "new-password", own.token);

		expect(result).toEqual({ ok: true });
		expect(auth.liveSession(own.token)?.username).toBe("admin");
		expect(auth.liveSession(attacker.token)).toBeNull();
		expect(accounts.getUser(admin.id)?.telaSecretHash).toBeNull();
	});
});

describe("Semaphore", () => {
	test("caps concurrent scrypt work", async () => {
		const semaphore = new Semaphore(2);
		let active = 0;
		let peak = 0;
		const task = async (): Promise<void> => {
			await semaphore.acquire();
			active += 1;
			peak = Math.max(peak, active);
			await immediateSleep(0);
			active -= 1;
			semaphore.release();
		};
		await Promise.all([task(), task(), task(), task(), task()]);
		expect(peak).toBe(2);
		expect(semaphore.activeCount).toBe(0);
	});
});
