import { describe, expect, test } from "bun:test";
import { HostStatusError, parseHostState } from "../src/host-status.ts";

describe("parseHostState", () => {
	test("reads phase, ready, error, and models", () => {
		const state = parseHostState(
			JSON.stringify({
				host: { phase: "ready", ready: true, error: null },
				models: [{ name: "tela", running: true, health: "ok" }],
			}),
		);
		expect(state.ready).toBe(true);
		expect(state.phase).toBe("ready");
		expect(state.models[0]?.health).toBe("ok");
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
