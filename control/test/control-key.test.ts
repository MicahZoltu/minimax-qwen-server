import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { CONTROL_KEY_MARKER_KV_KEY, CONTROL_SSH_KEY_SUFFIX_ENV, controlConstants } from "../src/constants.ts";
import { Logger } from "../src/logger.ts";
import { MassedPermissionError } from "../src/massed/types.ts";
import {
	MutableControlKeyRegistrationState,
	controlKeyNameForSuffix,
	controlledPublicKeyLine,
	ensureControlKey,
	isMassedSshKeyName,
	publicKeyLineOf,
	sshKeyNamesToAttach,
	unattachableSshKeyDetail,
	unattachableSshKeyNames,
} from "../src/provisioner/control-key.ts";
import { MemorySecretsStore, secretValueProblem } from "../src/secrets.ts";
import type { Settings } from "../src/types.ts";
import {
	CONTROL_KEY_LINE,
	FakeMassed,
	OPERATOR_KEY_LINE,
	makeConstants,
	makeControlKeyPair,
	makeSettings,
} from "./fakes.ts";

const KEY_NAME = "tela control";

// A key name outside Massed's charset, which the vendor answers with a 4xx rather than registering.
const INVALID_KEY_NAME = "tela-control";

// The name a deployment with `CONTROL_SSH_KEY_SUFFIX` set to `local` registers, which is `KEY_NAME` and the suffix joined with a space.
const SUFFIXED_KEY_NAME = "tela control local";

// A throwaway key `ssh-keygen -t ed25519 -N ""` wrote, kept as the OpenSSH container an operator pastes and this build cannot derive a public line from, which is why a pasted key is never claimed.
const OPENSSH_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"QyNTUxOQAAACDTXK9NG5UTFKVl3qpOvGG33vkfWSQsPJKybtWqRFZkkwAAAIj8in0X/Ip9",
	"FwAAAAtzc2gtZWQyNTUxOQAAACDTXK9NG5UTFKVl3qpOvGG33vkfWSQsPJKybtWqRFZkkw",
	"AAAECPUA40XV2AiFZ2gxJ2TfrWNKrQDAwMUo0bkV9JeS9Lx9Ncr00blRMUpWXeqk68Ybfe",
	"+R9ZJCw8krJu1apEVmSTAAAAAAECAwQF",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

// The same container with its key material gone, which is what a bad paste through the settings UI or API leaves behind.
const TRUNCATED_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

// The DER framing of an unencrypted PKCS#8 Ed25519 key: a 48-byte SEQUENCE holding version 0, the id-Ed25519 OID, and an OCTET STRING that wraps the 32-byte OCTET STRING of the private seed.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SEED_LENGTH = 32;

// OpenSSH reads a private key through its PEM parser, so the emitted file must carry the PKCS#8 Ed25519 DER structure rather than merely a PEM-shaped string; a different container or OID would fail to load with `ssh -i`.
function pkcs8Ed25519Seed(privateKeyPem: string): Buffer {
	const lines = privateKeyPem.trim().split("\n");
	if (lines[0] !== "-----BEGIN PRIVATE KEY-----") {
		throw new Error("private key does not open with a PKCS#8 PRIVATE KEY header");
	}
	if (lines[lines.length - 1] !== "-----END PRIVATE KEY-----") {
		throw new Error("private key does not close with a matching PKCS#8 footer");
	}
	const der = Buffer.from(lines.slice(1, -1).join(""), "base64");
	if (der.length !== ED25519_PKCS8_PREFIX.length + ED25519_SEED_LENGTH) {
		throw new Error("PKCS#8 body is not a 48-byte Ed25519 private key");
	}
	if (!der.subarray(0, ED25519_PKCS8_PREFIX.length).equals(ED25519_PKCS8_PREFIX)) {
		throw new Error("PKCS#8 body is not an Ed25519 private key");
	}
	return der.subarray(ED25519_PKCS8_PREFIX.length);
}

