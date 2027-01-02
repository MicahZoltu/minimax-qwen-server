import { describe, expect, test } from "bun:test";
import { createLoginAttempts, type LoginAttempts } from "../src/login-attempts.ts";

function makeAttempts(start = 1_000_000): { attempts: LoginAttempts; advance: (ms: number) => void } {
	let now = start;
	return {
		attempts: createLoginAttempts({ now: () => now }),
		advance: (ms) => {
			now += ms;
		},
	};
}

describe("login attempts", () => {
	test("records failures and locks out at the maximum", () => {
		const { attempts } = makeAttempts();
		expect(attempts.get("1.2.3.4")).toEqual({ clientKey: "1.2.3.4", count: 0, lockedUntil: null });
		attempts.recordFailure("1.2.3.4", 3, 15);
		attempts.recordFailure("1.2.3.4", 3, 15);
		expect(attempts.get("1.2.3.4").count).toBe(2);
		attempts.recordFailure("1.2.3.4", 3, 15);
		const locked = attempts.get("1.2.3.4");
		expect(locked.count).toBe(3);
		expect(locked.lockedUntil).not.toBeNull();

		attempts.clear("1.2.3.4");
		expect(attempts.get("1.2.3.4").count).toBe(0);
	});

	test("does not grow or extend the lockout while locked", () => {
		const { attempts, advance } = makeAttempts();
		attempts.recordFailure("locked-key", 2, 60);
		attempts.recordFailure("locked-key", 2, 60);
		const locked = attempts.get("locked-key");
		expect(locked.count).toBe(2);
		expect(locked.lockedUntil).not.toBeNull();

		advance(30_000);
		attempts.recordFailure("locked-key", 2, 60);
		attempts.recordFailure("locked-key", 2, 60);
		const after = attempts.get("locked-key");
		expect(after.count).toBe(2);
		expect(after.lockedUntil).toBe(locked.lockedUntil);
	});

	test("resets the counter when a lockout has expired", () => {
		const { attempts, advance } = makeAttempts();
		attempts.recordFailure("expired-key", 1, 1);
		expect(attempts.get("expired-key").lockedUntil).not.toBeNull();

		advance(2 * 60_000);
		expect(attempts.get("expired-key")).toEqual({ clientKey: "expired-key", count: 0, lockedUntil: null });

		attempts.recordFailure("expired-key", 3, 60);
		const after = attempts.get("expired-key");
		expect(after.count).toBe(1);
		expect(after.lockedUntil).toBeNull();
	});

	// A failure count that outlived the lockout window it was measured over says nothing about the next attempt, so the counter starts fresh rather than holding one entry per client key the process has ever seen.
	test("forgets a counter once the window it was measured over has passed", () => {
		const { attempts, advance } = makeAttempts();
		attempts.recordFailure("drifting-key", 5, 15);
		attempts.recordFailure("drifting-key", 5, 15);
		expect(attempts.get("drifting-key").count).toBe(2);

		advance(16 * 60_000);

		expect(attempts.get("drifting-key").count).toBe(0);
	});
});
