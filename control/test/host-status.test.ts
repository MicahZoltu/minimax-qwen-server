import { describe, expect, test } from "bun:test";
import { HostStatusError, parseHostState, parseHostStateRecord } from "../src/host-status.ts";

// Every value these readers take from the host is cut to the module's own bound and marked with three dots, so this is the length of a value at that bound.
const BOUNDED_TEXT_LENGTH = 303;

describe("parseHostState", () => {
	test("reads phase, bootstrap step, ready, error, and models", () => {
		const state = parseHostState(
			JSON.stringify({
				host: { phase: "ready", bootstrap_step: "ready", ready: true, error: null },
				models: [{ name: "tela", running: true, health: "ok" }],
			}),
		);
		expect(state.ready).toBe(true);
		expect(state.phase).toBe("ready");
		expect(state.step).toBe("ready");
		expect(state.models[0]?.health).toBe("ok");
	});

	test("reads the bootstrap step a failed host reported", () => {
		const state = parseHostState(
			JSON.stringify({
				host: { phase: "failed", bootstrap_step: "pull-image", error: "image pull failed: unauthorized" },
			}),
		);
		expect(state.phase).toBe("failed");
		expect(state.step).toBe("pull-image");
		expect(state.error).toBe("image pull failed: unauthorized");
	});

	// The status document's step reaches the control plane log and its error becomes lastError, which every signed-in member reads, so both are bounded the way the state record's own text is.
	test("caps the step and the error the status document reports", () => {
		const long = "s".repeat(400);
		const state = parseHostState(
			JSON.stringify({ host: { phase: "failed", bootstrap_step: long, error: long } }),
		);
		expect(state.step?.length).toBe(BOUNDED_TEXT_LENGTH);
		expect(state.error?.length).toBe(BOUNDED_TEXT_LENGTH);
		expect(state.step?.endsWith("...")).toBe(true);
		expect(state.error?.endsWith("...")).toBe(true);
	});

	test("reports no bootstrap step when the host status omits or mistypes it", () => {
		expect(parseHostState("{}").step).toBeNull();
		expect(parseHostState(JSON.stringify({ host: { bootstrap_step: 7 } })).step).toBeNull();
	});

	test("reports malformed JSON as a host status error the readers can classify", () => {
		expect(() => parseHostState("<not json>")).toThrow(HostStatusError);
	});

	test("reads the models array as the one owner of the status document", () => {
		expect(parseHostState("[]").models).toEqual([]);
		expect(parseHostState('{"models": 5}').models).toEqual([]);
		expect(parseHostState("{}").models).toEqual([]);
	});

	test("skips malformed model entries and normalizes the fields the status view reports", () => {
		const state = parseHostState(
			JSON.stringify({
				models: [
					null,
					5,
					{ name: 7 },
					{ name: "tela", health: "weird" },
					{
						name: "tela",
						container: "tela-engine",
						port: 8765,
						running: true,
						health: "ok",
						vram_used_mb: 81920,
						vram_used_gb: 80,
					},
				],
			}),
		);
		expect(state.models).toEqual([
			{
				name: "tela",
				container: "tela",
				port: 0,
				running: false,
				health: "down",
				vramUsedMb: 0,
				vramUsedGb: 0,
			},
			{
				name: "tela",
				container: "tela-engine",
				port: 8765,
				running: true,
				health: "ok",
				vramUsedMb: 81920,
				vramUsedGb: 80,
			},
		]);
	});

	test("ignores wrongly typed host and model fields", () => {
		const state = parseHostState(
			JSON.stringify({ host: { phase: 7, ready: "yes" }, models: [null, { name: 5 }, "x"] }),
		);
		expect(state.phase).toBe("unknown");
		expect(state.ready).toBe(false);
		expect(state.models).toEqual([]);
	});
});

