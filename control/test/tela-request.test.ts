import { describe, expect, test } from "bun:test";
import { MAX_TELA_INPUT_BYTES, MAX_TELA_REQUEST_PARAMS_BYTES } from "../src/constants.ts";
import { MAX_REQUEST_INPUTS, parseTelaRequest, targetTakesList } from "../src/tela-request.ts";

const PNG_URI = `data:image/png;base64,${Buffer.from([137, 80, 78, 71]).toString("base64")}`;
const JPEG_URI = `data:image/jpeg;base64,${Buffer.from([255, 216, 255]).toString("base64")}`;

describe("tela request parser", () => {
	test("lifts the media out of the request so the caller stages it instead of storing it", () => {
		const parsed = parseTelaRequest({
			prompt: "a fox in snow",
			width: 1280,
			seed: 7,
			first_frame: PNG_URI,
			refs: [JPEG_URI, PNG_URI],
		});

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual({ prompt: "a fox in snow", width: 1280, seed: 7 });
		expect(parsed.inputs.map((entry) => entry.target)).toEqual(["first_frame", "refs", "refs"]);
		expect(parsed.inputs.map((entry) => entry.index)).toEqual([0, 1, 2]);
		expect(parsed.inputs[0]?.mime).toBe("image/png");
		expect(parsed.inputs[0]?.bytes).toEqual(new Uint8Array([137, 80, 78, 71]));
		expect(parsed.inputs[1]?.mime).toBe("image/jpeg");
	});

	test("accepts a data URI whose base64 payload carries whitespace", () => {
		const payload = Buffer.from([1, 2, 3]).toString("base64");
		const uri = `data:image/png;base64,${payload.slice(0, 2)}\n${payload.slice(2)}`;
		const parsed = parseTelaRequest({ prompt: "x", first_frame: uri });
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.inputs[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
	});

	test("rejects a malformed request with the field that is wrong", () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{}, "prompt"],
			[{ prompt: "   " }, "prompt"],
			[{ prompt: 42 }, "prompt"],
			[{ prompt: "x", width: 12.5 }, "width"],
			[{ prompt: "x", first_frame: "not-a-data-uri" }, "first_frame"],
			[{ prompt: "x", first_frame: "data:image/png,AAAA" }, "first_frame"],
			[{ prompt: "x", first_frame: "data:image/tiff;base64,AAAA" }, "first_frame"],
			[{ prompt: "x", first_frame: "data:image/png;base64,***" }, "first_frame"],
			[{ prompt: "x", refs: "data:image/png;base64,AAAA" }, "refs"],
			[{ prompt: "x", refs: [PNG_URI, "data:image/png;base64,***"] }, "refs[1]"],
		];
		for (const [body, param] of cases) {
			const parsed = parseTelaRequest(body);
			if (parsed.kind !== "invalid") throw new Error(`expected ${param} to be rejected`);
			expect(parsed.param).toBe(param);
			expect(parsed.message.length).toBeGreaterThan(0);
		}
	});

	test("caps how many media inputs one request may carry", () => {
		const refs = Array.from({ length: MAX_REQUEST_INPUTS }, () => PNG_URI);
		const atCap = parseTelaRequest({ prompt: "x", refs });
		if (atCap.kind !== "ok") throw new Error(`expected a valid request, got ${atCap.message}`);
		expect(atCap.inputs).toHaveLength(MAX_REQUEST_INPUTS);

		const overCap = parseTelaRequest({ prompt: "x", refs: [...refs, PNG_URI] });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overCap.param).toBe(`refs[${MAX_REQUEST_INPUTS}]`);
		expect(overCap.message).toContain(String(MAX_REQUEST_INPUTS));

		const framesCount: Record<string, unknown> = {
			prompt: "x",
			first_frame: PNG_URI,
			last_frame: PNG_URI,
			refs: Array.from({ length: MAX_REQUEST_INPUTS - 1 }, () => PNG_URI),
		};
		const overFrames = parseTelaRequest(framesCount);
		if (overFrames.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overFrames.param).toBe(`refs[${MAX_REQUEST_INPUTS - 2}]`);
	});

	test("refuses a request whose stored params would exceed the params cap", () => {
		const atCap = parseTelaRequest({ prompt: "x", note: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES - 64) });
		if (atCap.kind !== "ok") throw new Error(`expected a valid request, got ${atCap.message}`);
		expect(typeof atCap.request.note).toBe("string");

		const overCap = parseTelaRequest({ prompt: "x", note: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES) });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overCap.param).toBeNull();
		expect(overCap.message).toContain(String(MAX_TELA_REQUEST_PARAMS_BYTES / 1024));
	});

	test("bounds the decoded media a single request may carry", () => {
		// Each input decodes to half the budget plus a byte, so one fits on its own and the pair exceeds the budget.
		const payloadChars = Math.ceil(MAX_TELA_INPUT_BYTES / 6) * 4;
		const decodedBytes = 3 * (payloadChars / 4);
		expect(decodedBytes).toBeLessThan(MAX_TELA_INPUT_BYTES);
		expect(decodedBytes * 2).toBeGreaterThan(MAX_TELA_INPUT_BYTES);
		const uri = `data:image/png;base64,${"A".repeat(payloadChars)}`;

		const single = parseTelaRequest({ prompt: "x", first_frame: uri });
		if (single.kind !== "ok") throw new Error(`expected a valid request, got ${single.message}`);
		expect(single.inputs[0]?.bytes.length).toBe(decodedBytes);

		const pair = parseTelaRequest({ prompt: "x", first_frame: uri, refs: [uri] });
		if (pair.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(pair.param).toBe("refs[0]");
		expect(pair.message).toBe("refs[0] exceeds the 64 MiB of decoded media a request may carry");

		// An input that overruns the whole allowance by itself names the same cap.
		const overPayloadChars = Math.ceil((MAX_TELA_INPUT_BYTES + 1) / 3) * 4;
		const over = parseTelaRequest({
			prompt: "x",
			first_frame: `data:image/png;base64,${"A".repeat(overPayloadChars)}`,
		});
		if (over.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(over.param).toBe("first_frame");
		expect(over.message).toBe("first_frame exceeds the 64 MiB of decoded media a request may carry");
	});

	test("names the media cap when the first input leaves under a whole MiB", () => {
		// A first input decoding to one byte under the budget leaves a remainder no whole-MiB figure can state.
		const payloadChars = ((MAX_TELA_INPUT_BYTES - 1) / 3) * 4;
		const nearFull = `data:image/png;base64,${"A".repeat(payloadChars)}`;
		const parsed = parseTelaRequest({ prompt: "x", first_frame: nearFull, refs: [PNG_URI] });
		if (parsed.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(parsed.param).toBe("refs[0]");
		expect(parsed.message).toBe("refs[0] exceeds the 64 MiB of decoded media a request may carry");
	});

	test("carries a long prompt and over-range render values into the request unchanged", () => {
		const body = {
			prompt: "x".repeat(40_000),
			width: 8192,
			height: 8,
			frames: 100_000,
			steps: 0,
			seed: 2 ** 31,
		};
		const parsed = parseTelaRequest(body);
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual(body);
	});

	test("refuses a numeric field that is not an integer", () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ prompt: "x", width: 12.5 }, "width"],
			[{ prompt: "x", seed: "abc" }, "seed"],
		];
		for (const [body, param] of cases) {
			const parsed = parseTelaRequest(body);
			if (parsed.kind !== "invalid") throw new Error(`expected ${param} to be rejected`);
			expect(parsed.param).toBe(param);
			expect(parsed.message).toBe(`${param} must be an integer`);
		}
	});

	test("refuses a prompt that is not a non-empty string", () => {
		for (const prompt of [42, null, "   "] as const) {
			const parsed = parseTelaRequest({ prompt });
			if (parsed.kind !== "invalid") throw new Error("expected the prompt to be rejected");
			expect(parsed.param).toBe("prompt");
			expect(parsed.message).toBe("prompt must be a non-empty string");
		}
	});

	test("keeps a request without media inputs intact", () => {
		const parsed = parseTelaRequest({ prompt: "only text" });
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual({ prompt: "only text" });
		expect(parsed.inputs).toEqual([]);
	});

	test("a frame target takes one image and refs takes a list", () => {
		expect(targetTakesList("first_frame")).toBe(false);
		expect(targetTakesList("last_frame")).toBe(false);
		expect(targetTakesList("refs")).toBe(true);
	});
});
