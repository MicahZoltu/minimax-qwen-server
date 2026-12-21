import { describe, expect, test } from "bun:test";
import { createLaunchSecrets } from "../src/launch-secrets.ts";

describe("launch secrets", () => {
	test("issues a token that resolves to the configured secrets and a tela api key", () => {
		let sequence = 0;
		const secrets = createLaunchSecrets({
			hfToken: "hf-secret",
			clock: () => 0,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		const resolved = secrets.resolve(token);
		expect(token).toBe("secret-1");
		expect(resolved?.sessionId).toBe("session-1");
		expect(resolved?.secrets).toEqual({ HF_TOKEN: "hf-secret", TELA_API_KEY: "secret-2" });
		expect(secrets.telaApiKey("session-1")).toBe("secret-2");
	});

	test("mints a distinct tela api key for each issue", () => {
		let sequence = 0;
		const secrets = createLaunchSecrets({
			clock: () => 0,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		secrets.issue("session-1");
		secrets.issue("session-2");
		const first = secrets.telaApiKey("session-1");
		const second = secrets.telaApiKey("session-2");
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(first).not.toBe(second);
		expect(secrets.telaApiKey("unknown")).toBeNull();
	});

	test("keeps the tela api key out of the launch token and resolves it without HF_TOKEN", () => {
		let sequence = 0;
		const secrets = createLaunchSecrets({
			hfToken: null,
			clock: () => 0,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		const resolved = secrets.resolve(token);
		const key = secrets.telaApiKey("session-1");
		if (key === null) throw new Error("expected a tela api key");
		expect(token).not.toBe(key);
		expect(resolved?.secrets.HF_TOKEN).toBeUndefined();
		expect(resolved?.secrets.TELA_API_KEY).toBe(key);
	});

	test("rejects unknown and expired tokens while retaining the session key", () => {
		let now = 1_000;
		let sequence = 0;
		const secrets = createLaunchSecrets({
			ttlMs: 100,
			clock: () => now,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		expect(secrets.resolve("nope")).toBeNull();
		now += 101;
		expect(secrets.resolve(token)).toBeNull();
		expect(secrets.telaApiKey("session-1")).toBe("secret-2");
	});
});
