export type JsonTextParseResult =
	| { readonly kind: "parsed"; readonly value: unknown }
	| { readonly kind: "not-json"; readonly description: string };

// JSON.parse is the runtime's only JSON reader and reports malformed input only by throwing, so this single boundary translates that failure into a typed result; any other exception is a programming error and propagates.
export function parseJsonText(text: string): JsonTextParseResult {
	try {
		return { kind: "parsed", value: JSON.parse(text) };
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof RangeError) {
			return { kind: "not-json", description: error.message };
		}
		throw error;
	}
}
