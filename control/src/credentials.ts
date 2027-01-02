import type { CredentialFailure, CredentialTester } from "./types.ts";

// The vendor test each testable secret is put through before it is stored: the Massed token by the Massed vendor's own checks, and the Hugging Face token by the repository reads a launch downloads.
export interface CredentialTestDeps {
	massedToken(value: string): Promise<CredentialFailure[]>;
	hfToken(value: string): Promise<CredentialFailure[]>;
}

// Every testable secret names its own vendor test, and the switch is exhaustive over them: a name outside that set fails fast rather than falling through to the other vendor's test, because the two secrets reach two different vendors and a wrong routing would hand a candidate credential to a vendor it does not belong to.
export function createCredentialTester(deps: CredentialTestDeps): CredentialTester {
	return {
		test(name, value) {
			switch (name) {
				case "massedToken":
					return deps.massedToken(value);
				case "hfToken":
					return deps.hfToken(value);
				default: {
					const unreachable: never = name;
					throw new Error(`no vendor test is wired for the secret ${String(unreachable)}`);
				}
			}
		},
	};
}
