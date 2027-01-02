import { describe, expect, test } from "bun:test";
import { createCredentialTester } from "../src/credentials.ts";
import type { CredentialFailure } from "../src/types.ts";

const MASSED_FAILURES: CredentialFailure[] = [{ key: "token", check: "token", detail: "Massed rejected the token" }];
const HUGGING_FACE_FAILURES: CredentialFailure[] = [
	{
		key: "models:Comfy-Org/MiniMax-H3",
		check: "models",
		detail: "Hugging Face refused the token access to Comfy-Org/MiniMax-H3",
	},
];

describe("credential tester", () => {
	// Each testable secret goes to the vendor that issues it and to no other: the two secrets reach two different vendors, so a wrong routing would hand a candidate credential to a vendor it does not belong to, and the switch is exhaustive over the names the type carries.
	test("sends each testable secret to its own vendor", async () => {
		const tested: Array<{ vendor: string; value: string }> = [];
		const tester = createCredentialTester({
			massedToken: async (value) => {
				tested.push({ vendor: "massed", value });
				return MASSED_FAILURES;
			},
			hfToken: async (value) => {
				tested.push({ vendor: "hugging-face", value });
				return HUGGING_FACE_FAILURES;
			},
		});

		expect(await tester.test("massedToken", "user_uuid.api_key")).toEqual(MASSED_FAILURES);
		expect(await tester.test("hfToken", "hf_candidate")).toEqual(HUGGING_FACE_FAILURES);

		expect(tested).toEqual([
			{ vendor: "massed", value: "user_uuid.api_key" },
			{ vendor: "hugging-face", value: "hf_candidate" },
		]);
	});
});
