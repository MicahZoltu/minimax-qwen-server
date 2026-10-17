import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { AppContext } from "../context.ts";
import { json, resolveStaticPath, type Router } from "../router.ts";
import { errorResponse, isErrnoException } from "./shared.ts";

function collectFiles(root: string, dir: string = root, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) collectFiles(root, full, out);
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

function addTree(
	entries: Record<string, Blob>,
	root: string,
	prefix: string,
): void {
	if (!existsSync(root)) return;
	for (const file of collectFiles(root)) {
		entries[`${prefix}/${relative(root, file).split(sep).join("/")}`] = new Blob([
			readFileSync(file),
		]);
	}
}

export function buildHostPayload(
	hostDir: string,
	comfyDir: string,
	examplesDir?: string,
): Promise<Uint8Array> {
	const entries: Record<string, Blob> = {};
	addTree(entries, hostDir, "host");
	addTree(entries, comfyDir, "tools/comfy");
	if (examplesDir !== undefined) addTree(entries, examplesDir, "examples");
	return new Bun.Archive(entries, { compress: "gzip" }).bytes();
}

function bearerToken(req: Request): string {
	const header = req.headers.get("authorization");
	if (header === null) return "";
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	if (match === null) return "";
	const token = match[1];
	return token === undefined ? "" : token.trim();
}

function authorized(ctx: AppContext, req: Request): boolean {
	return ctx.launchSecrets.resolve(bearerToken(req)) !== null;
}

async function serveArtifact(ctx: AppContext, rel: string): Promise<Response> {
	if (rel.length === 0) return errorResponse("artifact not found", 404);
	const target = resolveStaticPath(ctx.settings.storage.artifactsDir, `/${rel}`);
	if (target === null) return errorResponse("artifact not found", 404);
	const file = Bun.file(target);
	if (!(await file.exists())) return errorResponse("artifact not found", 404);
	return new Response(file, {
		headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
	});
}

export function registerHost(router: Router<AppContext>): void {
	let cached: Promise<Uint8Array> | null = null;
	const payload = (ctx: AppContext): Promise<Uint8Array> => {
		cached ??= buildHostPayload(
			ctx.paths.host,
			join(ctx.paths.tools, "comfy"),
			join(ctx.paths.root, "examples"),
		);
		return cached;
	};

	router.add(
		"GET",
		"/host/payload.tar.gz",
		async (req, _params, ctx) => {
			if (!authorized(ctx, req)) return errorResponse("invalid or expired launch token", 401);
			try {
				const bytes = await payload(ctx);
				return new Response(bytes, {
					headers: {
						"content-type": "application/gzip",
						"content-length": String(bytes.byteLength),
						"cache-control": "no-store",
					},
				});
			} catch (error) {
				if (!isErrnoException(error)) throw error;
				return errorResponse("host payload unavailable", 503);
			}
		},
		{ public: true },
	);

	router.add(
		"GET",
		"/host/bootstrap.sh",
		(req, _params, ctx) => {
			if (!authorized(ctx, req)) return errorResponse("invalid or expired launch token", 401);
			const file = Bun.file(join(ctx.paths.host, "bootstrap.sh"));
			return new Response(file, {
				headers: { "content-type": "text/x-shellscript; charset=utf-8" },
			});
		},
		{ public: true },
	);

	router.add(
		"GET",
		"/host/secrets",
		(req, _params, ctx) => {
			const resolved = ctx.launchSecrets.resolve(bearerToken(req));
			if (resolved === null) return errorResponse("invalid or expired launch token", 401);
			return json(resolved.secrets, 200, { "cache-control": "no-store" });
		},
		{ public: true },
	);

	router.add(
		"GET",
		"/artifacts/:name",
		(req, params, ctx) => {
			if (!authorized(ctx, req)) return errorResponse("invalid or expired launch token", 401);
			return serveArtifact(ctx, params.name ?? "");
		},
		{ public: true },
	);

	router.add(
		"GET",
		"/artifacts/:kind/:name",
		(req, params, ctx) => {
			if (!authorized(ctx, req)) return errorResponse("invalid or expired launch token", 401);
			return serveArtifact(ctx, `${params.kind ?? ""}/${params.name ?? ""}`);
		},
		{ public: true },
	);
}
