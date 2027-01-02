import { redactText, scrubCredential } from "../redaction.ts";
import type { CredentialFailure } from "../types.ts";
import type { MassedHttp } from "./http.ts";
import {
	decodeAccountBilling,
	decodeSshKeys,
	decodeTokenValidation,
	isMassedError,
	isTokenValid,
	MassedAuthError,
	MassedPermissionError,
} from "./types.ts";

// A candidate token is a handful of vendor reads and nothing else, so each gets one attempt on this deadline rather than the retry budget a launch read carries: the operator is waiting on the save.
export const CANDIDATE_TOKEN_TIMEOUT_MS = 10_000;

// The reads a candidate account token is put through: the vendor's own validation, the SSH key listing a launch attaches from, and the account billing read the dashboard's Balance row depends on.
export interface CandidateTokenReads {
	tokenValidation(): Promise<{ valid: boolean; message: string | null }>;
	sshKeyListing(): Promise<void>;
	billing(): Promise<void>;
}

// What one read of a candidate token answered: the vendor's answer, the credential refused outright, the credential recognised without the permission the read needs, or no answer at all.
type CandidateRead<Value> =
	| { kind: "answered"; value: Value }
	| { kind: "token-rejected"; reason: string }
	| { kind: "permission-missing"; reason: string }
	| { kind: "failed"; reason: string };

type CandidateRefusal = Exclude<CandidateRead<never>, { kind: "answered" }>;

// The vendor client carrying the candidate credential in place of the stored one, which is the one place that credential reaches a request.
export function candidateTokenReads(http: MassedHttp): CandidateTokenReads {
	return {
		tokenValidation: async () => {
			const wire = await http.requestDecoded("POST", "/account/token/validation", decodeTokenValidation, {}, { retry: false });
			return { valid: isTokenValid(wire), message: wire.message ?? null };
		},
		sshKeyListing: async () => {
			await http.requestDecoded("GET", "/ssh-keys", decodeSshKeys, undefined, { retry: false });
		},
		billing: async () => {
			await http.requestDecoded("GET", "/account/billing", decodeAccountBilling, undefined, { retry: false });
		},
	};
}

// A candidate token passes only when the vendor accepts it and every check this deployment depends on answers: a token Massed rejects outright is one failure of its own, because the reads after it would each report the same rejection and bury the single fix the operator has, while a token Massed recognises with a permission missing reports the check that permission belongs to.
export async function checkMassedToken(reads: CandidateTokenReads, credential: string): Promise<CredentialFailure[]> {
	const validation = await readCandidate(reads.tokenValidation, credential);
	if (validation.kind === "failed") {
		return [{ key: "token", check: "token", detail: `Massed's token validation could not run: ${validation.reason}` }];
	}
	if (validation.kind !== "answered") {
		return [{ key: "token", check: "token", detail: withReason("Massed rejected the token", validation.reason) }];
	}
	if (!validation.value.valid) {
		const message = validation.value.message;
		const reason = message === null ? null : scrubCredential(redactText(message), credential);
		return [{ key: "token", check: "token", detail: withReason("Massed rejected the token", reason) }];
	}
	const failures: CredentialFailure[] = [];
	const sshKeyFailure = await checkPermission(reads.sshKeyListing, credential, {
		check: "ssh-key",
		operation: "SSH key listing",
		permission: "the API token needs permission to list the account's SSH keys",
	});
	if (sshKeyFailure !== null) failures.push(sshKeyFailure);
	const billingFailure = await checkPermission(reads.billing, credential, {
		check: "billing",
		operation: "account billing read",
		permission: `the API token needs the account's "View billing" permission`,
	});
	if (billingFailure !== null) failures.push(billingFailure);
	return failures;
}

interface PermissionCheck {
	// Each check is one row of the failure list, so its name is that row's identity too.
	check: string;
	// The vendor read named in the failure, phrased as the object of a sentence: `Massed refused the <operation>`.
	operation: string;
	// What the account has to grant for this read to answer.
	permission: string;
}

async function checkPermission(
	read: () => Promise<void>,
	credential: string,
	names: PermissionCheck,
): Promise<CredentialFailure | null> {
	const result = await readCandidate(read, credential);
	if (result.kind === "answered") return null;
	if (result.kind === "permission-missing") {
		return {
			key: names.check,
			check: names.check,
			detail: withReason(`Massed refused the ${names.operation}: ${names.permission}`, result.reason),
		};
	}
	if (result.kind === "token-rejected") {
		return {
			key: names.check,
			check: names.check,
			detail: withReason(`Massed refused the ${names.operation}: it rejected the token`, result.reason),
		};
	}
	return {
		key: names.check,
		check: names.check,
		detail: `Massed's ${names.operation} could not run: ${result.reason}`,
	};
}

async function readCandidate<Value>(read: () => Promise<Value>, credential: string): Promise<CandidateRead<Value>> {
	try {
		return { kind: "answered", value: await read() };
	} catch (error) {
		return candidateRefusal(error, credential);
	}
}

// This fold classifies exactly the vendor's own error classes, which is how Massed reports a token it does not recognise apart from one missing a permission; any other exception is a programming error and is rethrown rather than reported as a credential that failed its test.
function candidateRefusal(error: unknown, credential: string): CandidateRefusal {
	if (error instanceof MassedAuthError) return { kind: "token-rejected", reason: scrubbed(error.message, credential) };
	if (error instanceof MassedPermissionError) return { kind: "permission-missing", reason: scrubbed(error.message, credential) };
	if (isMassedError(error)) return { kind: "failed", reason: scrubbed(error.message, credential) };
	throw error;
}

// The vendor's own text reaches the dashboard, and the credential it refused is never repeated in it.
function scrubbed(text: string, credential: string): string {
	return scrubCredential(redactText(text), credential);
}

function withReason(summary: string, reason: string | null): string {
	if (reason === null || reason.length === 0) return summary;
	return `${summary} (${reason})`;
}
