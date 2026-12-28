import { parseJsonText } from "../src/json.ts";
import { defineFetch, toRequest } from "./fakes.ts";

export interface MockTelaSubmitResponse {
	status: number;
	body: string;
}

export interface MockTelaOptions {
	statuses?: string[];
	contentConflictCount?: number;
	apiKey?: string | null;
	submitResponse?: MockTelaSubmitResponse;
}

export interface MockTelaRequest {
	method: string;
	path: string;
	body: unknown;
	authorization: string | null;
}

interface TelaVideo {
	polls: number;
}

const MP4_BYTES = new TextEncoder().encode("mock-mp4");

function progressFor(status: string): number {
	if (status === "completed") return 100;
	if (status === "in_progress") return 50;
	return 0;
}

export class MockTela {
	readonly requests: MockTelaRequest[] = [];
	activeRequests = 0;
	maxActiveRequests = 0;

	readonly fetch: typeof fetch = defineFetch(async (input, init) =>
		this.handle(toRequest(input, init)),
	);

	private readonly statuses: string[];
	private readonly apiKey: string | null;
	private readonly submitResponse: MockTelaSubmitResponse | null;
	private readonly videos = new Map<string, TelaVideo>();
	private contentConflictsRemaining: number;
	private counter = 0;

	constructor(options: MockTelaOptions = {}) {
		this.statuses = options.statuses ?? ["in_progress", "completed"];
		this.apiKey = options.apiKey ?? null;
		this.submitResponse = options.submitResponse ?? null;
		this.contentConflictsRemaining = options.contentConflictCount ?? 0;
	}

	private async handle(req: Request): Promise<Response> {
		this.activeRequests += 1;
		this.maxActiveRequests = Math.max(this.maxActiveRequests, this.activeRequests);
		try {
			const path = new URL(req.url).pathname;
			const raw = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
			let body: unknown = null;
			if (raw.length > 0) {
				const parsed = parseJsonText(raw);
				if (parsed.kind === "not-json") {
					throw new Error(`the mock tela engine received a body that is not JSON: ${parsed.description}`);
				}
				body = parsed.value;
			}
			const authorization = req.headers.get("authorization");
			this.requests.push({ method: req.method, path, body, authorization });

			if (this.apiKey !== null && path !== "/health" && authorization !== `Bearer ${this.apiKey}`) {
				return Response.json(
					{ error: { message: "unauthorized", type: "auth", param: null, code: "unauthorized" } },
					{ status: 401 },
				);
			}
			if (req.method === "GET" && path === "/health") {
				return Response.json({ status: "ok", ready: true, version: "test" });
			}
			if (req.method === "POST" && path === "/v1/videos") {
				if (this.submitResponse !== null) {
					return new Response(this.submitResponse.body, { status: this.submitResponse.status });
				}
				const id = `video-${(this.counter += 1)}`;
				this.videos.set(id, { polls: 0 });
				return Response.json({ id, status: "queued" }, { status: 202 });
			}
			const contentMatch = /^\/v1\/videos\/([^/]+)\/content$/.exec(path);
			if (req.method === "GET" && contentMatch !== null) {
				const id = decodeURIComponent(contentMatch[1] ?? "");
				if (!this.videos.has(id)) return notFound();
				if (this.contentConflictsRemaining > 0) {
					this.contentConflictsRemaining -= 1;
					return Response.json(
						{ error: { message: "render still running", type: "conflict", param: null, code: "video_running" } },
						{ status: 409 },
					);
				}
				return new Response(MP4_BYTES, { headers: { "content-type": "video/mp4" } });
			}
			const videoMatch = /^\/v1\/videos\/([^/]+)$/.exec(path);
			if (videoMatch !== null) {
				const id = decodeURIComponent(videoMatch[1] ?? "");
				const video = this.videos.get(id);
				if (video === undefined) return notFound();
				if (req.method === "GET") {
					const index = Math.min(video.polls, this.statuses.length - 1);
					video.polls += 1;
					const status = this.statuses[index] ?? "completed";
					return Response.json({ id, status, progress: progressFor(status) });
				}
				if (req.method === "DELETE") {
					this.videos.delete(id);
					return Response.json({ id, status: "cancel_requested" });
				}
			}
			return notFound();
		} finally {
			this.activeRequests -= 1;
		}
	}
}

function notFound(): Response {
	return Response.json(
		{ error: { message: "not found", type: "not_found", param: null, code: "not_found" } },
		{ status: 404 },
	);
}