// An ssh-ed25519 line is base64 of a length-prefixed algorithm name followed by a length-prefixed 32-byte key, and this parses that framing so a malformed line fails here instead of at the vendor.
function publicKeyLineMaterial(publicKeyLine: string): Buffer {
	const [algorithm, blob] = publicKeyLine.trim().split(/\s+/);
	if (algorithm !== "ssh-ed25519" || blob === undefined) {
		throw new Error("public key line is not an ssh-ed25519 key");
	}
	const encoded = Buffer.from(blob, "base64");
	const keyOffset = 4 + "ssh-ed25519".length;
	if (encoded.readUInt32BE(0) !== "ssh-ed25519".length) {
		throw new Error("public key line algorithm length is wrong");
	}
	if (encoded.subarray(4, keyOffset).toString("utf8") !== "ssh-ed25519") {
		throw new Error("public key line algorithm name is wrong");
	}
	const keyLength = encoded.readUInt32BE(keyOffset);
	if (keyLength !== 32) {
		throw new Error("public key line key length is wrong");
	}
	if (encoded.length !== keyOffset + 4 + keyLength) {
		throw new Error("public key line carries trailing bytes");
	}
	return encoded.subarray(keyOffset + 4, keyOffset + 4 + keyLength);
}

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
	return { logger: new Logger("debug", (line) => lines.push(line), null), lines };
}

function makeDeps(massed: FakeMassed, secrets: MemorySecretsStore, kv: FakeKv): {
	keyName: string;
	massed: FakeMassed;
	secrets: MemorySecretsStore;
	kv: FakeKv;
	registration: MutableControlKeyRegistrationState;
	logger: Logger;
	lines: string[];
} {
	const { logger, lines } = makeLogger();
	return {
		keyName: KEY_NAME,
		massed,
		secrets,
		kv,
		registration: new MutableControlKeyRegistrationState(),
		logger,
		lines,
	};
}

// Each ownership fixture carries the line derived from the key it stores, so the vendor comparison a launch makes is the one under test.
function storedLineFor(keyOwner: Settings["ssh"]["keyOwner"]): string | null {
	if (keyOwner === "control-plane") return CONTROL_KEY_LINE;
	if (keyOwner === "operator") return OPERATOR_KEY_LINE;
	return null;
}

function settingsWith(overrides: {
	keyOwner: Settings["ssh"]["keyOwner"];
	extraSshKeyName: string | null;
}): Settings {
	const base = makeSettings();
	return {
		...base,
		massed: { ...base.massed, extraSshKeyName: overrides.extraSshKeyName },
		ssh: {
			privateKeyPath: base.ssh.privateKeyPath,
			keyOwner: overrides.keyOwner,
			storedPublicKeyLine: storedLineFor(overrides.keyOwner),
		},
	};
}

describe("control-plane SSH key material", () => {
	test("generates a private PEM the secrets store accepts and an OpenSSH public line", async () => {
		const pair = await makeControlKeyPair();
		expect(secretValueProblem("sshPrivateKey", pair.privateKeyPem)).toBeNull();
		expect(pair.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
		expect(pair.publicKeyLine).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+$/);
	});

	test("emits the PKCS#8 Ed25519 structure openssh reads and a well-formed ssh-ed25519 public line", async () => {
		const pair = await makeControlKeyPair();
		expect(pkcs8Ed25519Seed(pair.privateKeyPem)).toHaveLength(ED25519_SEED_LENGTH);
		expect(publicKeyLineMaterial(pair.publicKeyLine)).toHaveLength(ED25519_SEED_LENGTH);
	});

	test("recovers the public line of a freshly generated key from its private PEM alone", async () => {
		const pair = await makeControlKeyPair();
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

	test("reads a truncated private key as unreadable rather than throwing", () => {
		expect(publicKeyLineOf(TRUNCATED_PRIVATE_KEY)).toBeNull();
		expect(publicKeyLineOf("-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----")).toBeNull();
	});

	test("reads blank and malformed key text as unreadable rather than throwing", async () => {
		expect(publicKeyLineOf("")).toBeNull();
		expect(publicKeyLineOf("not a key at all")).toBeNull();
		const pair = await makeControlKeyPair();
		expect(publicKeyLineOf(pair.privateKeyPem.slice(0, pair.privateKeyPem.length - 40))).toBeNull();
	});
});

describe("control-plane key ownership", () => {
	test("claims a stored key whose derived public line matches the recorded one", async () => {
		const pair = await makeControlKeyPair();
		expect(controlledPublicKeyLine(publicKeyLineOf(pair.privateKeyPem), pair.publicKeyLine)).toBe(
			pair.publicKeyLine,
		);
	});

	test("does not claim a stored key that differs from the recorded one", async () => {
		const recorded = await makeControlKeyPair();
		const replaced = await makeControlKeyPair();
		expect(
			controlledPublicKeyLine(publicKeyLineOf(replaced.privateKeyPem), recorded.publicKeyLine),
		).toBeNull();
	});

	test("does not claim any key when nothing was recorded", async () => {
		const pair = await makeControlKeyPair();
		expect(controlledPublicKeyLine(publicKeyLineOf(pair.privateKeyPem), null)).toBeNull();
	});

	test("does not claim a stored key it cannot read", async () => {
		const recorded = await makeControlKeyPair();
		expect(
			controlledPublicKeyLine(publicKeyLineOf(OPENSSH_PRIVATE_KEY), recorded.publicKeyLine),
		).toBeNull();
	});

	test("does not claim a stored key against the cleared marker a deleted key leaves behind", async () => {
		const pair = await makeControlKeyPair();
		expect(controlledPublicKeyLine(publicKeyLineOf(pair.privateKeyPem), "")).toBeNull();
		expect(controlledPublicKeyLine(publicKeyLineOf(pair.privateKeyPem), "   ")).toBeNull();
		expect(controlledPublicKeyLine("", "")).toBeNull();
		expect(controlledPublicKeyLine("   ", "   ")).toBeNull();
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

	test("refuses when there is no stored key even though the operator named an extra key", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "none", extraSshKeyName: "laptop" }),
			makeConstants(),
		);
		if (attachment.kind !== "refusal") throw new Error("expected a refusal");
		expect(attachment.reason).toContain("no SSH private key stored");
	});
});

