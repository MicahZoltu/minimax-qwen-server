import { describe, expect, test } from "bun:test";
import { Logger, errorMessage, parseLogLevel } from "../src/logger.ts";
import { configureEngineApiKey, ENGINE_API_KEY_PLACEHOLDER } from "../src/redaction.ts";
import { isRecord, requireRecord, requireString } from "./fakes.ts";

function capture(): { logger: Logger; lines: () => string[] } {
	const captured: string[] = [];
	const logger = new Logger("debug", (line) => captured.push(line), null);
	return { logger, lines: () => captured };
}

function parseLine(line: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(line);
	if (!isRecord(parsed)) throw new Error("log line is not a JSON object");
	return parsed;
}

describe("Logger", () => {
	test("writes one JSON object per line with ts, level and message", () => {
		const { logger, lines } = capture();
		logger.info("hello", { jobId: "job-1" });
		expect(lines()).toHaveLength(1);
		const record = parseLine(requireString(lines()[0], "log line"));
		expect(record.level).toBe("info");
		expect(record.message).toBe("hello");
		expect(record.jobId).toBe("job-1");
		expect(typeof record.ts).toBe("string");
		expect(lines()[0]?.endsWith("\n")).toBe(true);
	});

	test("suppresses levels below the minimum", () => {
		const captured: string[] = [];
		const logger = new Logger("warn", (line) => captured.push(line), null);
		logger.debug("d");
		logger.info("i");
		logger.warn("w");
		logger.error("e");
		expect(captured).toHaveLength(2);
		expect(captured.map((line) => parseLine(line).level)).toEqual(["warn", "error"]);
	});

	test("redacts secret-shaped keys at the top level and nested", () => {
		const { logger, lines } = capture();
		logger.info("login", {
			username: "alice",
			password: "hunter2",
			MASSED_API_TOKEN: "abc.def",
			nested: { authorization: "Bearer x", value: 1 },
		});
		const record = parseLine(requireString(lines()[0], "log line"));
		expect(record.password).toBe("[redacted]");
		expect(record.MASSED_API_TOKEN).toBe("[redacted]");
		const nested = requireRecord(record.nested, "nested");
		expect(nested.authorization).toBe("[redacted]");
		expect(nested.value).toBe(1);
		expect(record.username).toBe("alice");
	});

	// Massed echoes the stored startup command back on instance reads, so the whole echoed command is withheld under either spelling of its key rather than scanned for the settings inside it.
	test("redacts the echoed startup command", () => {
		const { logger, lines } = capture();
		const command = "HOST_SESSION_ID='session-1' TELA_SAMPLER='euler' bash -lc 'launch_write awaiting-payload'";
		logger.warn("instance", { command_startup: command });
		logger.warn("instance", { commandStartup: command });
		expect(parseLine(requireString(lines()[0], "log line")).command_startup).toBe("[redacted]");
		expect(parseLine(requireString(lines()[1], "log line")).commandStartup).toBe("[redacted]");
		expect(lines()[0]).not.toContain("TELA_SAMPLER");
	});

	test("redacts secret-shaped text inside string values under ordinary keys", () => {
		const { logger, lines } = capture();
		logger.info("request", {
			url: "https://vendor.test/launch?token=abc123",
			nested: { note: "connected with Bearer top-secret" },
		});
		const record = parseLine(requireString(lines()[0], "log line"));
		expect(record.url).toBe("https://vendor.test/launch?token=[redacted]");
		const nested = requireRecord(record.nested, "nested");
		expect(nested.note).not.toContain("top-secret");
		expect(nested.note).toContain("[redacted]");
	});

	// The engine API key is a deployment credential an engine or vendor message can echo with nothing beside it naming it a secret, so a log line carrying it is scrubbed wherever the message was written.
	test("scrubs the deployment's own engine api key out of a message and a field", () => {
		const { logger, lines } = capture();
		const engineApiKey = "4f".repeat(32);
		try {
			configureEngineApiKey(() => engineApiKey);
			logger.warn(`the engine refused ${engineApiKey}`, { error: `rejected key ${engineApiKey}` });
		} finally {
			configureEngineApiKey(() => null);
		}
		const record = parseLine(requireString(lines()[0], "log line"));
		expect(record.message).toBe(`the engine refused ${ENGINE_API_KEY_PLACEHOLDER}`);
		expect(record.error).toBe(`rejected key ${ENGINE_API_KEY_PLACEHOLDER}`);
		expect(lines()[0]).not.toContain(engineApiKey);
	});

	test("serializes Error values as messages", () => {
		const { logger, lines } = capture();
		logger.error("failed", { err: new Error("boom") });
		const record = parseLine(requireString(lines()[0], "log line"));
		expect(record.err).toBe("boom");
	});

	test("credential logs bypass redaction and the minimum level", () => {
		const captured: string[] = [];
		const logger = new Logger("error", (line) => captured.push(line), null);
		logger.credential("initial admin password generated", {
			username: "admin",
			password: "generated-secret",
		});
		expect(captured).toHaveLength(1);
		const record = parseLine(requireString(captured[0], "credential log line"));
		expect(record.password).toBe("generated-secret");
		expect(record.username).toBe("admin");
	});

	test("credential logs leave a secret-shaped value unscrubbed", () => {
		const { logger, lines } = capture();
		logger.credential("admin password generated", {
			password: "token=operator-chosen-value",
		});
		const record = parseLine(requireString(lines()[0], "credential log line"));
		expect(record.password).toBe("token=operator-chosen-value");
	});
});

describe("errorMessage", () => {
	test("extracts an Error message and stringifies anything else", () => {
		expect(errorMessage(new Error("boom"))).toBe("boom");
		expect(errorMessage("plain")).toBe("plain");
		expect(errorMessage(42)).toBe("42");
	});
});

describe("parseLogLevel", () => {
	test("accepts the four levels and defaults to info", () => {
		expect(parseLogLevel("debug")).toBe("debug");
		expect(parseLogLevel("warn")).toBe("warn");
		expect(parseLogLevel("nonsense")).toBe("info");
		expect(parseLogLevel(undefined)).toBe("info");
	});
});

describe("Logger retained sink", () => {
	test("passes a redacted line to the retained sink after the stdout sink", () => {
		const stdout: string[] = [];
		const retained: string[] = [];
		const logger = new Logger("info", (line) => stdout.push(line), (line) => {
			expect(stdout).toHaveLength(1);
			retained.push(line);
		});

		logger.warn("host push failed", { reason: "missing", token: "secret-token" });

		expect(retained).toHaveLength(1);
		expect(retained[0]).toBe(stdout[0]);
		expect(retained[0]).toContain("[redacted]");
		expect(retained[0]).not.toContain("secret-token");
	});

	test("does not pass a credential line to the retained sink", () => {
		const stdout: string[] = [];
		const retained: string[] = [];
		const logger = new Logger("info", (line) => stdout.push(line), (line) => retained.push(line));

		logger.credential("initial admin password generated", { username: "admin", password: "generated-secret" });

		expect(stdout).toHaveLength(1);
		expect(stdout[0]).toContain("generated-secret");
		expect(retained).toEqual([]);
	});
});
