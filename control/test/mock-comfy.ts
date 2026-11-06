import { defineFetch, toRequest } from "./fakes.ts";

export interface MockComfyOptions {
	latencyMs?: number;
	historyStatuses?: string[];
	sleep: (ms: number) => Promise<void>;
}

export interface MockComfyRequest {
	method: string;
	path: string;
	body: unknown;
}

interface ComfyJob {
	polls: number;
}

export class MockComfyUI {
	readonly requests: MockComfyRequest[] = [];
	activeRequests = 0;
	maxActiveRequests = 0;

	readonly fetch: typeof fetch = defineFetch(async (input, init) =>
		this.handle(toRequest(input, init)),
	);

	private readonly latencyMs: number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly historyStatuses: string[];
	private readonly jobs = new Map<string, ComfyJob>();
	private counter = 0;

	constructor(options: MockComfyOptions) {
		this.latencyMs = options.latencyMs ?? 0;
		this.sleep = options.sleep;
		this.historyStatuses = options.historyStatuses ?? ["success"];
	}

	private async handle(req: Request): Promise<Response> {
		this.activeRequests += 1;
		this.maxActiveRequests = Math.max(this.maxActiveRequests, this.activeRequests);
		try {
			if (this.latencyMs > 0) await this.sleep(this.latencyMs);
			const path = new URL(req.url).pathname;
			const body = await readBody(req);
			this.requests.push({ method: req.method, path, body });

			if (req.method === "GET" && path === "/system_stats") {
				return Response.json({ system: { os: "test" } });
			}
			if (req.method === "POST" && path === "/prompt") {
				const id = `prompt-${++this.counter}`;
				this.jobs.set(id, { polls: 0 });
				return Response.json({ prompt_id: id });
			}
			const history = capture(path.match(/^\/history\/([^/]+)$/), 1);
			if (req.method === "GET" && history !== null) {
				const job = this.jobs.get(history);
				if (job === undefined) return Response.json({ error: "not found" }, { status: 404 });
				const index = Math.min(job.polls, this.historyStatuses.length - 1);
				job.polls += 1;
				const status = this.historyStatuses[index] ?? "success";
				return Response.json({
					[history]: {
						outputs: {
							"9": {
								images: [{ filename: "out.png", subfolder: "", type: "output" }],
							},
						},
						status: { completed: status === "success", status_str: status },
					},
				});
			}
			if (req.method === "GET" && path === "/view") {
				return new Response(new TextEncoder().encode("mock-png"), {
					headers: { "content-type": "image/png" },
				});
			}
			if (req.method === "POST" && path === "/interrupt") {
				return Response.json({});
			}
			if (req.method === "POST" && path === "/queue") {
				return Response.json({});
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