// The message a bounded read reports is the only place the bounded excerpt shows, so the case reads it off the thrown error rather than asserting its wording.
function failureOf(parse: () => unknown): unknown {
	try {
		parse();
	} catch (error) {
		return error;
	}
	throw new Error("expected the read to fail");
}

describe("parseHostStateRecord", () => {
	function record(overrides: Record<string, string> = {}): string {
		const fields: Record<string, string> = {
			state: "present",
			phase: "awaiting-payload",
			ready: "false",
			step: "awaiting-payload",
			error: "",
			archive: "present",
			secrets: "present",
			...overrides,
		};
		return Object.entries(fields)
			.map(([name, value]) => `${name}=${value}`)
			.join("\n");
	}

	test("reads the phase, ready flag, step, error, and delivered files of a record", () => {
		expect(
			parseHostStateRecord(record({ phase: "ready", ready: "true", step: "ready", archive: "missing" })),
		).toEqual({
			phase: "ready",
			ready: true,
			step: "ready",
			error: null,
			archivePresent: false,
			secretsPresent: true,
		});
		expect(parseHostStateRecord(record({ phase: "failed", error: "image pull failed: unauthorized" }))?.error).toBe(
			"image pull failed: unauthorized",
		);
	});

	test("answers null for an instance that holds no state record", () => {
		expect(parseHostStateRecord("state=missing\n")).toBeNull();
	});

	// A record that is present but could not be sourced is its own reading: taking it for an absent one would report the instance as holding nothing and push its payload again.
	test("fails a record it cannot read rather than answering that the instance holds none", () => {
		expect(() => parseHostStateRecord("state=unreadable\n")).toThrow(HostStatusError);
	});

	test("caps the error text that reaches the record", () => {
		const long = "e".repeat(400);
		const parsed = parseHostStateRecord(record({ phase: "failed", error: long }));
		expect(parsed?.error?.length).toBe(BOUNDED_TEXT_LENGTH);
		expect(parsed?.error?.endsWith("...")).toBe(true);
	});

	// The step becomes the abandon reason the watchdog settles the record with and an unreadable line becomes a log line on every tick, so the record's own text is bounded wherever the parser turns it into a message.
	test("caps the step and the unreadable line that reach a message", () => {
		const long = "s".repeat(400);
		const parsed = parseHostStateRecord(record({ phase: "failed", step: long }));
		expect(parsed?.step.length).toBe(BOUNDED_TEXT_LENGTH);
		expect(parsed?.step.endsWith("...")).toBe(true);
		const reported = failureOf(() => parseHostStateRecord(long));
		if (!(reported instanceof Error)) throw new Error(`expected an Error, got ${String(reported)}`);
		expect(reported).toBeInstanceOf(HostStatusError);
		expect(reported.message).not.toContain(long);
	});

	// A phase or line the probe never prints is a defect in the probe or a record the host wrote in a vocabulary this build does not read, so it fails the read instead of being taken for a state the reconcile acts on.
	test("fails a read whose phase it does not know or whose lines it cannot bind", () => {
		expect(() => parseHostStateRecord(record({ phase: "draining-somewhere" }))).toThrow(HostStatusError);
		expect(() => parseHostStateRecord("ready")).toThrow(HostStatusError);
		expect(() => parseHostStateRecord("phase=ready\n")).toThrow(HostStatusError);
		expect(() => parseHostStateRecord(record({ ready: "yes" }))).toThrow(HostStatusError);
	});

	// The two delivered files are what tells a ready instance that lost them from one that still holds them, so a reading without them is a probe defect rather than a state to act on.
	test("fails a read that reports neither delivered file", () => {
		expect(() => parseHostStateRecord(record({ archive: "gone" }))).toThrow(HostStatusError);
		const withoutSecrets = record()
			.split("\n")
			.filter((line) => !line.startsWith("secrets="))
			.join("\n");
		expect(() => parseHostStateRecord(withoutSecrets)).toThrow(HostStatusError);
	});
});
