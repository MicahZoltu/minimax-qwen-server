import { describe, expect, test } from "bun:test";
import { createTelaApiKeys } from "../src/tela-api-key.ts";

function store(): { persisted: Map<string, string>; load: (id: string) => string | null; save: (id: string, key: string) => void } {
	const persisted = new Map<string, string>();
	return {
		persisted,
		load: (sessionId) => persisted.get(sessionId) ?? null,
		save: (sessionId, key) => {
			persisted.set(sessionId, key);
		},
	};
}

describe("tela api key", () => {
	test("generates and stores a key for a session that has none", () => {
		const backing = store();
		const keys = createTelaApiKeys({ ...backing, randomKey: () => "key-1" });

		expect(keys.telaApiKey("session-1")).toBeNull();
		expect(keys.ensureTelaApiKey("session-1")).toBe("key-1");
		expect(keys.telaApiKey("session-1")).toBe("key-1");
		expect(backing.persisted.get("session-1")).toBe("key-1");
	});

	// The engine is started with the key the control plane pushes to the instance, so returning the stored key rather than minting another is what keeps the two the same across every call and every control-plane restart.
	test("returns the stored key instead of generating another", () => {
		let generated = 0;
		const backing = store();
		const keys = createTelaApiKeys({
			...backing,
			randomKey: () => `key-${(generated += 1)}`,
		});

		expect(keys.ensureTelaApiKey("session-1")).toBe("key-1");
		expect(keys.ensureTelaApiKey("session-1")).toBe("key-1");
		expect(keys.ensureTelaApiKey("session-2")).toBe("key-2");
		expect(generated).toBe(2);
	});

	test("reads a key a previous control-plane process stored", () => {
		const backing = store();
		backing.persisted.set("session-1", "stored-key");
		const keys = createTelaApiKeys({ ...backing, randomKey: () => "fresh-key" });

		expect(keys.telaApiKey("session-1")).toBe("stored-key");
		expect(keys.ensureTelaApiKey("session-1")).toBe("stored-key");
	});

	test("stores a key again when the stored value is empty", () => {
		const backing = store();
		backing.persisted.set("session-1", "");
		const keys = createTelaApiKeys({ ...backing, randomKey: () => "fresh-key" });

		expect(keys.telaApiKey("session-1")).toBeNull();
		expect(keys.ensureTelaApiKey("session-1")).toBe("fresh-key");
	});
});
