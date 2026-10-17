import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Auth, hashToken, Semaphore } from "../src/auth.ts";
import type { AuthConfig } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import type { SettingsProvider } from "../src/settings.ts";
import { immediateSleep, makeSettings } from "./fakes.ts";

let store: Store;

function makeAuth(overrides: Partial<AuthConfig> = {}): Auth {
	const config: AuthConfig = {
		sessionHours: 1,
		maxLoginAttempts: 5,
		lockoutMinutes: 15,
	};
	return new Auth(store, { ...config, ...overrides });
}

beforeEach(() => {
	store = Store.open(":memory:");
});

afterEach(() => {
	store.close();
});

describe("createUser", () => {
	test("hashes the password and returns a safe user", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("alice", "secret", true);
		expect(user.username).toBe("alice");
		expect(user.isAdmin).toBe(true);
		expect(user.disabled).toBe(false);
		expect("passwordHash" in user).toBe(false);

		const stored = store.getUserByUsername("alice");
		expect(stored).not.toBeNull();
		expect(stored?.passwordHash).not.toBe("secret");
		expect(stored?.passwordHash.startsWith("scrypt$")).toBe(true);
	});

	test("rejects duplicate and empty credentials", async () => {
		const auth = makeAuth();
		await auth.createUser("bob", "pw");
		await expect(auth.createUser("bob", "pw2")).rejects.toThrow("username already exists");
		await expect(auth.createUser("  ", "pw")).rejects.toThrow("username must not be empty");
		await expect(auth.createUser("carol", "")).rejects.toThrow("password must not be empty");
	});

	test("trims the username", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("  dave  ", "pw");
		expect(user.username).toBe("dave");
		expect(store.getUserByUsername("dave")?.id).toBe(user.id);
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
		expect(store.getSession(result.token)).toBeNull();
		expect(store.getSession(hashToken(result.token))).not.toBeNull();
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
		store.createUser({
			username: "broken",
			passwordHash: "scrypt$3$8$1$00112233445566778899aabbccddeeff$deadbeef",
		});
		const auth = makeAuth();
		expect(await auth.verifyLogin("broken", "whatever", "1.1.1.1")).toEqual({ error: "invalid" });
	});

	test("refuses disabled users", async () => {
		const auth = makeAuth();
		const user = await auth.createUser("alice", "secret");
		store.updateUser(user.id, { disabled: true });
		expect(await auth.verifyLogin("alice", "secret", "1.1.1.1")).toEqual({ error: "invalid" });
	});

	test("clears failures after a successful login", async () => {
		const auth = makeAuth();
		await auth.createUser("alice", "secret");
		await auth.verifyLogin("alice", "wrong", "1.1.1.1");
		expect(store.getLoginAttempts("1.1.1.1").count).toBe(1);
		const result = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		expect("token" in result).toBe(true);
		expect(store.getLoginAttempts("1.1.1.1").count).toBe(0);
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
		const auth = makeAuth({ sessionHours: 1, now: () => now });
		await auth.createUser("alice", "secret");
		const result = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		if (!("token" in result)) throw new Error("expected a token");
		expect(await auth.validate(result.token)).not.toBeNull();
		now += 2 * 3_600_000;
		expect(await auth.validate(result.token)).toBeNull();
		expect(auth.expiry(result.token)).toBeNull();
	});

	test("reads session lifetime and lockout live from the settings provider", async () => {
		let sessionHours = 1;
		let maxLoginAttempts = 5;
		const base = makeSettings();
		const settingsProvider: SettingsProvider = {
			get: () =>
				makeSettings({
					web: { ...base.web, sessionHours },
					security: { maxLoginAttempts, lockoutMinutes: 15 },
				}),
		};
		const auth = new Auth(store, { settingsProvider });
		await auth.createUser("alice", "secret");

		const first = await auth.verifyLogin("alice", "secret", "1.1.1.1");
		if (!("token" in first)) throw new Error("expected a token");
		const firstExpiry = Date.parse(first.expiresAt);

		sessionHours = 2;
		const second = await auth.verifyLogin("alice", "secret", "2.2.2.2");
		if (!("token" in second)) throw new Error("expected a token");
		expect(Date.parse(second.expiresAt)).toBeGreaterThan(firstExpiry);

		maxLoginAttempts = 1;
		expect(await auth.verifyLogin("alice", "wrong", "3.3.3.3")).toEqual({ error: "invalid" });
		expect(await auth.verifyLogin("alice", "secret", "3.3.3.3")).toEqual({ error: "locked" });
	});
});

describe("admin bootstrap", () => {
	test("creates the hardcoded admin only once and forces a password change", async () => {
		const auth = makeAuth();
		const created = await auth.bootstrapAdmin("pw");
		expect(created).toMatchObject({ user: { username: "admin", isAdmin: true } });
		expect(store.getUserByUsername("admin")?.mustChangePassword).toBe(true);
		expect(await auth.bootstrapAdmin("other")).toBeNull();
		expect(store.listUsers().map((user) => user.username)).toEqual(["admin"]);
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
		const admin = store.getUserByUsername("admin");
		if (admin === null) throw new Error("admin missing");

		expect(await auth.changePassword(admin.id, "wrong", "new-password")).toEqual({
			error: "invalid",
		});
		expect(await auth.changePassword(admin.id, "initial-pw", "short")).toEqual({
			error: "weak",
		});
		expect(await auth.changePassword(admin.id, "initial-pw", "new-password")).toEqual({
			ok: true,
		});
		expect(store.getUser(admin.id)?.mustChangePassword).toBe(false);
		expect("token" in (await auth.verifyLogin("admin", "new-password", "1.1.1.1"))).toBe(true);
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
		expect(semaphore.waitingCount).toBe(0);
	});
});
