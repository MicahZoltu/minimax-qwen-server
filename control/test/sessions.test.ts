import { describe, expect, test } from "bun:test";
import { createSessionStore } from "../src/sessions.ts";

describe("sessions", () => {
	test("creates, reads and deletes sessions", () => {
		const sessions = createSessionStore({ now: () => 1_000_000 });
		const session = sessions.create("hash-a", 1, "2030-01-01T00:00:00.000Z");

		expect(session.userId).toBe(1);
		expect(session.expiresAt).toBe("2030-01-01T00:00:00.000Z");
		expect(sessions.get("hash-a")?.userId).toBe(1);
		expect(sessions.get("hash-none")).toBeNull();

		sessions.delete("hash-a");
		expect(sessions.get("hash-a")).toBeNull();
	});

	test("drops expired sessions and leaves live ones alone", () => {
		const sessions = createSessionStore({ now: () => 1_000_000 });
		sessions.create("hash-a", 1, "2030-01-01T00:00:00.000Z");
		sessions.create("hash-old", 1, "2000-01-01T00:00:00.000Z");

		expect(sessions.deleteExpired(Date.parse("2026-01-01T00:00:00.000Z"))).toBe(1);

		expect(sessions.get("hash-old")).toBeNull();
		expect(sessions.get("hash-a")).not.toBeNull();
	});

	test("ends only the sessions of the account it is asked about", () => {
		const sessions = createSessionStore({ now: () => 1_000_000 });
		sessions.create("alice-1", 1, "2030-01-01T00:00:00.000Z");
		sessions.create("alice-2", 1, "2030-01-01T00:00:00.000Z");
		sessions.create("bob-1", 2, "2030-01-01T00:00:00.000Z");

		sessions.deleteUserSessions(1, null);

		expect(sessions.get("alice-1")).toBeNull();
		expect(sessions.get("alice-2")).toBeNull();
		expect(sessions.get("bob-1")?.userId).toBe(2);
	});

	test("keeps the one session whose hash the caller names, as a password change keeps its own", () => {
		const sessions = createSessionStore({ now: () => 1_000_000 });
		sessions.create("alice-1", 1, "2030-01-01T00:00:00.000Z");
		sessions.create("alice-2", 1, "2030-01-01T00:00:00.000Z");

		sessions.deleteUserSessions(1, "alice-2");

		expect(sessions.get("alice-1")).toBeNull();
		expect(sessions.get("alice-2")?.userId).toBe(1);
	});
});
