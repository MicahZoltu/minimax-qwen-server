import { describe, expect, test } from "bun:test";
import { MAX_TELA_BODY_BYTES, MAX_TELA_INPUT_BYTES, MAX_TELA_MEDIA_TYPE_CHARS, MAX_TELA_REQUEST_PARAMS_BYTES } from "../src/constants.ts";
import { MAX_STAGED_INPUTS, MAX_TELA_REQUEST_PARAMS_DEPTH, parseTelaRequest, targetTakesList } from "../src/tela-request.ts";

const PNG_BYTES = new Uint8Array([137, 80, 78, 71]);
const PNG_URI = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
const JPEG_URI = `data:image/jpeg;base64,${Buffer.from([255, 216, 255]).toString("base64")}`;
const WAV_URI = `data:audio/wav;base64,${Buffer.from("RIFF").toString("base64")}`;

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
		expect(parsed.inputs.map((entry) => entry.position)).toEqual([null, 0, 1]);
		expect(parsed.inputs[0]?.mime).toBe("image/png");
		expect(parsed.inputs[0]?.bytes).toEqual(PNG_BYTES);
		expect(parsed.inputs[1]?.mime).toBe("image/jpeg");
	});

	test("stages an audio/wav data URI like any other", () => {
		const parsed = parseTelaRequest({ refs: [WAV_URI] });

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.inputs).toHaveLength(1);
		expect(parsed.inputs[0]?.mime).toBe("audio/wav");
		expect(parsed.inputs[0]?.position).toBe(0);
		expect(parsed.inputs[0]?.bytes).toEqual(new TextEncoder().encode("RIFF"));
		expect(parsed.request.refs).toBeUndefined();
	});

	test("keeps the media type parameters when staging a data URI", () => {
		const uri = `data:text/plain;charset=utf-8;base64,${Buffer.from("hi").toString("base64")}`;
		const parsed = parseTelaRequest({ prompt: "x", first_frame: uri });

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.inputs[0]?.mime).toBe("text/plain;charset=utf-8");
	});

	test("caps the media-type section a data URI may stage", () => {
		const payload = Buffer.from(PNG_BYTES).toString("base64");
		const fits = `image/png;${"a".repeat(MAX_TELA_MEDIA_TYPE_CHARS - "image/png;".length - ";base64".length)};base64`;
		expect(fits.length).toBe(MAX_TELA_MEDIA_TYPE_CHARS);
		const staged = parseTelaRequest({ prompt: "x", first_frame: `data:${fits},${payload}` });
		if (staged.kind !== "ok") throw new Error(`expected a valid request, got ${staged.message}`);
		expect(staged.inputs).toHaveLength(1);
		expect(staged.inputs[0]?.mime.length).toBe(MAX_TELA_MEDIA_TYPE_CHARS - ";base64".length);

		const overCap = `${fits}a`;
		const passed = parseTelaRequest({ prompt: "x", first_frame: `data:${overCap},${payload}` });
		if (passed.kind !== "ok") throw new Error(`expected a valid request, got ${passed.message}`);
		expect(passed.inputs).toEqual([]);
		expect(passed.request.first_frame).toBe(`data:${overCap},${payload}`);
	});

	test("leaves a data URI whose media-type section carries a control character unstaged", () => {
		const payload = Buffer.from(PNG_BYTES).toString("base64");
		const uris = [
			`data:image/png;charset=ut\nf-8;base64,${payload}`,
			`data:image/png\u0000;base64,${payload}`,
		];
		for (const uri of uris) {
			const parsed = parseTelaRequest({ prompt: "x", first_frame: uri });
			if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
			expect(parsed.inputs).toEqual([]);
			expect(parsed.request.first_frame).toBe(uri);
		}
	});

	test("accepts a data URI whose base64 payload carries whitespace", () => {
		const payload = Buffer.from([1, 2, 3]).toString("base64");
		const uri = `data:image/png;base64,${payload.slice(0, 2)}\n${payload.slice(2)}`;
		const parsed = parseTelaRequest({ prompt: "x", first_frame: uri });
		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.inputs[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
	});

	test("leaves a value that is not a stageable data URI in the request untouched", () => {
		const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
			[{ prompt: "x", first_frame: "not-a-data-uri" }, { prompt: "x", first_frame: "not-a-data-uri" }],
			[{ prompt: "x", first_frame: "data:image/png,AAAA" }, { prompt: "x", first_frame: "data:image/png,AAAA" }],
			[{ prompt: "x", first_frame: "data:image/png;base64,***" }, { prompt: "x", first_frame: "data:image/png;base64,***" }],
			[{ prompt: "x", refs: "https://example/x.png" }, { prompt: "x", refs: "https://example/x.png" }],
			[{ prompt: "x", refs: [] }, { prompt: "x", refs: [] }],
		];
		for (const [body, expected] of cases) {
			const parsed = parseTelaRequest(body);
			if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
			expect(parsed.request).toEqual(expected);
			expect(parsed.inputs).toEqual([]);
		}
	});

	test("stages only the data URI entries of a mixed refs array and keeps pass-through entries in order", () => {
		const body = { prompt: "x", refs: ["https://example/x.png", PNG_URI, { a: 1 }] };
		const parsed = parseTelaRequest(body);

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual({ prompt: "x", refs: ["https://example/x.png", { a: 1 }] });
		expect(parsed.inputs).toHaveLength(1);
		expect(parsed.inputs[0]?.target).toBe("refs");
		expect(parsed.inputs[0]?.position).toBe(1);
		expect(parsed.inputs[0]?.bytes).toEqual(PNG_BYTES);
	});

	test("leaves an array in a single-value target untouched instead of staging it with a position", () => {
		const body = { prompt: "x", first_frame: [PNG_URI], last_frame: [PNG_URI, "https://example/x.png"] };
		const parsed = parseTelaRequest(body);

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual(body);
		expect(parsed.inputs).toEqual([]);
	});

	test("stages a bare data URI string in refs with a null position that restores it as a string", () => {
		const parsed = parseTelaRequest({ prompt: "x", refs: PNG_URI });

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.request).toEqual({ prompt: "x" });
		expect(parsed.inputs).toHaveLength(1);
		expect(parsed.inputs[0]?.target).toBe("refs");
		expect(parsed.inputs[0]?.position).toBeNull();
	});

	test("accepts a request with no prompt and fractional or non-string render fields verbatim", () => {
		const bodies = [
			{ width: 12.5, seed: 1.5 },
			{ prompt: 42, seed: "abc", frames: 1.5 },
		];
		for (const body of bodies) {
			const parsed = parseTelaRequest(body);
			if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
			expect(parsed.request).toEqual(body);
			expect(parsed.inputs).toEqual([]);
		}
	});

	test("caps how many staged inputs one request may carry", () => {
		const refs = Array.from({ length: MAX_STAGED_INPUTS }, () => PNG_URI);
		const atCap = parseTelaRequest({ prompt: "x", refs });
		if (atCap.kind !== "ok") throw new Error(`expected a valid request, got ${atCap.message}`);
		expect(atCap.inputs).toHaveLength(MAX_STAGED_INPUTS);

		const overCap = parseTelaRequest({ prompt: "x", refs: [...refs, PNG_URI] });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overCap.param).toBe(`refs[${MAX_STAGED_INPUTS}]`);
		expect(overCap.message).toContain(String(MAX_STAGED_INPUTS));

		const framesCount: Record<string, unknown> = {
			prompt: "x",
			first_frame: PNG_URI,
			last_frame: PNG_URI,
			refs: Array.from({ length: MAX_STAGED_INPUTS - 1 }, () => PNG_URI),
		};
		const overFrames = parseTelaRequest(framesCount);
		if (overFrames.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overFrames.param).toBe(`refs[${MAX_STAGED_INPUTS - 2}]`);
	});

	test("does not count pass-through refs against the staged-input bound", () => {
		const passThrough = Array.from({ length: MAX_STAGED_INPUTS * 2 }, (_entry, index) => `https://example/${index}.png`);
		const refs = [...Array.from({ length: MAX_STAGED_INPUTS }, () => PNG_URI), ...passThrough];
		const parsed = parseTelaRequest({ prompt: "x", refs });

		if (parsed.kind !== "ok") throw new Error(`expected a valid request, got ${parsed.message}`);
		expect(parsed.inputs).toHaveLength(MAX_STAGED_INPUTS);
		expect(parsed.request.refs).toEqual(passThrough);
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

	test("refuses a large pass-through field without serializing the whole request", () => {
		let serialized = false;
		const probe = {
			toJSON: () => {
				serialized = true;
				return "x";
			},
		};

		const overCap = parseTelaRequest({ prompt: "x", note: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES), probe });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		// The size is refused from the lengths the request already holds, so the serialized copy the exact measurement would build is never made.
		expect(serialized).toBe(false);

		const fits = parseTelaRequest({ prompt: "x", probe });
		if (fits.kind !== "ok") throw new Error(`expected a valid request, got ${fits.message}`);
		expect(serialized).toBe(true);
	});

	test("refuses a large field nested in an object without serializing the whole request", () => {
		let serialized = false;
		const probe = {
			toJSON: () => {
				serialized = true;
				return "x";
			},
		};

		const overCap = parseTelaRequest({ prompt: "x", note: { pad: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES) }, probe });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overCap.param).toBeNull();
		expect(overCap.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
		// The size is refused from the lengths the nested object already holds, so the serialized copy the exact measurement would build is never made.
		expect(serialized).toBe(false);

		const fits = parseTelaRequest({ prompt: "x", note: { pad: "a" }, probe });
		if (fits.kind !== "ok") throw new Error(`expected a valid request, got ${fits.message}`);
		expect(serialized).toBe(true);
	});

	test("refuses an over-cap pass-through array of primitives without serializing the whole request", () => {
		let serialized = false;
		const probe = {
			toJSON: () => {
				serialized = true;
				return "x";
			},
		};

		// A pass-through array of numbers carries no string length to count, so the refusal comes from the punctuation and one byte per number rather than from the serialized copy.
		const numbers = Array.from({ length: MAX_TELA_REQUEST_PARAMS_BYTES }, () => 0);
		const overCap = parseTelaRequest({ prompt: "x", n: numbers, probe });
		if (overCap.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(overCap.param).toBeNull();
		expect(overCap.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
		expect(serialized).toBe(false);

		const fits = parseTelaRequest({ prompt: "x", n: [0, 0, 0], probe });
		if (fits.kind !== "ok") throw new Error(`expected a valid request, got ${fits.message}`);
		expect(serialized).toBe(true);

		// The bound only under-counts, so a request carrying numbers at the cap itself is still accepted by the exact measurement.
		const emptySize = Buffer.byteLength(JSON.stringify({ prompt: "x", n: [0, 0, 0], pad: "" }), "utf8");
		const atCap = { prompt: "x", n: [0, 0, 0], pad: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES - emptySize) };
		expect(Buffer.byteLength(JSON.stringify(atCap), "utf8")).toBe(MAX_TELA_REQUEST_PARAMS_BYTES);
		const accepted = parseTelaRequest(atCap);
		if (accepted.kind !== "ok") throw new Error(`expected a valid request, got ${accepted.message}`);
		expect(accepted.request).toEqual(atCap);
	});

	test("refuses an over-cap array without walking its entries", () => {
		// A body like {"x":[0,0,0,...]} carries tens of millions of entries well inside the body cap, so an over-cap array is refused on its length before any of its entries is read or pushed.
		const huge: unknown[] = [];
		huge.length = MAX_TELA_REQUEST_PARAMS_BYTES * 100;
		Object.defineProperty(huge, 3, {
			get() {
				throw new Error("the walk read an entry of an over-cap array");
			},
		});
		const refused = parseTelaRequest({ prompt: "x", n: huge });
		if (refused.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(refused.param).toBeNull();
		expect(refused.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
	});

	test("refuses an over-cap object without reading its members", () => {
		// A body like {"k0":0,"k1":0,...} carries tens of millions of own keys well inside the body cap, so an over-cap object is refused while its keys are walked, without the key/value pair array Object.entries would build for it and without reading a member past the cap.
		const huge: Record<string, unknown> = {};
		for (let index = 0; index < 100_000; index += 1) huge[`k${index}`] = 0;
		Object.defineProperty(huge, "zzz-last", {
			enumerable: true,
			get() {
				throw new Error("the walk read a member of an over-cap object");
			},
		});
		const refused = parseTelaRequest({ prompt: "x", note: huge });
		if (refused.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(refused.param).toBeNull();
		expect(refused.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
	});

	test("accepts exactly what the exact serialized measurement accepts", () => {
		const shapes: Array<(pad: string) => Record<string, unknown>> = [
			(pad) => ({ prompt: "x", note: pad }),
			(pad) => ({ prompt: "x", refs: ["https://example/x.png", pad] }),
			(pad) => ({ prompt: "x", note: { pad } }),
		];
		for (const shape of shapes) {
			const empty = Buffer.byteLength(JSON.stringify(shape("")), "utf8");
			const atCap = shape("a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES - empty));
			expect(Buffer.byteLength(JSON.stringify(atCap), "utf8")).toBe(MAX_TELA_REQUEST_PARAMS_BYTES);
			const accepted = parseTelaRequest(atCap);
			if (accepted.kind !== "ok") throw new Error(`expected a valid request, got ${accepted.message}`);
			expect(accepted.request).toEqual(atCap);

			const overCap = shape("a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES - empty + 1));
			expect(Buffer.byteLength(JSON.stringify(overCap), "utf8")).toBe(MAX_TELA_REQUEST_PARAMS_BYTES + 1);
			const refused = parseTelaRequest(overCap);
			if (refused.kind !== "invalid") throw new Error("expected the request to be rejected");
			expect(refused.param).toBeNull();
			expect(refused.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
		}
	});

	test("refuses a multi-byte pass-through field the length bound lets through", () => {
		// A character outside ASCII is one UTF-16 unit but more than one byte of serialized JSON, so the exact measurement still refuses what the length bound passes.
		const refused = parseTelaRequest({ prompt: "x", note: "é".repeat(MAX_TELA_REQUEST_PARAMS_BYTES - 100) });
		if (refused.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(refused.param).toBeNull();
		expect(refused.message).toContain(`${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`);
	});

	test("refuses a request whose pass-through params are nested too deeply to store", () => {
		let serialized = false;
		const probe = {
			toJSON: () => {
				serialized = true;
				return "x";
			},
		};
		let nested: unknown = 1;
		for (let level = 0; level < 100_000; level += 1) {
			nested = [nested];
		}
		const parsed = parseTelaRequest({ prompt: "x", note: nested, probe });
		if (parsed.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(parsed.param).toBeNull();
		expect(parsed.message).toBe("request params are nested too deeply to store");
		// The depth the walk counts refuses the request, so the serialization that would recurse over the value never runs and no RangeError is thrown.
		expect(serialized).toBe(false);
	});

	test("accepts nesting at its depth bound and refuses the level past it", () => {
		const nest = (depths: number): unknown => {
			let value: unknown = 1;
			for (let level = 0; level < depths; level += 1) value = [value];
			return value;
		};
		const atBound = nest(MAX_TELA_REQUEST_PARAMS_DEPTH);
		const accepted = parseTelaRequest({ prompt: "x", note: atBound });
		if (accepted.kind !== "ok") throw new Error(`expected a valid request, got ${accepted.message}`);
		expect(accepted.request).toEqual({ prompt: "x", note: atBound });

		const refused = parseTelaRequest({ prompt: "x", note: nest(MAX_TELA_REQUEST_PARAMS_DEPTH + 1) });
		if (refused.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(refused.param).toBeNull();
		expect(refused.message).toBe("request params are nested too deeply to store");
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
		expect(pair.message).toBe(`refs[0] exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`);

		// An input that overruns the whole allowance by itself names the same cap.
		const overPayloadChars = Math.ceil((MAX_TELA_INPUT_BYTES + 1) / 3) * 4;
		const over = parseTelaRequest({
			prompt: "x",
			first_frame: `data:image/png;base64,${"A".repeat(overPayloadChars)}`,
		});
		if (over.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(over.param).toBe("first_frame");
		expect(over.message).toBe(`first_frame exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`);
	});

	test("names the media cap when the first input leaves under a whole MiB", () => {
		// A first input decoding to one byte under the budget leaves a remainder no whole-MiB figure can state.
		const payloadChars = ((MAX_TELA_INPUT_BYTES - 1) / 3) * 4;
		const nearFull = `data:image/png;base64,${"A".repeat(payloadChars)}`;
		const parsed = parseTelaRequest({ prompt: "x", first_frame: nearFull, refs: [PNG_URI] });
		if (parsed.kind !== "invalid") throw new Error("expected the request to be rejected");
		expect(parsed.param).toBe("refs[0]");
		expect(parsed.message).toBe(`refs[0] exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`);
	});

	test("keeps media at the decoded-input cap inside the body cap once base64 encoded", () => {
		const encodedMediaBytes = Math.ceil(MAX_TELA_INPUT_BYTES / 3) * 4;
		expect(encodedMediaBytes).toBeLessThan(MAX_TELA_BODY_BYTES);
		expect(MAX_TELA_BODY_BYTES - encodedMediaBytes).toBeGreaterThan(MAX_TELA_REQUEST_PARAMS_BYTES);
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

	test("keeps a request without staged inputs intact", () => {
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
