import { discardBody } from "./bounded-body.ts";
import { errorMessage } from "./logger.ts";
import { redactText, scrubCredential } from "./redaction.ts";
import { parseHuggingFaceLoraLink } from "./settings.ts";
import type { CredentialFailure } from "./types.ts";

const HUGGING_FACE_API_URL = "https://huggingface.co/api";

// Each read a candidate token is put through gets one attempt on this deadline, so a slow or unavailable vendor ends the save's test instead of holding it open.
export const HUGGING_FACE_CHECK_TIMEOUT_MS = 10_000;

// What one Hugging Face read answered: the status the vendor replied with, or the reason no reply arrived.
export type VendorAnswer =
	| { kind: "answered"; status: number }
	| { kind: "failed"; reason: string };

// The two reads a candidate token is put through: the vendor's own answer about the credential, and its answer for each repository a launch downloads.
export interface HuggingFaceProbe {
	whoami(token: string): Promise<VendorAnswer>;
	repository(token: string, repository: string): Promise<VendorAnswer>;
}

// One repository a launch downloads, under the check name a failure of its read is reported as: the model repositories belong to the deployment and the LoRA repository is the operator's link.
export interface HuggingFaceRepositoryCheck {
	check: string;
	repository: string;
}

export interface HuggingFaceProbeOptions {
	fetch: typeof fetch;
	timeoutMs: number;
}

// The address and the deadline are closed over here, so these two reads are the only place a candidate token leaves the control plane, and it goes only to Hugging Face's own API.
export function createHuggingFaceProbe(options: HuggingFaceProbeOptions): HuggingFaceProbe {
	return {
		whoami: (token) => readHuggingFace(options, "whoami-v2", token),
		// The arrow is async so an unusable repository name fails as a rejected read rather than as a synchronous throw from a method typed to return a promise.
		repository: async (token, repository) => readHuggingFace(options, `models/${repositoryPath(repository)}`, token),
	};
}

// The repositories a launch downloads and a candidate token therefore has to reach: the fixed model repositories the host payload fetches, plus the operator's LoRA repository when a link is set.
export function huggingFaceRepositoryChecks(
	modelRepositories: readonly string[],
	loraUrl: string | null,
): HuggingFaceRepositoryCheck[] {
	const checks = modelRepositories.map((repository) => ({ check: "models", repository }));
	if (loraUrl === null) return checks;
	const link = parseHuggingFaceLoraLink(loraUrl);
	// The settings store validates a stored link before it serves it, so an unparsable one here is a defect rather than a link the operator typed.
	if (link.kind !== "ok") throw new Error(`settings.tela.loraUrl ${link.message}`);
	// A LoRA link naming a repository the models already come from adds no read: the failure of that repository is the one the models check already reports.
	if (checks.some((entry) => entry.repository === link.reference.repo)) return checks;
	return [...checks, { check: "lora", repository: link.reference.repo }];
}

// A candidate token passes only when Hugging Face knows it and reaches every repository the deployment downloads: a token the vendor rejects and one it recognises without access are two different failures, because only the second is fixed by granting access rather than pasting a different token.
// The repository reads are independent of one another and each carries its own deadline, so they run together rather than holding the operator's save open for the sum of them.
export async function checkHuggingFaceToken(
	dependencies: { probe: HuggingFaceProbe },
	credential: string,
	checks: readonly HuggingFaceRepositoryCheck[],
): Promise<CredentialFailure[]> {
	const tokenFailure = whoamiFailure(await dependencies.probe.whoami(credential));
	if (tokenFailure !== null) return [tokenFailure];
	const answers = await Promise.all(
		checks.map(async (entry) => ({
			entry,
			answer: await dependencies.probe.repository(credential, entry.repository),
		})),
	);
	const failures: CredentialFailure[] = [];
	for (const { entry, answer } of answers) {
		const failure = repositoryFailure(answer, entry);
		// Two repositories answering 401 both name the token rather than themselves, so a row that repeats an identity already reported is dropped: the dashboard keys its failure rows on that identity and would leave one of two identical rows standing.
		if (failure === null || failures.some((reported) => reported.key === failure.key)) continue;
		failures.push(failure);
	}
	return failures;
}

// A failure row is keyed by the thing that failed rather than by the check it belongs to, because one check reports a row per repository the token cannot reach.
const TOKEN_FAILURE_KEY = "token";

