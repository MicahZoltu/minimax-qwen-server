import { describe, expect, test } from "bun:test";
import { HostStatusError, parseHostState, parseHostStateRecord } from "../src/host-status.ts";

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

	test("reports no bootstrap step when the host status omits or mistypes it", () => {
		expect(parseHostState("{}").step).toBeNull();
		expect(parseHostState(JSON.stringify({ host: { bootstrap_step: 7 } })).step).toBeNull();
	});

	test("throws on malformed JSON instead of silently reading an empty state", () => {
		expect(() => parseHostState("<not json>")).toThrow(/not valid JSON/);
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

describe("parseHostStateRecord", () => {
	function record(overrides: Record<string, string> = {}): string {
		const fields: Record<string, string> = {
			state: "present",
			phase: "awaiting-payload",
			ready: "false",
			step: "awaiting-payload",
			error: "",
			...overrides,
		};
		return Object.entries(fields)
			.map(([name, value]) => `${name}=${value}`)
			.join("\n");
	}

	test("reads the phase, ready flag, step, and error of a record", () => {
		expect(parseHostStateRecord(record({ phase: "ready", ready: "true", step: "ready" }))).toEqual({
			phase: "ready",
			ready: true,
			step: "ready",
			error: null,
		});
		expect(parseHostStateRecord(record({ phase: "failed", error: "image pull failed: unauthorized" }))?.error).toBe(
			"image pull failed: unauthorized",
		);
	});

	test("answers null for an instance that holds no state record", () => {
		expect(parseHostStateRecord("state=missing\n")).toBeNull();
	});

	test("caps the error text that reaches the record", () => {
		const long = "e".repeat(400);
		const parsed = parseHostStateRecord(record({ phase: "failed", error: long }));
		expect(parsed?.error?.length).toBe(303);
		expect(parsed?.error?.endsWith("...")).toBe(true);
	});

	// A phase or line the probe never prints is a defect in the probe or a record the host wrote in a vocabulary this build does not read, so it fails the read instead of being taken for a state the reconcile acts on.
	test("fails a read whose phase it does not know or whose lines it cannot bind", () => {
		expect(() => parseHostStateRecord(record({ phase: "draining-somewhere" }))).toThrow(HostStatusError);
		expect(() => parseHostStateRecord("ready")).toThrow(/unreadable line/);
		expect(() => parseHostStateRecord("phase=ready\n")).toThrow(/reported state nothing/);
		expect(() => parseHostStateRecord(record({ ready: "yes" }))).toThrow(/carries ready yes/);
	});
});
