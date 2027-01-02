import { afterEach, describe, expect, test } from "bun:test";
import {
	configureEngineApiKey,
	ENGINE_API_KEY_PLACEHOLDER,
	redactFields,
	redactText,
	scrubEngineApiKey,
	scrubOperatorLocalValues,
	type OperatorLocalValues,
} from "../src/redaction.ts";

const OPERATOR_VALUES: OperatorLocalValues = {
	privateKeyPath: "/var/lib/control/secrets/ssh_key",
	controlPath: "/tmp/control-ssh-1234",
	knownHostsPath: "/var/lib/control/secrets/known_hosts",
	loginUser: "root",
};

describe("redaction", () => {
	test("scrubs every secret-shaped assignment on repeated calls", () => {
		const input = "token=one password=two Bearer three";
		const once = redactText(input);
		expect(once).toBe("token=[redacted] password=[redacted] Bearer [redacted]");
		expect(redactText(input)).toBe(once);
		expect(redactText(once)).toBe(once);
	});

	test("scrubs an unterminated quoted value to the end of its token", () => {
		expect(redactText("TELA_API_KEY='abc123 remaining text")).toBe(
			"TELA_API_KEY=[redacted] remaining text",
		);
		expect(redactText('password="hunter2')).toBe("password=[redacted]");
		expect(redactText('token="a b"')).toBe("token=[redacted]");
	});

	test("redacts strings nested under ordinary keys and bounds depth internally", () => {
		let deep: unknown = "deep value";
		for (let i = 0; i < 8; i += 1) deep = { value: deep };
		const redacted = redactFields({
			url: "https://vendor.test/launch?token=abc123",
			token: "direct",
			deep,
		});
		const text = JSON.stringify(redacted);
		expect(text).toContain("token=[redacted]");
		expect(text).toContain('"token":"[redacted]"');
		expect(text).toContain("[deep]");
	});

	test("serializes an error field through the same text redaction", () => {
		const redacted = redactFields({ failure: new Error("failed with token=abc") });
		expect(redacted.failure).toBe("failed with token=[redacted]");
	});

	test("redacts a field map by secret-shaped key and nested value", () => {
		const redacted = redactFields({
			apiToken: "plain-value",
			note: "connected with Bearer top-secret",
			nested: { password: "hunter2" },
		});
		expect(redacted.apiToken).toBe("[redacted]");
		expect(redacted.note).toBe("connected with Bearer [redacted]");
		const text = JSON.stringify(redacted);
		expect(text).toContain('"nested":{"password":"[redacted]"}');
	});

	// The secrets document the control plane pushes carries shell-quoted values, and the state record the host writes carries printf %q ones, so a credential holding a quote has to be scrubbed to its end in both shapes.
	test("scrubs a shell-quoted credential that carries a quote to the end of its value", () => {
		const document = "HF_TOKEN='hf_it'\\''s here'\nTELA_API_KEY='engine-key'\n";
		const scrubbed = redactText(document);
		expect(scrubbed).toBe("HF_TOKEN=[redacted]\nTELA_API_KEY=[redacted]\n");
		expect(scrubbed).not.toContain("engine-key");
		expect(scrubbed).not.toContain("s here");
	});

	test("scrubs a credential the state record wrote with an escaped quote", () => {
		const record = "HOST_PHASE=ready\nTELA_API_KEY=ab\\'cd\nHF_TOKEN=hf_secret\n";
		const scrubbed = redactText(record);
		expect(scrubbed).toContain("TELA_API_KEY=[redacted]");
		expect(scrubbed).toContain("HF_TOKEN=[redacted]");
		expect(scrubbed).not.toContain("cd");
		expect(scrubbed).not.toContain("hf_secret");
	});

	test("redacts a field named for the engine key without knowing its value", () => {
		expect(redactFields({ engineKey: "an-engine-key", engine_key: "another" })).toEqual({
			engineKey: "[redacted]",
			engine_key: "[redacted]",
		});
		expect(redactText("ENGINE_KEY='an-engine-key'")).toBe("ENGINE_KEY=[redacted]");
	});

	test("scrubs the TELA launch settings a vendor can echo in a startup command", () => {
		const command = [
			"TELA_LORA_DOWNLOAD='Ideogram-4.6|loras/pika.safetensors|loras/pika.safetensors|main'",
			"TELA_LORA_STRENGTH=0.8",
			"TELA_SAMPLER=euler",
			"TELA_SIGMA_KNOTS='1.0,0.0'",
			"TELA_STEPS='28'",
			"TELA_SHIFT='12/3'",
			"TELA_CFG='3.5'",
		].join(" ");
		const scrubbed = redactText(command);
		expect(scrubbed).toBe(
			"TELA_LORA_DOWNLOAD=[redacted] TELA_LORA_STRENGTH=[redacted] TELA_SAMPLER=[redacted] TELA_SIGMA_KNOTS=[redacted] TELA_STEPS=[redacted] TELA_SHIFT=[redacted] TELA_CFG=[redacted]",
		);
		expect(redactFields({ TELA_SAMPLER: "euler" })).toEqual({ TELA_SAMPLER: "[redacted]" });
	});
});