describe("unattachableSshKeyNames", () => {
	const owned = settingsWith({ keyOwner: "control-plane", extraSshKeyName: null });
	const operatorKey = settingsWith({ keyOwner: "operator", extraSshKeyName: KEY_NAME });

	test("names the keys Massed does not list as not registered", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: CONTROL_KEY_LINE }];
		expect(unattachableSshKeyNames([KEY_NAME, "laptop"], registered, owned, makeConstants())).toEqual({
			notRegistered: ["laptop"],
			mismatched: [],
		});
		expect(unattachableSshKeyNames([KEY_NAME], registered, owned, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [],
		});
	});

	test("matches a listing entry whose whitespace the vendor collapsed instead of calling the key unregistered", () => {
		const registered = [{ id: "key-1", name: "  tela  control ", publicKey: CONTROL_KEY_LINE }];
		expect(unattachableSshKeyNames([KEY_NAME], registered, owned, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [],
		});
	});

	test("still names a collapsed-whitespace entry holding a different key as mismatched", () => {
		const registered = [{ id: "key-1", name: "  tela  control ", publicKey: "ssh-ed25519 AAAAdifferent" }];
		expect(unattachableSshKeyNames([KEY_NAME], registered, owned, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [KEY_NAME],
		});
	});

	test("names the control-plane key as mismatched when Massed holds a different key under that name", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: "ssh-ed25519 AAAAdifferent" }];
		expect(unattachableSshKeyNames([KEY_NAME], registered, owned, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [KEY_NAME],
		});
	});

	test("names the control-plane key as mismatched when Massed reports no public key to confirm it with", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: null }];
		expect(unattachableSshKeyNames([KEY_NAME], registered, owned, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [KEY_NAME],
		});
	});

	test("names the control-plane key as mismatched when the control plane holds no public line of its own", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: CONTROL_KEY_LINE }];
		const noLine: Settings = {
			...owned,
			ssh: { ...owned.ssh, storedPublicKeyLine: null },
		};
		expect(unattachableSshKeyNames([KEY_NAME], registered, noLine, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [KEY_NAME],
		});
	});

	test("names every key as mismatched while the control plane holds no stored private key", () => {
		const registered = [
			{ id: "key-1", name: KEY_NAME, publicKey: CONTROL_KEY_LINE },
			{ id: "key-2", name: "laptop", publicKey: "ssh-ed25519 AAAAsomeoneElse" },
		];
		const noKey = settingsWith({ keyOwner: "none", extraSshKeyName: "laptop" });
		expect(unattachableSshKeyNames([KEY_NAME, "laptop"], registered, noKey, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [KEY_NAME, "laptop"],
		});
	});

	test("accepts an operator's own key registered under the control-plane name", () => {
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: OPERATOR_KEY_LINE }];
		expect(unattachableSshKeyNames([KEY_NAME], registered, operatorKey, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [],
		});
	});

	test("names the extra key as mismatched when Massed holds another key under the name the operator gave the stored one", () => {
		const registered = [{ id: "key-1", name: "laptop", publicKey: "ssh-ed25519 AAAAsomeoneElse" }];
		const settings = settingsWith({ keyOwner: "operator", extraSshKeyName: "laptop" });
		expect(unattachableSshKeyNames(["laptop"], registered, settings, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: ["laptop"],
		});
	});

	test("names the extra key as mismatched when Massed lists the operator's name without a public key to compare", () => {
		const registered = [{ id: "key-1", name: "laptop", publicKey: null }];
		const settings = settingsWith({ keyOwner: "operator", extraSshKeyName: "laptop" });
		expect(unattachableSshKeyNames(["laptop"], registered, settings, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: ["laptop"],
		});
	});

	test("keeps the name attachable when this build cannot derive the operator's stored key line", () => {
		const registered = [{ id: "key-1", name: "laptop", publicKey: "ssh-ed25519 AAAAsomeoneElse" }];
		const unreadable: Settings = {
			...operatorKey,
			ssh: { ...operatorKey.ssh, storedPublicKeyLine: null },
		};
		expect(unattachableSshKeyNames(["laptop"], registered, unreadable, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [],
		});
	});

	test("treats the operator's extra key as attachable beside the control plane's own key", () => {
		const registered = [{ id: "key-1", name: "laptop", publicKey: null }];
		const settings = settingsWith({ keyOwner: "control-plane", extraSshKeyName: "laptop" });
		expect(unattachableSshKeyNames(["laptop"], registered, settings, makeConstants())).toEqual({
			notRegistered: [],
			mismatched: [],
		});
	});
});

