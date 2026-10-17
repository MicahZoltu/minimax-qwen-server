import { defineFetch, toRequest } from "./fakes.ts";

export interface MockSglangOptions {
	latencyMs?: number;
	h3PollStatuses?: string[];
	sleep?: (ms: number) => Promise<void>;
}

export interface MockSglangRequest {
	method: string;
	path: string;
	body: unknown;
}

interface H3Job {
	polls: number;
}

export class MockSglang {
	readonly requests: MockSglangRequest[] = [];
	activeRequests = 0;
	maxActiveRequests = 0;

	readonly fetch: typeof fetch = defineFetch(async (input, init) =>
		this.handle(toRequest(input, init)),
	);

	private readonly latencyMs: number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly h3PollStatuses: string[];
	private readonly h3Jobs = new Map<string, H3Job>();
	private counter = 0;

	constructor(options: MockSglangOptions = {}) {
		this.latencyMs = options.latencyMs ?? 0;
		this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.h3PollStatuses = options.h3PollStatuses ?? ["completed"];
	}

	private async handle(req: Request): Promise<Response> {
		this.activeRequests += 1;
		this.maxActiveRequests = Math.max(this.maxActiveRequests, this.activeRequests);
		try {
			if (this.latencyMs > 0) await this.sleep(this.latencyMs);
			const path = new URL(req.url).pathname;
			const body = await readBody(req);
			this.requests.push({ method: req.method, path, body });

			if (req.method === "GET" && path === "/health") {
				return Response.json({ status: "ok" });
			}
			if (req.method === "GET" && path === "/system_stats") {
				return Response.json({});
			}
			if (req.method === "POST" && path === "/v1/videos") {
				const id = `vid-${++this.counter}`;
				this.h3Jobs.set(id, { polls: 0 });
				return Response.json({ id });
			}
			const h3Poll = capture(path.match(/^\/v1\/videos\/([^/]+)$/), 1);
			if (req.method === "GET" && h3Poll !== null) {
				const job = this.h3Jobs.get(h3Poll);
				if (job === undefined) return Response.json({ error: "not found" }, { status: 404 });
				const index = Math.min(job.polls, this.h3PollStatuses.length - 1);
				job.polls += 1;
				return Response.json({ status: this.h3PollStatuses[index] ?? "completed" });
			}
			const h3Content = capture(path.match(/^\/v1\/videos\/([^/]+)\/content$/), 1);
			if (req.method === "GET" && h3Content !== null) {
				return new Response(new TextEncoder().encode(`mock-mp4:${h3Content}`), {
					headers: { "content-type": "video/mp4" },
				});
			}
			if (req.method === "POST" && path === "/v1/images/generations") {
				return Response.json({ data: [{ b64_json: btoa("mock-image") }] });
			}
			if (req.method === "POST" && path === "/prompt") {
				return Response.json({ prompt_id: `prompt-${++this.counter}` });
			}
			const history = capture(path.match(/^\/history\/([^/]+)$/), 1);
			if (req.method === "GET" && history !== null) {
				return Response.json({
					[history]: {
						outputs: { "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] } },
						status: { completed: true, status_str: "success" },
					},
				});
			}
			if (req.method === "GET" && path === "/view") {
				return new Response(new TextEncoder().encode("mock-png"), {
					headers: { "content-type": "image/png" },
				});
			}
			return Response.json({ error: "not found" }, { status: 404 });
		} finally {
			this.activeRequests -= 1;
		}
	}
}

function capture(match: RegExpMatchArray | null, index: number): string | null {
	if (match === null) return null;
	const value = match[index];
	return value === undefined ? null : decodeURIComponent(value);
}

async function readBody(req: Request): Promise<unknown> {
	if (req.method === "GET" || req.method === "HEAD") return null;
	const text = await req.text();
	if (text.length === 0) return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
