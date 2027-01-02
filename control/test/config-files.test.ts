import { describe, expect, test } from "bun:test";
import { createConfigDocument, type ConfigDocumentSpec } from "../src/config-files.ts";
import { makeConfigFiles } from "./fakes.ts";

interface Sample {
	name: string;
}

const PATH = "/control-test/data/config/sample.json";

function makeDocument(files = makeConfigFiles()) {
	const spec: ConfigDocumentSpec<Sample> = {
		path: PATH,
		label: "sample",
		seed: () => ({ name: "seeded" }),
		validate: (value) => {
			if (typeof value !== "object" || value === null || !("name" in value)) {
				throw new Error("sample.name is missing");
			}
			if (typeof value.name !== "string") throw new Error("sample.name must be a string");
			return { name: value.name };
		},
		serialize: (value) => `${JSON.stringify(value)}\n`,
	};
	return { document: createConfigDocument(spec, files), files };
}

describe("config document", () => {
	test("seeds an absent file and writes the seed through", () => {
		const { document, files } = makeDocument();

		expect(document.load()).toEqual({ name: "seeded" });
		expect(files.files.get(PATH)).toBe('{"name":"seeded"}\n');
	});

	test("loads a stored document through its validator", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, '{"name":"stored","extra":true}\n');
		const { document } = makeDocument(files);

		expect(document.load()).toEqual({ name: "stored" });
	});

	test("stops with the file named when the document is not valid JSON, leaving it untouched", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, "{not json");
		const { document } = makeDocument(files);

		expect(() => document.load()).toThrow(/sample at \/control-test\/data\/config\/sample\.json is not valid JSON/);
		expect(files.files.get(PATH)).toBe("{not json");
	});

	test("stops with the file and the fault named when the document fails validation, leaving it untouched", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, '{"name":7}');
		const { document } = makeDocument(files);

		expect(() => document.load()).toThrow(
			"sample at /control-test/data/config/sample.json is invalid: sample.name must be a string",
		);
		expect(files.files.get(PATH)).toBe('{"name":7}');
	});

	test("propagates a validator's own defect rather than reporting it as a bad document", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, '{"name":"x"}');
		const document = createConfigDocument<Sample>(
			{
				path: PATH,
				label: "sample",
				seed: () => ({ name: "seeded" }),
				validate: () => {
					throw new TypeError("validator is broken");
				},
				serialize: (value) => JSON.stringify(value),
			},
			files,
		);

		expect(() => document.load()).toThrow(TypeError);
	});

	test("replaces the whole document on save", () => {
		const files = makeConfigFiles();
		files.files.set(PATH, '{"name":"stored"}\n');
		const { document } = makeDocument(files);

		document.save({ name: "next" });

		expect(files.files.get(PATH)).toBe('{"name":"next"}\n');
	});
});
