import { describe, expect, test } from "bun:test";
import { MAX_RETAINED_LOG_LINES, MAX_RETAINED_LOG_LINE_CHARS } from "../src/constants.ts";
import { createLogBuffer } from "../src/log-buffer.ts";

describe("LogBuffer", () => {
	test("starts empty and returns a copy of its retained lines", () => {
		const buffer = createLogBuffer();

		expect(buffer.lines()).toEqual([]);

		buffer.record("first");
		const copy = buffer.lines();
		copy.push("injected");
		expect(buffer.lines()).toEqual(["first"]);
	});

	test("keeps only the newest lines once the bound is exceeded", () => {
		const buffer = createLogBuffer();
		const total = MAX_RETAINED_LOG_LINES + 20;
		for (let index = 0; index < total; index += 1) buffer.record(`line-${index}`);

		const lines = buffer.lines();
		expect(lines).toHaveLength(MAX_RETAINED_LOG_LINES);
		expect(lines[0]).toBe(`line-${total - MAX_RETAINED_LOG_LINES}`);
		expect(lines[lines.length - 1]).toBe(`line-${total - 1}`);
	});

	test("returns retained lines in the order they were recorded", () => {
		const buffer = createLogBuffer();
		buffer.record("first");
		buffer.record("second");
		buffer.record("third");

		expect(buffer.lines()).toEqual(["first", "second", "third"]);
	});

	test("stores a line without its trailing line terminator", () => {
		const buffer = createLogBuffer();
		buffer.record("first\n");
		buffer.record("second\r\n");
		buffer.record("third\r");
		buffer.record("fourth");

		expect(buffer.lines()).toEqual(["first", "second", "third", "fourth"]);
	});

	test("strips the terminator before applying the per-line cap", () => {
		const buffer = createLogBuffer();
		const fitted = "x".repeat(MAX_RETAINED_LOG_LINE_CHARS - 1) + "\n";

		buffer.record(fitted);

		expect(buffer.lines()).toEqual(["x".repeat(MAX_RETAINED_LOG_LINE_CHARS - 1)]);
	});

	test("truncates a line longer than the per-line cap", () => {
		const buffer = createLogBuffer();
		const longLine = "x".repeat(MAX_RETAINED_LOG_LINE_CHARS + 100);

		buffer.record(longLine);

		expect(buffer.lines()).toEqual([longLine.slice(0, MAX_RETAINED_LOG_LINE_CHARS)]);
		expect(buffer.lines()[0]?.length).toBe(MAX_RETAINED_LOG_LINE_CHARS);
	});

	test("keeps each buffer instance isolated", () => {
		const first = createLogBuffer();
		const second = createLogBuffer();
		first.record("only-first");

		expect(second.lines()).toEqual([]);
	});
});
