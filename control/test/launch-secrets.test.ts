import { describe, expect, test } from "bun:test";
import { createLaunchSecrets } from "../src/launch-secrets.ts";

describe("launch secrets", () => {
	test("issues a token that resolves to the configured secrets", () => {
		const secrets = createLaunchSecrets({
			hfToken: "hf-secret",
			clock: () => 0,
			randomToken: () => "token-1",
		});
		const token = secrets.issue("session-1");
		const resolved = secrets.resolve(token);
		expect(resolved?.sessionId).toBe("session-1");
		expect(resolved?.secrets.HF_TOKEN).toBe("hf-secret");
	});

	test("omits HF_TOKEN when none is configured", () => {
		const secrets = createLaunchSecrets({
			hfToken: null,
			clock: () => 0,
			randomToken: () => "token-2",
		});
		const resolved = secrets.resolve(secrets.issue("session-1"));
		expect(resolved?.secrets).toEqual({});
	});

	test("rejects unknown and expired tokens", () => {
		let now = 1_000;
		const secrets = createLaunchSecrets({
			ttlMs: 100,
			clock: () => now,
			randomToken: () => "token-3",
		});
		const token = secrets.issue("session-1");
		expect(secrets.resolve("nope")).toBeNull();
		now += 101;
		expect(secrets.resolve(token)).toBeNull();
	});
});
