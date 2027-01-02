import { describe, expect, test } from "bun:test";
import { FileSecretsStore, MemorySecretsStore, secretValueProblem } from "../src/secrets.ts";
import { makeConfigFiles, makePaths } from "./fakes.ts";

const PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"QyNTUxOQAAACDc2VjcmV0a2V5bWF0ZXJpYWxmb3JhdW5pdHRlc3Rvbmx5MDAwMDAwMDA",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

// The stored credential files land through the same atomic writer the configuration files use, so a crash mid-write leaves the previous credential or the new one rather than a truncated file every vendor call would present.
describe("FileSecretsStore", () => {
	test("writes a secret through the atomic writer at the secret's own path", () => {
		const files = makeConfigFiles();
		const secretsDir = makePaths("/control-test").secrets;
		const store = new FileSecretsStore(secretsDir, files);

		store.write("massedToken", "user_uuid.api_key");

		expect(files.files.get(`${secretsDir}/massed.token`)).toBe("user_uuid.api_key");
		expect(files.writes).toBe(1);
	});
});

describe("secretValueProblem", () => {
	test("accepts a PEM private key with or without its trailing newline", () => {
		expect(secretValueProblem("sshPrivateKey", PRIVATE_KEY)).toBeNull();
		expect(secretValueProblem("sshPrivateKey", `${PRIVATE_KEY}\n`)).toBeNull();
	});

	test("accepts the other key flavours by their matching footer", () => {
		const rsa = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
		expect(secretValueProblem("sshPrivateKey", rsa)).toBeNull();
	});

	test("rejects a value that is not a private key", () => {
		expect(secretValueProblem("sshPrivateKey", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5")).toContain(
			"-----BEGIN",
		);
		expect(secretValueProblem("sshPrivateKey", "")).toContain("-----BEGIN");
	});

	test("rejects a key whose footer does not match its header", () => {
		const mismatched = PRIVATE_KEY.replace("END OPENSSH", "END RSA");
		expect(secretValueProblem("sshPrivateKey", mismatched)).toContain(
			"-----END OPENSSH PRIVATE KEY-----",
		);
	});

	test("rejects a key with no key material between its header and footer", () => {
		const empty = "-----BEGIN OPENSSH PRIVATE KEY-----\n-----END OPENSSH PRIVATE KEY-----";
		// The same header and footer with one line between them is accepted, so what refuses the empty value is the missing material and not the header or footer.
		const withMaterial = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
		expect(secretValueProblem("sshPrivateKey", withMaterial)).toBeNull();
		expect(secretValueProblem("sshPrivateKey", empty)).not.toBeNull();
	});

	test("leaves the token secrets unrestricted", () => {
		expect(secretValueProblem("massedToken", "user_uuid.api_key")).toBeNull();
		expect(secretValueProblem("hfToken", "hf_x")).toBeNull();
	});
});

describe("stored secret values", () => {
	test("stores a private key ending with exactly one newline", () => {
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", PRIVATE_KEY);
		expect(secrets.read("sshPrivateKey")).toBe(`${PRIVATE_KEY}\n`);

		secrets.write("sshPrivateKey", `${PRIVATE_KEY}\n\n\n`);
		expect(secrets.read("sshPrivateKey")).toBe(`${PRIVATE_KEY}\n`);

		secrets.write("sshPrivateKey", `  ${PRIVATE_KEY}\n`);
		expect(secrets.read("sshPrivateKey")).toBe(`${PRIVATE_KEY}\n`);
	});

	test("stores a token secret verbatim", () => {
		const secrets = new MemorySecretsStore();
		secrets.write("massedToken", "user_uuid.api_key");
		expect(secrets.read("massedToken")).toBe("user_uuid.api_key");
	});

	test("refuses to store a private key that is not one", () => {
		const secrets = new MemorySecretsStore();
		expect(() => secrets.write("sshPrivateKey", "not-a-key")).toThrow();
		expect(secrets.has("sshPrivateKey")).toBe(false);
	});
});
