import { describe, expect, test } from "bun:test";
import { controlConstants } from "../src/constants.ts";
import {
	createLaunchSecrets,
	LAUNCH_TOKEN_MAX_AGE_MS,
	launchTokenTtlMs,
} from "../src/launch-secrets.ts";

describe("launch secrets", () => {
	test("issues a token that resolves to the configured secrets and a tela api key", () => {
		let sequence = 0;
		const secrets = createLaunchSecrets({
			hfToken: "hf-secret",
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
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
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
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
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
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

	test("rejects expired tokens and evicts stale session keys during prune", () => {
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
		secrets.issue("session-2");
		expect(secrets.telaApiKey("session-1")).toBeNull();
	});

	test("reloads a persisted key so a restarted control plane keeps a warm instance", () => {
		let sequence = 0;
		const persisted = new Map<string, string>();
		const first = createLaunchSecrets({
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
			clock: () => 0,
			randomToken: () => `secret-${(sequence += 1)}`,
			saveTelaApiKey: (sessionId, key) => {
				persisted.set(sessionId, key);
			},
		});
		first.issue("session-1");
		expect(persisted.get("session-1")).toBe("secret-2");

		const restarted = createLaunchSecrets({
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
			clock: () => 1_000,
			randomToken: () => `restart-${(sequence += 1)}`,
			loadTelaApiKey: (sessionId) => persisted.get(sessionId) ?? null,
		});
		expect(restarted.telaApiKey("session-1")).toBe("secret-2");
	});

	test("revokes one launch token while another launch of the same session keeps its token and the tela api key", () => {
		let sequence = 0;
		const secrets = createLaunchSecrets({
			hfToken: "hf-secret",
			ttlMs: launchTokenTtlMs(controlConstants.provision.bootTimeoutSec),
			clock: () => 0,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const revoked = secrets.issue("session-1");
		const concurrent = secrets.issue("session-1");
		const apiKey = secrets.telaApiKey("session-1");
		if (apiKey === null) throw new Error("expected a tela api key");

		secrets.revoke(revoked);

		expect(secrets.resolve(revoked)).toBeNull();
		expect(secrets.resolve(concurrent)?.sessionId).toBe("session-1");
		expect(secrets.resolve(concurrent)?.secrets.TELA_API_KEY).toBe(apiKey);
		expect(secrets.telaApiKey("session-1")).toBe(apiKey);
	});

	test("keeps a renewed-then-revoked token gone", () => {
		let now = 0;
		let sequence = 0;
		const ttlMs = launchTokenTtlMs(controlConstants.provision.bootTimeoutSec);
		const secrets = createLaunchSecrets({
			ttlMs,
			clock: () => now,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		now = ttlMs;
		expect(secrets.renew(token)).toBe(true);

		secrets.revoke(token);

		expect(secrets.resolve(token)).toBeNull();
		expect(secrets.renew(token)).toBe(false);
	});

	test("covers two shipped boot windows", () => {
		const bootWindowMs = controlConstants.provision.bootTimeoutSec * 1000;
		expect(launchTokenTtlMs(controlConstants.provision.bootTimeoutSec)).toBeGreaterThanOrEqual(bootWindowMs * 2);
	});

	test("keeps a launch token resolvable until twice the boot allowance and no further", () => {
		let now = 0;
		let sequence = 0;
		const ttlMs = launchTokenTtlMs(controlConstants.provision.bootTimeoutSec);
		const secrets = createLaunchSecrets({
			ttlMs,
			clock: () => now,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		now = ttlMs - 1;
		expect(secrets.resolve(token)).not.toBeNull();
		now = ttlMs;
		expect(secrets.resolve(token)).toBeNull();
	});

	test("renews a held pass for another window so a restart of an idled instance still resolves", () => {
		let now = 0;
		let sequence = 0;
		const ttlMs = launchTokenTtlMs(controlConstants.provision.bootTimeoutSec);
		const secrets = createLaunchSecrets({
			hfToken: "hf-secret",
			ttlMs,
			clock: () => now,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		now = ttlMs * 5;
		expect(secrets.resolve(token)).toBeNull();

		expect(secrets.renew(token)).toBe(true);

		const renewed = secrets.resolve(token);
		expect(renewed?.sessionId).toBe("session-1");
		expect(renewed?.secrets).toEqual({ HF_TOKEN: "hf-secret", TELA_API_KEY: "secret-2" });
		expect(secrets.renew("unknown-token")).toBe(false);
	});

	test("stops renewing a pass at the maximum age from its issue", () => {
		let now = 0;
		let sequence = 0;
		const ttlMs = launchTokenTtlMs(controlConstants.provision.bootTimeoutSec);
		const secrets = createLaunchSecrets({
			ttlMs,
			clock: () => now,
			randomToken: () => `secret-${(sequence += 1)}`,
		});
		const token = secrets.issue("session-1");
		now = LAUNCH_TOKEN_MAX_AGE_MS - 1;

		expect(secrets.renew(token)).toBe(true);
		expect(secrets.resolve(token)).not.toBeNull();

		now = LAUNCH_TOKEN_MAX_AGE_MS;
		expect(secrets.resolve(token)).toBeNull();
		expect(secrets.renew(token)).toBe(false);
	});
});
