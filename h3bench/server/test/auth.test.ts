import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../src/auth.ts";
import { Store } from "../src/db.ts";
import type { Settings } from "../src/types.ts";

function makeSettings(overrides: { maxLoginAttempts?: number; lockoutMinutes?: number; sessionHours?: number } = {}): Settings {
	return {
		web: { host: "0.0.0.0", port: 8443, sessionHours: overrides.sessionHours ?? 12 },
		gpus: { h3: "0,1", ngpus: 2 },
		sglang: {
			ports: { fl2va: 30010, ref2va: 30011 },
			image: "h3bench/sglang:h3",
			healthTimeoutSec: 1200,
			requestTimeoutSec: 3600,
			mediaMount: "/data/media",
		},
		benchmark: {
			runsPerCase: 3,
			seed: 1101,
			defaultShortEdge: 768,
			defaultDurationSec: 5.0,
			defaultAspect: "auto",
			vramSampleMs: 500,
		},
		security: { maxLoginAttempts: overrides.maxLoginAttempts ?? 5, lockoutMinutes: overrides.lockoutMinutes ?? 15 },
	};
}

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "h3bench-auth-"));
	store = Store.open(join(dir, "test.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("ensurePassword", () => {
	test("generates a five-word passphrase and a 0600 hash file once", () => {
		const first = Auth.ensurePassword(dir);
		expect(first.created).toBe(true);
		expect(first.password).toBeDefined();
		expect(first.password?.split("-")).toHaveLength(5);
		const hashPath = join(dir, "password.hash");
		expect(existsSync(hashPath)).toBe(true);
		expect(statSync(hashPath).mode & 0o777).toBe(0o600);

		const second = Auth.ensurePassword(dir);
		expect(second.created).toBe(false);
		expect(second.password).toBeUndefined();
	});
});

describe("login", () => {
		test("rejects a wrong password and locks out after the maximum", async () => {
		const { password } = Auth.ensurePassword(dir);
		const auth = new Auth(store, makeSettings({ maxLoginAttempts: 3 }), dir);

		expect(await auth.login("wrong-1", "1.2.3.4")).toEqual({ error: "invalid" });
		expect(await auth.login("wrong-2", "1.2.3.4")).toEqual({ error: "invalid" });
		expect(await auth.login("wrong-3", "1.2.3.4")).toEqual({ error: "invalid" });
		expect(await auth.login("wrong-4", "1.2.3.4")).toEqual({ error: "locked" });
		expect(await auth.login(password as string, "1.2.3.4")).toEqual({ error: "locked" });
	});

	test("accepts the correct password and manages a session", async () => {
		const { password } = Auth.ensurePassword(dir);
		const auth = new Auth(store, makeSettings(), dir);

		const result = await auth.login(password as string, "1.2.3.4");
		expect("token" in result).toBe(true);
		if (!("token" in result)) return;
		expect(await auth.validate(result.token)).toBe(true);
		expect(auth.expiry(result.token)).not.toBeNull();
		expect(await auth.validate(undefined)).toBe(false);
		expect(await auth.validate("not-a-token")).toBe(false);

		await auth.logout(result.token);
		expect(await auth.validate(result.token)).toBe(false);
	});

	test("clears failures on a successful login", async () => {
		const { password } = Auth.ensurePassword(dir);
		const auth = new Auth(store, makeSettings({ maxLoginAttempts: 5 }), dir);
		await auth.login("wrong", "1.2.3.4");
		expect(store.getLoginAttempts("1.2.3.4").count).toBe(1);
		expect("token" in (await auth.login(password as string, "1.2.3.4"))).toBe(true);
		expect(store.getLoginAttempts("1.2.3.4").count).toBe(0);
	});

	test("expired sessions do not validate", async () => {
		const { password } = Auth.ensurePassword(dir);
		const auth = new Auth(store, makeSettings({ sessionHours: -1 }), dir);
		const result = await auth.login(password as string, "1.2.3.4");
		if (!("token" in result)) throw new Error("expected a token");
		expect(await auth.validate(result.token)).toBe(false);
	});
});
