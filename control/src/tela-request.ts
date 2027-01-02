import { MAX_TELA_INPUT_BYTES, MAX_TELA_MEDIA_TYPE_CHARS, MAX_TELA_REQUEST_PARAMS_BYTES } from "./constants.ts";

export const STAGED_INPUT_TARGETS = ["first_frame", "last_frame", "refs"] as const;

export type StagedInputTarget = (typeof STAGED_INPUT_TARGETS)[number];

// Every staged input becomes one held reference the control plane keeps in memory and one entry in the job's params, and nothing else bounds that count, so the staged inputs of one request are capped; pass-through values in the same targets cost neither and are not counted.
export const MAX_STAGED_INPUTS = 64;

export interface StagedInputDraft {
	index: number;
	// A staged array entry's position is its index in the client's original array, which is why reassembly splices staged entries in ascending position order; null marks a bare string value that replaces the whole target.
	position: number | null;
	target: StagedInputTarget;
	// The media type and any parameters the client wrote, with each ; separated part trimmed of surrounding whitespace and the trailing base64 token dropped, so a staged value rebuilds as data:<mime>;base64,... rather than as the text the client wrote (data:image/png ;base64, replays as data:image/png;base64,...).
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

type SerializedRequestParams =
	| { kind: "serialized"; text: string }
	| { kind: "too-deep" };

type ParamsWalk =
	| { kind: "bounded"; bytes: number }
	| { kind: "too-deep" };

interface PendingValue {
	value: unknown;
	depth: number;
}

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

// A control character in the media-type section would reach the staged mime, which is replayed to the engine as the data: prefix and returned to the owner in every job view, so a section carrying one is not staged.
export function hasControlCharacters(text: string): boolean {
	return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

// Only a well-formed base64 data URI whose media-type section fits MAX_TELA_MEDIA_TYPE_CHARS and carries no control character can be staged, and the staged mime keeps the media type's parameters; every other value belongs to the engine's request contract and passes through untouched, where the params cap bounds it.
function decodeDataUri(value: unknown, budgetBytes: number): DecodedUri {
	if (typeof value !== "string" || !value.startsWith("data:")) return { kind: "pass-through" };
	const comma = value.indexOf(",");
	if (comma === -1) return { kind: "pass-through" };
	const mediaType = value.slice(5, comma);
	if (mediaType.length > MAX_TELA_MEDIA_TYPE_CHARS) return { kind: "pass-through" };
	const parameters = mediaType.split(";").map((part) => part.trim());
	if (parameters.pop()?.toLowerCase() !== "base64") return { kind: "pass-through" };
	const mime = parameters.join(";");
	if (mime.length === 0) return { kind: "pass-through" };
	if (hasControlCharacters(mime)) return { kind: "pass-through" };
	// A maximal data URI carries a payload of hundreds of MiB, so a payload with no whitespace in it is decoded from the one slice taken here instead of being copied a second time by a replace that would change nothing.
	const rawPayload = value.slice(comma + 1);
	const payload = /\s/.test(rawPayload) ? rawPayload.replace(/\s+/g, "") : rawPayload;
	if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
		return { kind: "pass-through" };
	}
	if (decodedSize(payload) > budgetBytes) {
		return {
			kind: "over-budget",
			message: `exceeds the ${MAX_TELA_INPUT_BYTES / (1024 * 1024)} MiB of decoded media a request may carry`,
		};
	}
	// Buffer.from decodes into a Buffer that already satisfies the Uint8Array contract, so wrapping it in new Uint8Array would copy the whole decoded input a second time.
	return { kind: "ok", mime, bytes: Buffer.from(payload, "base64") };
}

// JSON.stringify reports a value nested deeply enough to exhaust the stack only by throwing a RangeError; the depth bound in the walk below is what keeps that out of reach here, so this catch is a belt-and-braces net for a RangeError the bound should already have prevented, translating it into a typed result the caller refuses as an invalid request, and any other exception is a programming error and propagates.
function serializeRequestParams(params: Record<string, unknown>): SerializedRequestParams {
	let text: string | undefined;
	try {
		text = JSON.stringify(params);
	} catch (error) {
		if (error instanceof RangeError) return { kind: "too-deep" };
		throw error;
	}
	if (text === undefined) {
		throw new Error("JSON.stringify returned no text for a request params object");
	}
	return { kind: "serialized", text };
}

// A value the walk descends into has to be a bag of own members, and an array is one too, so the array branch handles those before this narrows to a plain object.
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The deepest nesting a stored request may carry, counted in containers: the request object is depth 0 and each array or object inside it is one level deeper. JSON.stringify recurses once per level, and the same params object is stringified for the params measurement, for the job row, and for every queue event, so a value nested thousands deep would pass the size bound this walk exists to give and then throw a RangeError from one of those shallower serializations, which on the unguarded `emitQueue` paths would break the shared queue for every member. 64 levels sits far above any request the engine takes and far below the runtime's recursion limit.
export const MAX_TELA_REQUEST_PARAMS_DEPTH = 64;

// JSON.stringify materialises the whole serialized request, which for a request carrying a large pass-through field is a second full copy of it, so the lengths of the keys and strings the request already holds give a lower bound that refuses a clearly over-cap request without building that copy: every character of a JSON string or object key becomes at least one UTF-8 byte, the quotes, braces, brackets, colons, and commas the serialized form puts around them are bytes of their own, and a number, boolean, or null spells out at least one byte. The walk descends arrays and nested objects alike, because a string inside an object or a number inside an array would otherwise never be counted and would reach the serialization this check exists to avoid. Every step returns as soon as the running bound passes the cap, because the lower bound only under-counts: a value already over the cap is refused by the exact measurement too, and no over-cap value pushes its entries onto the stack, so a body like {"x":[0,0,0,...]} with tens of millions of entries costs a step rather than a pointer array of the same order as its length. An object's own members are enumerated in place for the same reason, so a body carrying tens of millions of keys is refused while its keys are walked, before the key/value pair array Object.entries would allocate for it and before any member past the cap is read. The same pass carries each container's depth, because the walk is iterative and charges only the brackets and commas per level, so a value nested past MAX_TELA_REQUEST_PARAMS_DEPTH is refused here rather than at the first JSON.stringify that recurses over it.
function paramsLowerBoundBytes(params: Record<string, unknown>): ParamsWalk {
	let bound = 0;
	const pending: PendingValue[] = [{ value: params, depth: 0 }];
	const overCap = (): boolean => bound > MAX_TELA_REQUEST_PARAMS_BYTES;
	const bounded = (): ParamsWalk => ({ kind: "bounded", bytes: bound });
	for (;;) {
		const next = pending.pop();
		if (next === undefined) break;
		const { value, depth } = next;
		if (typeof value === "string") {
			bound += value.length + 2;
			if (overCap()) return bounded();
			continue;
		}
		// JSON.stringify writes a number or boolean as at least one character and null as four, so one byte bounds each of them from below.
		if (typeof value === "number" || typeof value === "boolean" || value === null) {
			bound += 1;
			if (overCap()) return bounded();
			continue;
		}
		if (Array.isArray(value)) {
			if (depth > MAX_TELA_REQUEST_PARAMS_DEPTH) return { kind: "too-deep" };
			// The brackets and the commas between entries are bytes of the serialized form, which an array of primitives carries nothing else of.
			bound += 2 + Math.max(0, value.length - 1);
			if (overCap()) return bounded();
			for (const entry of value) pending.push({ value: entry, depth: depth + 1 });
			continue;
		}
		if (!isPlainObject(value)) continue;
		if (depth > MAX_TELA_REQUEST_PARAMS_DEPTH) return { kind: "too-deep" };
		// Two braces, then per member the comma before every member but the first plus the two quotes and the colon the member's key carries; each member's cost is added before its value is read, so an over-cap object is refused without reading a member past the cap.
		bound += 2;
		if (overCap()) return bounded();
		let memberCount = 0;
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			bound += (memberCount === 0 ? 0 : 1) + key.length + 3;
			if (overCap()) return bounded();
			memberCount += 1;
			pending.push({ value: value[key], depth: depth + 1 });
		}
	}
	return bounded();
}

