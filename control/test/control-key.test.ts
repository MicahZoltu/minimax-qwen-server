import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { CONTROL_KEY_MARKER_KV_KEY } from "../src/constants.ts";
import { Logger } from "../src/logger.ts";
import { MassedPermissionError } from "../src/massed/types.ts";
import {
	controlledPublicKeyLine,
	ensureControlKey,
	generateControlKeyPair,
	publicKeyLineOf,
	sshKeyNamesToAttach,
	unregisteredSshKeyNames,
} from "../src/provisioner/control-key.ts";
import { MemorySecretsStore, secretValueProblem } from "../src/secrets.ts";
import type { Settings } from "../src/types.ts";
import { FakeMassed, makeConstants, makeSettings } from "./fakes.ts";

const KEY_NAME = "tela-control";

// What an operator's own `ssh-keygen -t ed25519` produces: the OpenSSH container this build cannot derive a public line from, which is why a pasted key is never claimed.
const OPENSSH_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

class FakeKv {
	readonly values = new Map<string, string>();

	getKv(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setKv(key: string, value: string): void {
		this.values.set(key, value);
	}
}

function makeLogger(): { logger: Logger; lines: string[] } {
	const lines: string[] = [];
	return { logger: new Logger("debug", (line) => lines.push(line)), lines };
}

function makeDeps(massed: FakeMassed, secrets: MemorySecretsStore, kv: FakeKv): {
	keyName: string;
	massed: FakeMassed;
	secrets: MemorySecretsStore;
	kv: FakeKv;
	logger: Logger;
	lines: string[];
} {
	const { logger, lines } = makeLogger();
	return { keyName: KEY_NAME, massed, secrets, kv, logger, lines };
}

function settingsWith(overrides: { keyOwner: Settings["ssh"]["keyOwner"]; extraSshKeyName: string | null }): Settings {
	const base = makeSettings();
	return {
		...base,
		massed: { ...base.massed, extraSshKeyName: overrides.extraSshKeyName },
		ssh: { privateKeyPath: base.ssh.privateKeyPath, keyOwner: overrides.keyOwner },
	};
}

describe("control-plane SSH key material", () => {
	test("generates a private PEM the secrets store accepts and an OpenSSH public line", () => {
		const pair = generateControlKeyPair();
		expect(secretValueProblem("sshPrivateKey", pair.privateKeyPem)).toBeNull();
		expect(pair.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
		expect(pair.publicKeyLine).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+$/);
	});

	test("recovers the public line of a freshly generated key from its private PEM alone", () => {
		const pair = generateControlKeyPair();
		expect(publicKeyLineOf(pair.privateKeyPem)).toBe(pair.publicKeyLine);
	});

	test("reads a private key it cannot express as an ssh-ed25519 line as unreadable", () => {
		expect(publicKeyLineOf(OPENSSH_PRIVATE_KEY)).toBeNull();
		const otherAlgorithm = generateKeyPairSync("ec", {
			namedCurve: "prime256v1",
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		expect(publicKeyLineOf(otherAlgorithm.privateKey)).toBeNull();
	});
});

describe("control-plane key ownership", () => {
	test("claims a stored key whose derived public line matches the recorded one", () => {
		const pair = generateControlKeyPair();
		expect(controlledPublicKeyLine(pair.privateKeyPem, pair.publicKeyLine)).toBe(pair.publicKeyLine);
	});

	test("does not claim a stored key that differs from the recorded one", () => {
		const recorded = generateControlKeyPair();
		const replaced = generateControlKeyPair();
		expect(controlledPublicKeyLine(replaced.privateKeyPem, recorded.publicKeyLine)).toBeNull();
	});

	test("does not claim any key when nothing was recorded", () => {
		const pair = generateControlKeyPair();
		expect(controlledPublicKeyLine(pair.privateKeyPem, null)).toBeNull();
	});

	test("does not claim a stored key it cannot read", () => {
		const recorded = generateControlKeyPair();
		expect(controlledPublicKeyLine(OPENSSH_PRIVATE_KEY, recorded.publicKeyLine)).toBeNull();
	});
});

describe("SSH key names a launch attaches", () => {
	test("attaches the control-plane key when the control plane owns the stored key", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "control-plane", extraSshKeyName: null }),
			makeConstants(),
		);
		expect(attachment).toEqual({ kind: "attach", names: [KEY_NAME] });
	});

	test("attaches the operator's extra key beside the control-plane key", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "control-plane", extraSshKeyName: "laptop" }),
			makeConstants(),
		);
		expect(attachment).toEqual({ kind: "attach", names: [KEY_NAME, "laptop"] });
	});

	test("attaches the control-plane key once when the operator names it again as their extra key", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "control-plane", extraSshKeyName: KEY_NAME }),
			makeConstants(),
		);
		expect(attachment).toEqual({ kind: "attach", names: [KEY_NAME] });
	});

	test("attaches only the operator's key when the stored key is the operator's", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "operator", extraSshKeyName: "laptop" }),
			makeConstants(),
		);
		expect(attachment).toEqual({ kind: "attach", names: ["laptop"] });
	});

	test("refuses with the setting name when the stored key is the operator's and no extra key is named", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "operator", extraSshKeyName: null }),
			makeConstants(),
		);
		if (attachment.kind !== "refusal") throw new Error("expected a refusal");
		expect(attachment.reason).toContain("massed.extraSshKeyName");
	});

	test("refuses when there is no stored key and no extra key named", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "none", extraSshKeyName: null }),
			makeConstants(),
		);
		expect(attachment.kind).toBe("refusal");
	});

	test("attaches the operator's key even when the control plane has no stored key", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "none", extraSshKeyName: "laptop" }),
			makeConstants(),
		);
		expect(attachment).toEqual({ kind: "attach", names: ["laptop"] });
	});
});

