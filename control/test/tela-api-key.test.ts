import { describe, expect, test } from "bun:test";
import { createTelaApiKey, type TelaApiKey } from "../src/tela-api-key.ts";
import type { MemoryConfigFiles } from "./fakes.ts";
import { makeConfigFiles } from "./fakes.ts";

const PATH = "/control-test/secrets/tela_api_key";
const KEY_ONE = "a".repeat(64);
const KEY_TWO = "b".repeat(64);

function open(files: MemoryConfigFiles, randomKey: () => string = () => KEY_TWO): TelaApiKey {
	return createTelaApiKey({ path: PATH, files, randomKey });
}

describe("tela engine api key", () => {
	test("holds no key until a launch mints one, and writes it through", () => {
		const files = makeConfigFiles();
		const keys = open(files, () => KEY_ONE);

		expect(keys.telaApiKey()).toBeNull();
		expect(keys.ensureTelaApiKey()).toBe(KEY_ONE);
		expect(keys.telaApiKey()).toBe(KEY_ONE);
		expect(files.files.get(PATH)).toBe(`${KEY_ONE}\n`);
	});

	test("returns the held key instead of minting another", () => {
		let minted = 0;
		const files = makeConfigFiles();
		const keys = open(files, () => (minted += 1) === 1 ? KEY_ONE : KEY_TWO);

		expect(keys.ensureTelaApiKey()).toBe(KEY_ONE);
		expect(keys.ensureTelaApiKey()).toBe(KEY_ONE);
		expect(minted).toBe(1);
	});

	test("reads the key a previous control plane wrote rather than minting one", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, `${KEY_ONE}\n`);
		const keys = open(files, () => KEY_TWO);

		expect(keys.telaApiKey()).toBe(KEY_ONE);
		expect(keys.ensureTelaApiKey()).toBe(KEY_ONE);
	});

	test("keeps its held key when the file is deleted, so a live instance stays reachable", () => {
		const files = makeConfigFiles();
		const keys = open(files);
		keys.ensureTelaApiKey();

		files.files.delete(PATH);

		expect(keys.telaApiKey()).toBe(KEY_TWO);
		expect(keys.ensureTelaApiKey()).toBe(KEY_TWO);
		expect(files.files.has(PATH)).toBe(false);
	});

	// Deleting the file is how a deployment rotates the key, and the next boot mints the replacement an instance started after it is launched with.
	test("mints a replacement key on the next boot after the file is deleted", () => {
		const files = makeConfigFiles();
		open(files, () => KEY_ONE).ensureTelaApiKey();

		files.files.delete(PATH);
		const rotated = open(files, () => KEY_TWO);

		expect(rotated.telaApiKey()).toBeNull();
		expect(rotated.ensureTelaApiKey()).toBe(KEY_TWO);
		expect(files.files.get(PATH)).toBe(`${KEY_TWO}\n`);
	});

	test("refuses a stored key that is not 64 hexadecimal characters without overwriting it", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, "not-a-key\n");

		expect(() => open(files)).toThrow(/tela_api_key/);
		expect(files.files.get(PATH)).toBe("not-a-key\n");

		files.files.set(PATH, `${"z".repeat(64)}\n`);
		expect(() => open(files)).toThrow(/64 hexadecimal characters/);
	});
});
