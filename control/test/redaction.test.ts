import { describe, expect, test } from "bun:test";
import {
	redactFields,
	redactText,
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
		expect(redactText("HOST_LAUNCH_TOKEN='abc123 remaining text")).toBe(
			"HOST_LAUNCH_TOKEN=[redacted] remaining text",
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
