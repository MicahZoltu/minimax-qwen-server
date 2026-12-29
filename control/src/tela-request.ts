import { MAX_TELA_INPUT_BYTES, MAX_TELA_REQUEST_PARAMS_BYTES } from "./constants.ts";

export const STAGED_INPUT_TARGETS = ["first_frame", "last_frame", "refs"] as const;

export type StagedInputTarget = (typeof STAGED_INPUT_TARGETS)[number];

// Every staged input becomes one file under the inputs root and one entry in the job row, and nothing else bounds that count, so the staged inputs of one request are capped; pass-through values in the same targets cost neither and are not counted.
export const MAX_STAGED_INPUTS = 64;

export interface StagedInputDraft {
	index: number;
	position: number | null;
	target: StagedInputTarget;
	mime: string;
	bytes: Uint8Array;
}

export type TelaRequestParse =
	| { kind: "ok"; request: Record<string, unknown>; inputs: StagedInputDraft[] }
	| { kind: "invalid"; param: string | null; message: string };

type DecodedUri =
	| { kind: "ok"; mime: string; bytes: Uint8Array }
	| { kind: "pass-through" }
	| { kind: "over-budget"; message: string };

function unreachableTarget(target: never): never {
	throw new Error(`unhandled tela input target: ${String(target)}`);
}

// refs carries a list of images; the frame targets carry a single image each. The exhaustive switch makes a new target a compile error here rather than a silently dropped field.
export function targetTakesList(target: StagedInputTarget): boolean {
	switch (target) {
		case "first_frame":
		case "last_frame":
			return false;
		case "refs":
			return true;
		default:
			return unreachableTarget(target);
	}
}

// The decoded size comes from the payload length so an input over the budget is refused before its bytes are allocated.
function decodedSize(payload: string): number {
	const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
	return (payload.length / 4) * 3 - padding;
}

// Only a well-formed base64 data URI with a media type can be staged; every other value belongs to the engine's request contract and passes through untouched.
function decodeDataUri(value: unknown, budgetBytes: number): DecodedUri {
	if (typeof value !== "string" || !value.startsWith("data:")) return { kind: "pass-through" };
	const comma = value.indexOf(",");
	if (comma === -1) return { kind: "pass-through" };
	const parameters = value.slice(5, comma).split(";").map((part) => part.trim().toLowerCase());
	if (parameters.pop() !== "base64") return { kind: "pass-through" };
	const mime = parameters[0] ?? "";
	if (mime.length === 0) return { kind: "pass-through" };
	const payload = value.slice(comma + 1).replace(/\s+/g, "");
	if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
		return { kind: "pass-through" };
	}
	if (decodedSize(payload) > budgetBytes) {
		return {
			kind: "over-budget",
			message: `exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`,
		};
	}
	return { kind: "ok", mime, bytes: new Uint8Array(Buffer.from(payload, "base64")) };
}

function tooManyInputs(param: string): TelaRequestParse {
	return {
		kind: "invalid",
		param,
		message: `a request may carry at most ${MAX_STAGED_INPUTS} staged inputs`,
	};
}

export function parseTelaRequest(body: Record<string, unknown>): TelaRequestParse {
	// Every key other than the staged targets, and every value in a staged target that `decodeDataUri` cannot stage, reaches the engine as the client sent it: `buildRequestBody` in `control/src/models/tela.ts` replays the whole request and only adds the staged media back, so the engine's request contract is open-ended from here.
	// The params cap at the end of this function is what bounds those keys.
	const request: Record<string, unknown> = { ...body };
	const inputs: StagedInputDraft[] = [];
	let inputBytes = 0;
	for (const target of STAGED_INPUT_TARGETS) {
		const value = body[target];
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			let stagedAny = false;
			const remaining: unknown[] = [];
			for (const [position, entry] of value.entries()) {
				const param = `${target}[${position}]`;
				const decoded = decodeDataUri(entry, MAX_TELA_INPUT_BYTES - inputBytes);
				if (decoded.kind === "pass-through") {
					remaining.push(entry);
					continue;
				}
				if (decoded.kind === "over-budget") {
					return { kind: "invalid", param, message: `${param} ${decoded.message}` };
				}
				if (inputs.length >= MAX_STAGED_INPUTS) return tooManyInputs(param);
				stagedAny = true;
				inputBytes += decoded.bytes.length;
				inputs.push({ index: inputs.length, position, target, mime: decoded.mime, bytes: decoded.bytes });
			}
			if (!stagedAny) continue;
			if (remaining.length === 0) {
				delete request[target];
			} else {
				request[target] = remaining;
			}
			continue;
		}
		const decoded = decodeDataUri(value, MAX_TELA_INPUT_BYTES - inputBytes);
		if (decoded.kind === "pass-through") continue;
		if (decoded.kind === "over-budget") {
			return { kind: "invalid", param: target, message: `${target} ${decoded.message}` };
		}
		if (inputs.length >= MAX_STAGED_INPUTS) return tooManyInputs(target);
		delete request[target];
		inputBytes += decoded.bytes.length;
		inputs.push({ index: inputs.length, position: null, target, mime: decoded.mime, bytes: decoded.bytes });
	}
	// The request reaches the jobs row and every queue event, so its serialized size is bounded here rather than by the body limit that let it in.
	if (Buffer.byteLength(JSON.stringify(request), "utf8") > MAX_TELA_REQUEST_PARAMS_BYTES) {
		return {
			kind: "invalid",
			param: null,
			message: `request params exceed ${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`,
		};
	}
	return { kind: "ok", request, inputs };
}
