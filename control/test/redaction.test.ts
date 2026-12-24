import { describe, expect, test } from "bun:test";
import { redactFields, redactText } from "../src/redaction.ts";

describe("redaction", () => {
	test("scrubs every secret-shaped assignment on repeated calls", () => {
		const input = "token=one password=two Bearer three";
		const once = redactText(input);
		expect(once).toBe("token=[redacted] password=[redacted] Bearer [redacted]");
		expect(redactText(input)).toBe(once);
		expect(redactText(once)).toBe(once);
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
});