// The engine API key is a deployment credential an engine or vendor message can echo bare, with nothing beside it naming it a secret, so a caller holding the key scrubs its value wherever it stands as its own token.
describe("engine api key scrub", () => {
	const ENGINE_API_KEY = "4f".repeat(32);

	test("replaces the deployment's own key wherever it stands as a token", () => {
		const scrubbed = scrubEngineApiKey(
			`invalid key ${ENGINE_API_KEY} for /v1/videos`,
			ENGINE_API_KEY,
		);
		expect(scrubbed).toBe(`invalid key ${ENGINE_API_KEY_PLACEHOLDER} for /v1/videos`);
		expect(scrubbed).not.toContain(ENGINE_API_KEY);
	});

	test("leaves another key, a longer run carrying the key, and a control plane holding no key alone", () => {
		const otherKey = "5f".repeat(32);
		expect(scrubEngineApiKey(`invalid key ${otherKey}`, ENGINE_API_KEY)).toBe(`invalid key ${otherKey}`);
		expect(scrubEngineApiKey(`invalid key 9${ENGINE_API_KEY}`, ENGINE_API_KEY)).toBe(`invalid key 9${ENGINE_API_KEY}`);
		expect(scrubEngineApiKey(`invalid key ${ENGINE_API_KEY}`, null)).toBe(`invalid key ${ENGINE_API_KEY}`);
	});
});

// Every log line and every error message the control plane writes passes through the general redaction, so the deployment's own engine API key is scrubbed there beside the secret-shaped values, wherever the message that carries it was written.
describe("engine api key in the general redaction", () => {
	const ENGINE_API_KEY = "4f".repeat(32);

	afterEach(() => {
		configureEngineApiKey(() => null);
	});

	test("scrubs the configured key from a log line and from an error message", () => {
		configureEngineApiKey(() => ENGINE_API_KEY);
		expect(redactText(`invalid key ${ENGINE_API_KEY} for /v1/videos`)).toBe(
			`invalid key ${ENGINE_API_KEY_PLACEHOLDER} for /v1/videos`,
		);
		const redacted = redactFields({ failure: new Error(`the engine refused ${ENGINE_API_KEY}`) });
		expect(redacted.failure).toBe(`the engine refused ${ENGINE_API_KEY_PLACEHOLDER}`);
	});

	test("scrubs a key the deployment mints after the provider was configured", () => {
		let held: string | null = null;
		configureEngineApiKey(() => held);
		expect(redactText(`invalid key ${ENGINE_API_KEY}`)).toBe(`invalid key ${ENGINE_API_KEY}`);
		held = ENGINE_API_KEY;
		expect(redactText(`invalid key ${ENGINE_API_KEY}`)).toBe(`invalid key ${ENGINE_API_KEY_PLACEHOLDER}`);
	});
});

describe("operator local value scrub", () => {
	test("leaves a short common login user alone inside a longer word or hostname", () => {
		const scrubbed = scrubOperatorLocalValues("rootfs, chroot, root.example.com", OPERATOR_VALUES);
		expect(scrubbed).toBe("rootfs, chroot, root.example.com");
	});

	test("scrubs each configured value where ssh prints it", () => {
		const scrubbed = scrubOperatorLocalValues(
			[
				"root@203.0.113.10: Permission denied (publickey).",
				'Load key "/var/lib/control/secrets/ssh_key": invalid format.',
				"UserKnownHostsFile=/var/lib/control/secrets/known_hosts",
				"control socket connect(/tmp/control-ssh-1234): No such file or directory",
			].join("\n"),
			OPERATOR_VALUES,
		);
		expect(scrubbed).toContain("<login user>@203.0.113.10: Permission denied (publickey).");
		expect(scrubbed).toContain('Load key "<private key path>": invalid format.');
		expect(scrubbed).toContain("UserKnownHostsFile=<known hosts path>");
		expect(scrubbed).toContain(
			"control socket connect(<control socket path>): No such file or directory",
		);
		expect(scrubbed).not.toContain("/var/lib/control");
		expect(scrubbed).not.toContain("/tmp/control-ssh-1234");
		expect(scrubbed).not.toContain("root@");
	});

	test("scrubs a dotted path whole under a neutral placeholder", () => {
		const scrubbed = scrubOperatorLocalValues(
			[
				"Warning: Identity file /home/op/.ssh/id_ed25519 not accessible",
				"host key mismatch at ~/.ssh/known_hosts",
				"bash '/opt/tela-control/host/status.sh' '--guard'",
			].join("\n"),
			{ privateKeyPath: null, controlPath: null, knownHostsPath: null, loginUser: null },
		);
		expect(scrubbed).toContain("Identity file <path> not accessible");
		expect(scrubbed).toContain("host key mismatch at <path>");
		expect(scrubbed).toContain("bash '<path>' '--guard'");
		expect(scrubbed).not.toContain(".ssh/id_ed25519");
		expect(scrubbed).not.toContain(".ssh/known_hosts");
		expect(scrubbed).not.toContain("/opt/tela-control");
	});
});
