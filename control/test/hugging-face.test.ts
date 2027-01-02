import { describe, expect, test } from "bun:test";
import {
	checkHuggingFaceToken,
	createHuggingFaceProbe,
	huggingFaceRepositoryChecks,
	type HuggingFaceProbe,
	type HuggingFaceRepositoryCheck,
	type VendorAnswer,
} from "../src/hugging-face.ts";
import { defineFetch, toRequest } from "./fakes.ts";

const CREDENTIAL = "hf_candidate_token";

const REPOSITORIES: HuggingFaceRepositoryCheck[] = [
	{ check: "models", repository: "ideogram-ai/Ideogram-4.6-dev-Comfy" },
	{ check: "models", repository: "Comfy-Org/MiniMax-H3" },
];

const answered = (status: number): VendorAnswer => ({ kind: "answered", status });

interface ProbeScript {
	whoami: VendorAnswer;
	repositories?: Record<string, VendorAnswer>;
}

function probe(script: ProbeScript): HuggingFaceProbe & { reads: string[] } {
	const reads: string[] = [];
	return {
		reads,
		whoami: async () => {
			reads.push("whoami");
			return script.whoami;
		},
		repository: async (_token, repository) => {
			reads.push(repository);
			return script.repositories?.[repository] ?? answered(200);
		},
	};
}

describe("hugging face candidate token check", () => {
	test("passes a token the vendor knows and every repository answers for", async () => {
		const dependencies = probe({ whoami: answered(200) });

		expect(await checkHuggingFaceToken({ probe: dependencies }, CREDENTIAL, REPOSITORIES)).toEqual([]);
		expect(dependencies.reads).toEqual([
			"whoami",
			"ideogram-ai/Ideogram-4.6-dev-Comfy",
			"Comfy-Org/MiniMax-H3",
		]);
	});

	test("reports an invalid token without reading any repository", async () => {
		const dependencies = probe({ whoami: answered(401) });

		const failures = await checkHuggingFaceToken({ probe: dependencies }, CREDENTIAL, REPOSITORIES);

		expect(dependencies.reads).toEqual(["whoami"]);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.check).toBe("token");
		expect(failures[0]?.detail).toContain("rejected the token");
	});

	test("separates a token the vendor refuses from a token lacking access to a repository", async () => {
		const invalid = await checkHuggingFaceToken({ probe: probe({ whoami: answered(401) }) }, CREDENTIAL, REPOSITORIES);
		const lackingAccess = await checkHuggingFaceToken(
			{
				probe: probe({
					whoami: answered(200),
					repositories: { "Comfy-Org/MiniMax-H3": answered(403) },
				}),
			},
			CREDENTIAL,
			REPOSITORIES,
		);

		expect(invalid).toHaveLength(1);
		expect(lackingAccess).toHaveLength(1);
		expect(lackingAccess[0]?.check).toBe("models");
		expect(lackingAccess[0]?.detail).toContain("Comfy-Org/MiniMax-H3");
		expect(lackingAccess[0]?.detail).not.toBe(invalid[0]?.detail);
		expect(lackingAccess[0]?.detail).not.toContain("rejected the token");
	});

	test("reports each repository the token cannot reach as its own row under the check that named it", async () => {
		const failures = await checkHuggingFaceToken(
			{
				probe: probe({
					whoami: answered(200),
					repositories: {
						"ideogram-ai/Ideogram-4.6-dev-Comfy": answered(404),
						"Comfy-Org/MiniMax-H3": answered(403),
					},
				}),
			},
			CREDENTIAL,
			[...REPOSITORIES, { check: "lora", repository: "operator/style-lora" }],
		);

		expect(failures.map((failure) => failure.check)).toEqual(["models", "models"]);
		expect(failures[0]?.detail).toContain("ideogram-ai/Ideogram-4.6-dev-Comfy");
		expect(failures[0]?.detail).toContain("no repository");
		expect(failures[1]?.detail).toContain("Comfy-Org/MiniMax-H3");
		expect(failures[1]?.detail).toContain("access");
	});

	test("names a read that never answered rather than blaming the token", async () => {
		const failures = await checkHuggingFaceToken(
			{ probe: probe({ whoami: { kind: "failed", reason: "connect ETIMEDOUT" } }) },
			CREDENTIAL,
			REPOSITORIES,
		);

		expect(failures).toHaveLength(1);
		expect(failures[0]?.check).toBe("token");
		expect(failures[0]?.detail).toContain("could not run");
		expect(failures[0]?.detail).toContain("connect ETIMEDOUT");
	});

	test("names the token as rejected when the vendor answers a repository read with 401", async () => {
		const failures = await checkHuggingFaceToken(
			{ probe: probe({ whoami: answered(200), repositories: { "Comfy-Org/MiniMax-H3": answered(401) } }) },
			CREDENTIAL,
			REPOSITORIES,
		);

		expect(failures).toHaveLength(1);
		expect(failures[0]?.check).toBe("token");
		expect(failures[0]?.detail).toContain("rejected the token");
	});
});

