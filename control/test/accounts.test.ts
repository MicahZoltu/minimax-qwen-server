import { beforeEach, describe, expect, test } from "bun:test";
import { createAccountsStore, validateAccountsDocument, type AccountsStore } from "../src/accounts.ts";
import { hashToken } from "../src/auth.ts";
import type { MemoryConfigFiles } from "./fakes.ts";
import { fixedNow, makeAccountsStore, makeConfigFiles } from "./fakes.ts";

const PATH = "/control-test/secrets/users.json";

let files: MemoryConfigFiles;
let accounts: AccountsStore;
let aliceId: number;

function open(files: MemoryConfigFiles, now: () => number = fixedNow): AccountsStore {
	return createAccountsStore({ path: PATH, files, now });
}

beforeEach(() => {
	files = makeConfigFiles();
	accounts = makeAccountsStore(files);
	aliceId = accounts.createUser({ username: "alice", passwordHash: "hash", isAdmin: true }).id;
});

describe("accounts", () => {
	test("creates, reads, lists and looks up accounts", () => {
		const bob = accounts.createUser({ username: "bob", passwordHash: "h2" });
		expect(bob.isAdmin).toBe(false);
		expect(bob.disabled).toBe(false);
		expect(accounts.getUser(bob.id)?.username).toBe("bob");
		expect(accounts.getUserByUsername("alice")?.isAdmin).toBe(true);
		expect(accounts.getUserByUsername("nobody")).toBeNull();
		expect(accounts.listUsers().map((user) => user.username)).toEqual(["alice", "bob"]);
	});

	test("rejects a duplicate username", () => {
		expect(() => accounts.createUser({ username: "alice", passwordHash: "x" })).toThrow();
	});

	test("keeps an account id stable and never hands it to a later account", () => {
		const bob = accounts.createUser({ username: "bob", passwordHash: "h" });
		expect(bob.id).toBeGreaterThan(aliceId);

		expect(accounts.disableUser(bob.id)).toBe(true);
		const carol = accounts.createUser({ username: "carol", passwordHash: "h" });

		expect(carol.id).toBe(bob.id + 1);
		expect(accounts.getUser(bob.id)?.username).toBe("bob");
		// A reopened store reads the same ids, so a configuration write never renumbers an account.
		const reopened = open(files);
		expect(reopened.getUser(aliceId)?.username).toBe("alice");
		expect(reopened.getUser(carol.id)?.username).toBe("carol");
	});

	test("updates password, admin and disabled flags", () => {
		const updated = accounts.updateUser(aliceId, {
			passwordHash: "new",
			isAdmin: false,
			disabled: true,
		});
		expect(updated?.passwordHash).toBe("new");
		expect(updated?.isAdmin).toBe(false);
		expect(updated?.disabled).toBe(true);
		expect(accounts.updateUser(999, { isAdmin: true })).toBeNull();
	});

	test("writes every change through to its file", () => {
		const bob = accounts.createUser({ username: "bob", passwordHash: "h2" });
		const wrote = files.files.get(PATH);
		expect(wrote).toContain("bob");

		accounts.updateUser(bob.id, { isAdmin: true });
		const second = files.files.get(PATH);
		expect(second).not.toBe(wrote);
		expect(open(files).getUser(bob.id)?.isAdmin).toBe(true);
	});

	test("disables an account, keeping its id and revoking its Tela secret", () => {
		expect(accounts.disableUser(aliceId)).toBe(true);
		const user = accounts.getUser(aliceId);
		expect(user).not.toBeNull();
		expect(user?.disabled).toBe(true);
		expect(user?.telaSecretHash).toBeNull();
		expect(accounts.disableUser(999)).toBe(false);
		expect(accounts.username(aliceId)).toBe("alice");
		expect(accounts.username(999)).toBe("user-999");
	});

	test("stores, resolves, rotates and clears a Tela secret hash without plaintext", () => {
		const secret = "plain-tela-secret";
		const secretHash = hashToken(secret);
		const updated = accounts.setTelaSecret(aliceId, secretHash);
		expect(updated?.telaSecretHash).toBe(secretHash);
		expect(updated?.telaSecretCreatedAt).not.toBeNull();
		expect(accounts.findUserByTelaSecretHash(secretHash)?.id).toBe(aliceId);
		expect(accounts.findUserByTelaSecretHash(hashToken("other"))).toBeNull();

		const stored = files.files.get(PATH) ?? "";
		expect(stored).toContain(secretHash);
		expect(stored).not.toContain(secret);

		const nextHash = hashToken("second-secret");
		expect(accounts.setTelaSecret(aliceId, nextHash)?.telaSecretHash).toBe(nextHash);
		expect(accounts.findUserByTelaSecretHash(secretHash)).toBeNull();
		expect(accounts.findUserByTelaSecretHash(nextHash)?.id).toBe(aliceId);

		expect(accounts.clearTelaSecret(aliceId)).toBe(true);
		expect(accounts.findUserByTelaSecretHash(nextHash)).toBeNull();
		expect(accounts.getUser(aliceId)?.telaSecretHash).toBeNull();
		expect(accounts.getUser(aliceId)?.telaSecretCreatedAt).toBeNull();
		expect(accounts.clearTelaSecret(999)).toBe(false);
	});

	test("clears the Tela secret a disable or a deletion revokes, so a later re-enable restores no link", () => {
		const secretHash = hashToken("secret-a");
		expect(accounts.setTelaSecret(aliceId, secretHash)?.telaSecretHash).toBe(secretHash);
		accounts.updateUser(aliceId, { disabled: true });
		expect(accounts.getUser(aliceId)?.telaSecretHash).toBeNull();
		expect(accounts.getUser(aliceId)?.telaSecretCreatedAt).toBeNull();
		accounts.updateUser(aliceId, { disabled: false });
		expect(accounts.findUserByTelaSecretHash(secretHash)).toBeNull();

		const nextHash = hashToken("secret-b");
		expect(accounts.setTelaSecret(aliceId, nextHash)?.telaSecretHash).toBe(nextHash);
		expect(accounts.disableUser(aliceId)).toBe(true);
		expect(accounts.getUser(aliceId)?.telaSecretHash).toBeNull();
		accounts.updateUser(aliceId, { disabled: false });
		expect(accounts.findUserByTelaSecretHash(nextHash)).toBeNull();
	});

	test("rejects a Tela secret for a disabled account", () => {
		const secretHash = hashToken("secret-a");
		accounts.setTelaSecret(aliceId, secretHash);
		accounts.updateUser(aliceId, { disabled: true });
		expect(accounts.findUserByTelaSecretHash(secretHash)).toBeNull();
		expect(accounts.setTelaSecret(aliceId, hashToken("secret-b"))).toBeNull();
	});
});

