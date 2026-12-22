import { MAX_TELA_INPUT_BYTES, MAX_TELA_REQUEST_PARAMS_BYTES } from "./constants.ts";

export const STAGED_INPUT_TARGETS = ["first_frame", "last_frame", "refs"] as const;

export type StagedInputTarget = (typeof STAGED_INPUT_TARGETS)[number];

// The body limit bounds the bytes of one request, not the number of files those bytes become: every input costs one staged file and one entry in the job row, so the count is capped where the request is parsed.
export const MAX_REQUEST_INPUTS = 16;

// A prompt is stored in the job row and re-serialized into every queue event, so the characters one request may carry are capped far below the params allowance; a page of text describes any render the façade serves.
export const MAX_PROMPT_CHARS = 4000;

// Every field in this table selects how much engine work an admitted job buys, so each is bounded at the boundary instead of letting a client pick an arbitrary render size or step count; the ranges cover any sane request and reject the rest.
export const TELA_FIELD_BOUNDS = [
	{ name: "width", min: 64, max: 4096 },
	{ name: "height", min: 64, max: 4096 },
	{ name: "frames", min: 1, max: 1000 },
	{ name: "steps", min: 1, max: 200 },
	{ name: "seed", min: 0, max: 2_147_483_647 },
] as const;

export interface StagedInputDraft {
	index: number;
	target: StagedInputTarget;
	mime: string;
	bytes: Uint8Array;
}

export type TelaRequestParse =
	| { kind: "ok"; request: Record<string, unknown>; inputs: StagedInputDraft[] }
	| { kind: "invalid"; param: string | null; message: string };

const INPUT_MEDIA_TYPES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/bmp",
	"video/mp4",
	"video/webm",
]);

type DecodedUri =
	| { kind: "ok"; mime: string; bytes: Uint8Array }
	| { kind: "invalid"; message: string };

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

function decodeDataUri(value: unknown, budgetBytes: number): DecodedUri {
	if (typeof value !== "string" || !value.startsWith("data:")) {
		return { kind: "invalid", message: "must be a data URI string" };
	}
	const comma = value.indexOf(",");
	if (comma === -1) return { kind: "invalid", message: "is not a valid data URI" };
	const parameters = value.slice(5, comma).split(";").map((part) => part.trim().toLowerCase());
	if (parameters.pop() !== "base64") return { kind: "invalid", message: "must be a base64 data URI" };
	const mime = parameters[0] ?? "";
	if (!INPUT_MEDIA_TYPES.has(mime)) {
		return { kind: "invalid", message: `has unsupported media type ${mime}` };
	}
	const payload = value.slice(comma + 1).replace(/\s+/g, "");
	if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
		return { kind: "invalid", message: "is not valid base64" };
	}
	if (decodedSize(payload) > budgetBytes) {
		return {
			kind: "invalid",
			message: `exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`,
		};
	}
	return { kind: "ok", mime, bytes: new Uint8Array(Buffer.from(payload, "base64")) };
}

function tooManyInputs(param: string): TelaRequestParse {
	return {
		kind: "invalid",
		param,
		message: `a request may carry at most ${MAX_REQUEST_INPUTS} media inputs`,
	};
}

function checkBoundedFields(body: Record<string, unknown>): TelaRequestParse | null {
	for (const field of TELA_FIELD_BOUNDS) {
		const value = body[field.name];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isInteger(value)) {
			return { kind: "invalid", param: field.name, message: `${field.name} must be an integer` };
		}
		if (value < field.min || value > field.max) {
			return {
				kind: "invalid",
				param: field.name,
				message: `${field.name} must be between ${field.min} and ${field.max}`,
			};
		}
	}
	return null;
}

export function parseTelaRequest(body: Record<string, unknown>): TelaRequestParse {
	const prompt = body.prompt;
	if (typeof prompt !== "string" || prompt.trim().length === 0) {
		return { kind: "invalid", param: "prompt", message: "prompt must be a non-empty string" };
	}
	if (prompt.length > MAX_PROMPT_CHARS) {
		return {
			kind: "invalid",
			param: "prompt",
			message: `prompt must be at most ${MAX_PROMPT_CHARS} characters`,
		};
	}
	const outOfBounds = checkBoundedFields(body);
	if (outOfBounds !== null) return outOfBounds;
	// Every other key reaches the engine as the client sent it: `buildRequestBody` in `control/src/models/tela.ts` replays the whole request and only adds the staged media back, so the engine's request contract is open-ended from here.
	// The params cap at the end of this function is what bounds those keys.
	const request: Record<string, unknown> = { ...body };
	const inputs: StagedInputDraft[] = [];
	let inputBytes = 0;
	for (const target of STAGED_INPUT_TARGETS) {
		const value = body[target];
		if (value === undefined) continue;
		delete request[target];
		if (inputs.length >= MAX_REQUEST_INPUTS) return tooManyInputs(target);
		if (targetTakesList(target)) {
			if (!Array.isArray(value)) {
				return { kind: "invalid", param: target, message: `${target} must be an array of data URIs` };
			}
			for (const [position, entry] of value.entries()) {
				const param = `${target}[${position}]`;
				if (inputs.length >= MAX_REQUEST_INPUTS) return tooManyInputs(param);
				const decoded = decodeDataUri(entry, MAX_TELA_INPUT_BYTES - inputBytes);
				if (decoded.kind === "invalid") {
					return { kind: "invalid", param, message: `${param} ${decoded.message}` };
				}
				inputBytes += decoded.bytes.length;
				inputs.push({ index: inputs.length, target, mime: decoded.mime, bytes: decoded.bytes });
			}
			continue;
		}
		const decoded = decodeDataUri(value, MAX_TELA_INPUT_BYTES - inputBytes);
		if (decoded.kind === "invalid") {
			return { kind: "invalid", param: target, message: `${target} ${decoded.message}` };
		}
		inputBytes += decoded.bytes.length;
		inputs.push({ index: inputs.length, target, mime: decoded.mime, bytes: decoded.bytes });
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