describe("hugging face repositories a candidate token has to reach", () => {
	const models = ["ideogram-ai/Ideogram-4.6-dev-Comfy", "Comfy-Org/MiniMax-H3"];
	const loraLink = "https://huggingface.co/operator/style-lora/blob/main/loras/style.safetensors";

	test("checks the fixed model repositories and the operator's LoRA repository when a link is set", () => {
		expect(huggingFaceRepositoryChecks(models, null)).toEqual([
			{ check: "models", repository: "ideogram-ai/Ideogram-4.6-dev-Comfy" },
			{ check: "models", repository: "Comfy-Org/MiniMax-H3" },
		]);
		expect(huggingFaceRepositoryChecks(models, loraLink)).toEqual([
			{ check: "models", repository: "ideogram-ai/Ideogram-4.6-dev-Comfy" },
			{ check: "models", repository: "Comfy-Org/MiniMax-H3" },
			{ check: "lora", repository: "operator/style-lora" },
		]);
	});

	test("adds no second read for a LoRA link inside a repository the models already come from", () => {
		const insideModels = "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/style.safetensors";

		expect(huggingFaceRepositoryChecks(models, insideModels)).toEqual([
			{ check: "models", repository: "ideogram-ai/Ideogram-4.6-dev-Comfy" },
			{ check: "models", repository: "Comfy-Org/MiniMax-H3" },
		]);
	});
});

describe("hugging face token probe", () => {
	test("asks the vendor's own API with the token on the request's authorization header alone", async () => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const probeImplementation = createHuggingFaceProbe({
			fetch: defineFetch(async (input, init) => {
				const request = toRequest(input, init);
				calls.push({ url: request.url, authorization: request.headers.get("authorization") });
				return new Response("{}", { status: 200 });
			}),
			timeoutMs: 1000,
		});

		expect(await probeImplementation.whoami(CREDENTIAL)).toEqual({ kind: "answered", status: 200 });
		expect(await probeImplementation.repository(CREDENTIAL, "Comfy-Org/MiniMax-H3")).toEqual({
			kind: "answered",
			status: 200,
		});

		expect(calls).toEqual([
			{ url: "https://huggingface.co/api/whoami-v2", authorization: `Bearer ${CREDENTIAL}` },
			{ url: "https://huggingface.co/api/models/Comfy-Org/MiniMax-H3", authorization: `Bearer ${CREDENTIAL}` },
		]);
	});

	test("reports a read that could not be made without echoing the credential", async () => {
		const probeImplementation = createHuggingFaceProbe({
			fetch: defineFetch(async () => {
				throw new Error(`connect ECONNREFUSED with token=${CREDENTIAL}`);
			}),
			timeoutMs: 1000,
		});

		const answer = await probeImplementation.whoami(CREDENTIAL);

		expect(answer.kind).toBe("failed");
		expect(answer.kind === "failed" ? answer.reason : "").not.toContain(CREDENTIAL);
	});

	test("refuses a repository name that is not an owner and repository pair instead of splicing it into the address", async () => {
		let requests = 0;
		const probeImplementation = createHuggingFaceProbe({
			fetch: defineFetch(async () => {
				requests += 1;
				return new Response("{}", { status: 200 });
			}),
			timeoutMs: 1000,
		});

		await expect(probeImplementation.repository(CREDENTIAL, "Comfy-Org/MiniMax-H3/../other")).rejects.toThrow(
			"<owner>/<repository>",
		);
		expect(requests).toBe(0);
	});
});