describe("accounts document", () => {
	test("seeds an empty document for a fresh deployment", () => {
		const fresh = makeConfigFiles();
		const store = open(fresh);

		expect(store.listUsers()).toEqual([]);
		expect(JSON.parse(fresh.files.get(PATH) ?? "")).toEqual({ nextId: 1, users: [] });
		expect(store.createUser({ username: "first", passwordHash: "h" }).id).toBe(1);
	});

	test("stops with the fault named when a stored account is malformed", () => {
		const broken = makeConfigFiles();
		const malformed = JSON.stringify({ nextId: 2, users: [{ id: 1, username: "alice", passwordHash: 7 }] });
		broken.files.set(PATH, malformed);

		expect(() => open(broken)).toThrow(/users\[0\]\.passwordHash/);
		// The boot refusal leaves the file exactly as it was rather than rewriting the account it could not read.
		expect(broken.files.get(PATH)).toBe(malformed);
	});

	test("refuses a document whose next id would hand an id out twice", () => {
		expect(() =>
			validateAccountsDocument({
				nextId: 2,
				users: [
					{
						id: 2,
						username: "alice",
						passwordHash: "h",
						telaSecretHash: null,
						telaSecretCreatedAt: null,
						isAdmin: false,
						disabled: false,
						mustChangePassword: false,
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
					},
				],
			}),
		).toThrow(/nextId/);
	});

	test("refuses duplicate ids and duplicate usernames", () => {
		const alice = {
			id: 1,
			username: "alice",
			passwordHash: "h",
			telaSecretHash: null,
			telaSecretCreatedAt: null,
			isAdmin: false,
			disabled: false,
			mustChangePassword: false,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};

		expect(() => validateAccountsDocument({ nextId: 4, users: [alice, { ...alice, username: "bob" }] })).toThrow(
			/users\[1\]\.id/,
		);
		expect(() => validateAccountsDocument({ nextId: 4, users: [alice, { ...alice, id: 2 }] })).toThrow(
			/users\[1\]\.username/,
		);
	});
});