function tokenFailure(detail: string): CredentialFailure {
	return { key: TOKEN_FAILURE_KEY, check: "token", detail };
}

function repositoryFailureKey(entry: HuggingFaceRepositoryCheck): string {
	return `${entry.check}:${entry.repository}`;
}

// whoami-v2 answers 200 for a token the vendor knows and 401 or 403 for one it does not, so the status alone separates an invalid token from a read that never answered.
function whoamiFailure(answer: VendorAnswer): CredentialFailure | null {
	if (answer.kind === "failed") return tokenFailure(`Hugging Face's token check could not run: ${answer.reason}`);
	if (answer.status === 200) return null;
	if (answer.status === 401 || answer.status === 403) return tokenFailure("Hugging Face rejected the token");
	return tokenFailure(`Hugging Face answered the token check with HTTP ${answer.status}`);
}

// A repository read answers 200 for one the token reaches, 403 for one the account is gated out of, 401 for a token the vendor does not recognise, and 404 for a repository it does not hold or will not name to this token; each reads as its own reason, naming the repository it is about.
function repositoryFailure(answer: VendorAnswer, entry: HuggingFaceRepositoryCheck): CredentialFailure | null {
	const repository = entry.repository;
	const key = repositoryFailureKey(entry);
	if (answer.kind === "failed") {
		return { key, check: entry.check, detail: `the read of ${repository} could not run: ${answer.reason}` };
	}
	if (answer.status === 200) return null;
	if (answer.status === 401) return tokenFailure("Hugging Face rejected the token");
	if (answer.status === 403) {
		return { key, check: entry.check, detail: `Hugging Face refused the token access to ${repository}` };
	}
	if (answer.status === 404) {
		return { key, check: entry.check, detail: `Hugging Face reported no repository ${repository} for this token` };
	}
	return { key, check: entry.check, detail: `Hugging Face answered the read of ${repository} with HTTP ${answer.status}` };
}

// The engine client reports an unreachable vendor and an interrupted or timed-out fetch only by rejecting: an AbortError or TimeoutError for an interruption, a TypeError for a connection that could not be made. Any other exception is a programming error and propagates rather than reading as a vendor that never answered.
function isTransportFailure(error: unknown): boolean {
	if (error instanceof DOMException) return error.name === "AbortError" || error.name === "TimeoutError";
	return error instanceof TypeError;
}

// The candidate credential rides this request, so the check stays on Hugging Face's own API and a redirect is reported instead of followed, which would carry the credential to whatever host the vendor pointed at.
async function readHuggingFace(
	options: HuggingFaceProbeOptions,
	path: string,
	token: string,
): Promise<VendorAnswer> {
	try {
		const response = await options.fetch(`${HUGGING_FACE_API_URL}/${path}`, {
			method: "GET",
			headers: { accept: "application/json", authorization: `Bearer ${token}` },
			redirect: "manual",
			signal: AbortSignal.timeout(options.timeoutMs),
		});
		// The status alone carries the verdict, so the body is cancelled rather than read: nothing a vendor sends fills memory here, and the connection is released instead of left open.
		await discardBody(() => response.body?.cancel());
		if (response.status >= 300 && response.status < 400) {
			return {
				kind: "failed",
				reason: `Hugging Face answered HTTP ${response.status} and the token check does not follow a redirect`,
			};
		}
		return { kind: "answered", status: response.status };
	} catch (error) {
		if (!isTransportFailure(error)) throw error;
		// A platform message can echo the request it failed on, so the refusal text is scrubbed of the credential before it becomes a failure the dashboard shows.
		return { kind: "failed", reason: scrubCredential(redactText(errorMessage(error)), token) };
	}
}

// A repository name reaches a Hugging Face API path, so each of its two segments is encoded rather than spliced in as it arrived; anything that is not an <owner>/<repository> pair fails fast, because both sources of a name are validated before they reach here.
function repositoryPath(repository: string): string {
	const segments = repository.split("/");
	const owner = segments[0];
	const name = segments[1];
	if (segments.length !== 2 || owner === undefined || name === undefined || owner.length === 0 || name.length === 0) {
		throw new Error(`hugging face repository "${repository}" is not an <owner>/<repository> name`);
	}
	return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}