describe("unregisteredSshKeyNames", () => {
	test("names the keys Massed does not list", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: "ssh-ed25519 AAAA" }];
		expect(unregisteredSshKeyNames([KEY_NAME, "laptop"], registered)).toEqual(["laptop"]);
		expect(unregisteredSshKeyNames([KEY_NAME], registered)).toEqual([]);
	});
});

describe("first-run control-plane key registration", () => {
	test("generates a key, records it, and registers it once", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();

		await ensureControlKey(makeDeps(massed, secrets, kv));

		const stored = secrets.read("sshPrivateKey");
		if (stored === null) throw new Error("expected a stored private key");
		expect(secretValueProblem("sshPrivateKey", stored)).toBeNull();
		expect(massed.sshKeyCreations).toHaveLength(1);
		expect(massed.sshKeyCreations[0]?.name).toBe(KEY_NAME);
		expect(massed.sshKeyCreations[0]?.publicKey).toBe(publicKeyLineOf(stored) ?? "");
		expect(kv.getKv(CONTROL_KEY_MARKER_KV_KEY)).toBe(publicKeyLineOf(stored) ?? "");
	});

	test("reuses the registered key on the next boot without registering it again", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		await ensureControlKey(makeDeps(massed, secrets, kv));
		const stored = secrets.read("sshPrivateKey");

		await ensureControlKey(makeDeps(massed, secrets, kv));

		expect(massed.sshKeyCreations).toHaveLength(1);
		expect(secrets.read("sshPrivateKey")).toBe(stored);
	});

	test("retries a registration that failed without generating a second key", async () => {
		const massed = new FakeMassed();
		massed.createSshKeyError = new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();

		await ensureControlKey(makeDeps(massed, secrets, kv));
		const stored = secrets.read("sshPrivateKey");
		expect(stored).not.toBeNull();
		expect(massed.sshKeyCreations).toHaveLength(0);

		massed.createSshKeyError = null;
		await ensureControlKey(makeDeps(massed, secrets, kv));

		expect(secrets.read("sshPrivateKey")).toBe(stored);
		expect(massed.sshKeyCreations).toHaveLength(1);
		expect(massed.sshKeyCreations[0]?.publicKey).toBe(publicKeyLineOf(stored ?? "") ?? "");
	});

	test("logs a failed registration and lets the boot continue", async () => {
		const massed = new FakeMassed();
		massed.createSshKeyError = new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		const deps = makeDeps(massed, secrets, kv);

		await ensureControlKey(deps);

		const line = deps.lines.find((entry) => entry.includes("control-plane SSH key registration failed"));
		if (line === undefined) throw new Error("no registration failure log line");
		expect(line).toContain("\"level\":\"warn\"");
		expect(line).toContain("token lacks ssh key scope");
	});

	test("warns and registers nothing when a different key already holds the control-plane key name", async () => {
		const massed = new FakeMassed();
		massed.sshKeysResult = [{ id: "key-1", name: KEY_NAME, publicKey: "ssh-ed25519 AAAAdifferent" }];
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		const deps = makeDeps(massed, secrets, kv);

		await ensureControlKey(deps);

		expect(massed.sshKeyCreations).toHaveLength(0);
		const line = deps.lines.find((entry) => entry.includes("a different SSH key is already registered"));
		if (line === undefined) throw new Error("no name-collision log line");
		expect(line).toContain("\"level\":\"warn\"");
		expect(line).toContain(KEY_NAME);
		expect(secrets.read("sshPrivateKey")).not.toBeNull();
	});

	test("leaves a stored operator key untouched and registers nothing", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", OPENSSH_PRIVATE_KEY);
		const kv = new FakeKv();

		await ensureControlKey(makeDeps(massed, secrets, kv));

		expect(secrets.read("sshPrivateKey")).toBe(`${OPENSSH_PRIVATE_KEY}\n`);
		expect(massed.sshKeyCreations).toHaveLength(0);
		expect(kv.getKv(CONTROL_KEY_MARKER_KV_KEY)).toBeNull();
	});

	test("leaves a key the operator replaced after the control plane generated one untouched", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		await ensureControlKey(makeDeps(massed, secrets, kv));

		const replacement = OPENSSH_PRIVATE_KEY;
		secrets.write("sshPrivateKey", replacement);
		await ensureControlKey(makeDeps(massed, secrets, kv));

		expect(secrets.read("sshPrivateKey")).toBe(`${replacement}\n`);
		expect(massed.sshKeyCreations).toHaveLength(1);
	});
});