function paramsTooLarge(): TelaRequestParse {
	return {
		kind: "invalid",
		param: null,
		message: `request params exceed ${MAX_TELA_REQUEST_PARAMS_BYTES / 1024} KiB`,
	};
}

function paramsTooDeep(): TelaRequestParse {
	return {
		kind: "invalid",
		param: null,
		message: "request params are nested too deeply to store",
	};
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
	const request: Record<string, unknown> = { ...body };
	const inputs: StagedInputDraft[] = [];
	let inputBytes = 0;
	for (const target of STAGED_INPUT_TARGETS) {
		const value = body[target];
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			// A single-value target carries one value, so an array there has no staged form: only a list-valued target produces a numbered position, and an array in a frame target passes through to the engine untouched.
			if (!targetTakesList(target)) continue;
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
	// The request reaches the jobs row and every queue event, so its serialized size and its nesting depth are bounded here rather than by the body limit that let it in.
	const bound = paramsLowerBoundBytes(request);
	if (bound.kind === "too-deep") return paramsTooDeep();
	if (bound.bytes > MAX_TELA_REQUEST_PARAMS_BYTES) return paramsTooLarge();
	const serialized = serializeRequestParams(request);
	if (serialized.kind === "too-deep") return paramsTooDeep();
	if (Buffer.byteLength(serialized.text, "utf8") > MAX_TELA_REQUEST_PARAMS_BYTES) return paramsTooLarge();
	return { kind: "ok", request, inputs };
}
