import type { BenchmarkRequest } from "../src/types.ts";

export interface MockSglang {
	url: string;
	port: number;
	stop(): void;
	requests: BenchmarkRequest[];
}

interface MockJob {
	createdAt: number;
}

export function startMockSglang(opts: { latencyMs?: number; fail?: boolean } = {}): MockSglang {
	const latencyMs = opts.latencyMs ?? 0;
	const fail = opts.fail ?? false;
	const requests: BenchmarkRequest[] = [];
	const jobs = new Map<string, MockJob>();
	let counter = 0;

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const path = new URL(req.url).pathname;

			if (req.method === "GET" && path === "/health") {
				return Response.json({ status: "ok" });
			}

			if (req.method === "POST" && path === "/v1/videos") {
				if (fail) {
					return Response.json({ error: "mock failure" }, { status: 500 });
				}
				const body = (await req.json()) as BenchmarkRequest;
				requests.push(body);
				const id = `vid-${++counter}`;
				jobs.set(id, { createdAt: Date.now() });
				return Response.json({ id });
			}

			const poll = path.match(/^\/v1\/videos\/([^/]+)$/);
			if (req.method === "GET" && poll) {
				const id = decodeURIComponent(poll[1]!);
				const job = jobs.get(id);
				if (!job) return Response.json({ error: "not found" }, { status: 404 });
				const status = Date.now() - job.createdAt >= latencyMs ? "completed" : "running";
				return Response.json({ status });
			}

			const content = path.match(/^\/v1\/videos\/([^/]+)\/content$/);
			if (req.method === "GET" && content) {
				const id = decodeURIComponent(content[1]!);
				const payload = new TextEncoder().encode(`mock-mp4:${id}`);
				return new Response(payload, { headers: { "content-type": "video/mp4" } });
			}

			return Response.json({ error: "not found" }, { status: 404 });
		},
	});

	const port = server.port!;
	return {
		url: `http://127.0.0.1:${port}`,
		port,
		stop: () => {
			server.stop(true);
		},
		requests,
	};
}
