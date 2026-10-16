import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { AppContext } from "../context.ts";
import type { Router } from "../router.ts";
import { errorResponse } from "./shared.ts";

function collectFiles(root: string, dir: string = root, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) collectFiles(root, full, out);
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

export function buildHostPayload(hostDir: string): Promise<Uint8Array> {
	const entries: Record<string, Blob> = {};
	for (const file of collectFiles(hostDir)) {
		entries[relative(hostDir, file).split(sep).join("/")] = new Blob([readFileSync(file)]);
	}
	return new Bun.Archive(entries, { compress: "gzip" }).bytes();
}

export function registerHost(router: Router<AppContext>): void {
	let cached: Promise<Uint8Array> | null = null;
	const payload = (ctx: AppContext): Promise<Uint8Array> => {
		cached ??= buildHostPayload(ctx.paths.host);
		return cached;
	};

	router.add(
		"GET",
		"/host/payload.tar.gz",
		async (_req, _params, ctx) => {
			try {
				const bytes = await payload(ctx);
				return new Response(bytes, {
					headers: {
						"content-type": "application/gzip",
						"content-length": String(bytes.byteLength),
						"cache-control": "no-store",
					},
				});
			} catch {
				return errorResponse("host payload unavailable", 503);
			}
		},
		{ public: true },
	);

	router.add(
		"GET",
		"/host/bootstrap.sh",
		(_req, _params, ctx) => {
			const file = Bun.file(join(ctx.paths.host, "bootstrap.sh"));
			return new Response(file, {
				headers: { "content-type": "text/x-shellscript; charset=utf-8" },
			});
		},
		{ public: true },
	);
}