describe("unattachableSshKeyDetail", () => {
	test("reports a key Massed does not list as not registered", () => {
		expect(unattachableSshKeyDetail({ notRegistered: [KEY_NAME], mismatched: [] }, KEY_NAME, null)).toBe(
			"SSH key not registered in Massed: tela control",
		);
	});

	test("reports a key Massed holds a different key under as mismatched", () => {
		expect(unattachableSshKeyDetail({ notRegistered: [], mismatched: [KEY_NAME] }, KEY_NAME, null)).toBe(
			"Massed holds a different key under that name: tela control",
		);
	});

	test("reports both reasons together when some names fail each way", () => {
		expect(unattachableSshKeyDetail({ notRegistered: ["laptop"], mismatched: [KEY_NAME] }, KEY_NAME, null)).toBe(
			"SSH key not registered in Massed: laptop; Massed holds a different key under that name: tela control",
		);
	});

	test("carries the vendor's registration refusal beside the missing control-plane name", () => {
		expect(
			unattachableSshKeyDetail(
				{ notRegistered: [KEY_NAME], mismatched: [] },
				KEY_NAME,
				"token lacks ssh key scope",
			),
		).toBe("SSH key not registered in Massed: tela control · the registration request failed: token lacks ssh key scope");
	});

	test("carries a registration that never reached Massed without calling it a refusal", () => {
		expect(
			unattachableSshKeyDetail(
				{ notRegistered: [KEY_NAME], mismatched: [] },
				KEY_NAME,
				"POST https://vm.massedcompute.com/api/v1/ssh-keys timed out after 10000ms",
			),
		).toBe(
			"SSH key not registered in Massed: tela control · the registration request failed: POST https://vm.massedcompute.com/api/v1/ssh-keys timed out after 10000ms",
		);
	});

	test("leaves the refusal out while the missing key is the operator's own", () => {
		expect(
			unattachableSshKeyDetail({ notRegistered: ["laptop"], mismatched: [] }, KEY_NAME, "token lacks ssh key scope"),
		).toBe("SSH key not registered in Massed: laptop");
	});

	test("answers null when every name is attachable", () => {
		expect(unattachableSshKeyDetail({ notRegistered: [], mismatched: [] }, KEY_NAME, null)).toBeNull();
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

	test("records the vendor refusal for the dashboard and clears it once the key registers", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		const registration = new MutableControlKeyRegistrationState();
		const deps = { ...makeDeps(massed, secrets, kv), registration };
		massed.createSshKeyError = new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");

		await ensureControlKey(deps);
		expect(registration.lastFailure()).toBe("token lacks ssh key scope");

		massed.createSshKeyError = null;
		await ensureControlKey(deps);
		expect(registration.lastFailure()).toBeNull();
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

	test("warns about an entry the vendor lists without a public key rather than calling it another key", async () => {
		const massed = new FakeMassed();
		massed.sshKeysResult = [{ id: "key-1", name: KEY_NAME, publicKey: null }];
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		const deps = makeDeps(massed, secrets, kv);

		await ensureControlKey(deps);

		expect(massed.sshKeyCreations).toHaveLength(0);
		expect(deps.lines.some((entry) => entry.includes("a different SSH key is already registered"))).toBe(
			false,
		);
		const line = deps.lines.find((entry) => entry.includes("without its public key"));
		if (line === undefined) throw new Error("no unconfirmable-entry log line");
		expect(line).toContain("\"level\":\"warn\"");
		expect(line).toContain(KEY_NAME);
	});

	test("reuses a listing entry whose whitespace the vendor collapsed instead of registering a second time", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		await ensureControlKey(makeDeps(massed, secrets, kv));
		const own = publicKeyLineOf(secrets.read("sshPrivateKey") ?? "");
		if (own === null) throw new Error("expected a readable stored key");
		massed.sshKeysResult = [{ id: "key-1", name: "  tela  control ", publicKey: own }];

		await ensureControlKey(makeDeps(massed, secrets, kv));

		expect(massed.sshKeyCreations).toHaveLength(1);
	});

	test("registers nothing and logs nothing when Massed holds this control plane's own key", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		await ensureControlKey(makeDeps(massed, secrets, kv));
		const stored = secrets.read("sshPrivateKey");
		const own = publicKeyLineOf(stored ?? "");
		if (own === null) throw new Error("expected a readable stored key");
		const deps = makeDeps(massed, secrets, kv);

		await ensureControlKey(deps);

		expect(massed.sshKeyCreations).toHaveLength(1);
		expect(deps.lines.some((entry) => entry.includes("SSH key"))).toBe(false);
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

	test("propagates a failure the vendor did not report as a Massed error", async () => {
		const massed = new FakeMassed();
		massed.listSshKeys = async () => {
			throw new TypeError("vendor client is broken");
		};
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();

		await expect(ensureControlKey(makeDeps(massed, secrets, kv))).rejects.toBeInstanceOf(TypeError);
		expect(massed.sshKeyCreations).toHaveLength(0);
		expect(secrets.read("sshPrivateKey")).not.toBeNull();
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

describe("control-plane key name", () => {
	test("carries only the letters, digits, and spaces Massed accepts", () => {
		expect(isMassedSshKeyName(controlConstants.massed.controlKeyName)).toBe(true);
		expect(isMassedSshKeyName("tela control")).toBe(true);
		expect(isMassedSshKeyName("tela-control")).toBe(false);
		expect(isMassedSshKeyName("tela_control")).toBe(false);
		expect(isMassedSshKeyName("")).toBe(false);
	});

	test("refuses a name outside the charset without calling the vendor", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		let listings = 0;
		massed.listSshKeys = async () => {
			listings += 1;
			return [];
		};
		const deps = { ...makeDeps(massed, secrets, kv), keyName: INVALID_KEY_NAME };

		await expect(ensureControlKey(deps)).rejects.toThrow("letters, digits and spaces");
		expect(listings).toBe(0);
		expect(massed.sshKeyCreations).toHaveLength(0);
		// A name this build cannot register is a defect rather than a vendor refusal, so it records no reason a dashboard row would show.
		expect(deps.registration.lastFailure()).toBeNull();
	});
});

describe("control-plane key name suffix", () => {
	function constantsFor(controlKeyName: string): ReturnType<typeof makeConstants> {
		const base = makeConstants();
		return { ...base, massed: { ...base.massed, controlKeyName } };
	}

	test("keeps the default name while no suffix is set", () => {
		expect(controlKeyNameForSuffix(KEY_NAME, undefined)).toEqual({ kind: "ok", name: "tela control" });
		expect(controlKeyNameForSuffix(KEY_NAME, "")).toEqual({ kind: "ok", name: "tela control" });
	});

	test("joins the suffix to the default name with a space Massed accepts", () => {
		const composed = controlKeyNameForSuffix(KEY_NAME, "local");
		if (composed.kind !== "ok") throw new Error("expected a composed name");
		expect(composed.name).toBe(SUFFIXED_KEY_NAME);
		expect(isMassedSshKeyName(composed.name)).toBe(true);
	});

	test("passes the suffix through as written rather than trimming it", () => {
		expect(controlKeyNameForSuffix(KEY_NAME, " local ")).toEqual({
			kind: "ok",
			name: "tela control  local ",
		});
	});

	test("refuses a suffix of only spaces, which compares as the default name in the control plane's own lookup", () => {
		for (const suffix of [" ", "  ", "   "]) {
			const refused = controlKeyNameForSuffix(KEY_NAME, suffix);
			if (refused.kind !== "refusal") throw new Error("expected a refusal");
			expect(refused.reason).toContain(CONTROL_SSH_KEY_SUFFIX_ENV);
			expect(refused.reason).toContain(`compares as the same name as "${KEY_NAME}"`);
		}
	});

	test("refuses a suffix that cannot name a key Massed accepts", () => {
		for (const suffix of ["local-1", "local_1", "local/1", "local!"]) {
			const refused = controlKeyNameForSuffix(KEY_NAME, suffix);
			if (refused.kind !== "refusal") throw new Error("expected a refusal");
			expect(refused.reason).toContain(CONTROL_SSH_KEY_SUFFIX_ENV);
			expect(refused.reason).toContain("letters, digits and spaces");
		}
	});

	test("attaches the suffixed name and leaves the operator's own extra key as written", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "control-plane", extraSshKeyName: "laptop" }),
			constantsFor(SUFFIXED_KEY_NAME),
		);
		expect(attachment).toEqual({ kind: "attach", names: [SUFFIXED_KEY_NAME, "laptop"] });
	});

	test("attaches the suffixed name once when the operator names it as their extra key too", () => {
		const attachment = sshKeyNamesToAttach(
			settingsWith({ keyOwner: "control-plane", extraSshKeyName: SUFFIXED_KEY_NAME }),
			constantsFor(SUFFIXED_KEY_NAME),
		);
		expect(attachment).toEqual({ kind: "attach", names: [SUFFIXED_KEY_NAME] });
	});

	test("reports the suffixed name as unregistered while Massed holds another key under the default name", () => {
		// Massed holds production's key under the name this deployment registered before it was given a suffix.
		const registered = [{ id: "key-1", name: KEY_NAME, publicKey: "ssh-ed25519 AAAAproduction" }];
		const settings = settingsWith({ keyOwner: "control-plane", extraSshKeyName: null });
		const unattachable = unattachableSshKeyNames([SUFFIXED_KEY_NAME], registered, settings, constantsFor(SUFFIXED_KEY_NAME));
		expect(unattachable).toEqual({ notRegistered: [SUFFIXED_KEY_NAME], mismatched: [] });
		expect(unattachableSshKeyDetail(unattachable, SUFFIXED_KEY_NAME, null)).toBe(
			"SSH key not registered in Massed: tela control local",
		);
	});

	test("holds the suffixed name to the control plane's own public line", () => {
		const registered = [{ id: "key-1", name: SUFFIXED_KEY_NAME, publicKey: "ssh-ed25519 AAAAdifferent" }];
		const settings = settingsWith({ keyOwner: "control-plane", extraSshKeyName: null });
		const unattachable = unattachableSshKeyNames([SUFFIXED_KEY_NAME], registered, settings, constantsFor(SUFFIXED_KEY_NAME));
		expect(unattachable).toEqual({ notRegistered: [], mismatched: [SUFFIXED_KEY_NAME] });
		expect(unattachableSshKeyDetail(unattachable, SUFFIXED_KEY_NAME, null)).toBe(
			"Massed holds a different key under that name: tela control local",
		);
	});

	test("registers the stored key under the new name when a suffix is introduced after it was registered", async () => {
		const massed = new FakeMassed();
		const secrets = new MemorySecretsStore();
		const kv = new FakeKv();
		await ensureControlKey(makeDeps(massed, secrets, kv));
		const stored = secrets.read("sshPrivateKey");
		const marker = kv.getKv(CONTROL_KEY_MARKER_KV_KEY);
		if (marker === null) throw new Error("expected a recorded control-key public line");

		await ensureControlKey({ ...makeDeps(massed, secrets, kv), keyName: SUFFIXED_KEY_NAME });

		expect(secrets.read("sshPrivateKey")).toBe(stored);
		expect(kv.getKv(CONTROL_KEY_MARKER_KV_KEY)).toBe(marker);
		expect(massed.sshKeyCreations).toEqual([
			{ name: KEY_NAME, publicKey: marker },
			{ name: SUFFIXED_KEY_NAME, publicKey: marker },
		]);
	});
});
