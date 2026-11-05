import { join, relative, sep } from "node:path";
import type { AppContext } from "../context.ts";
import { json, resolveStaticPath, type FileAccess, type Router } from "../router.ts";
import { errorResponse, isErrnoException } from "./shared.ts";

async function addTree(
	entries: Record<string, Blob>,
	root: string,
	prefix: string,
	files: FileAccess,
): Promise<void> {
	if (!files.exists(root)) return;
	for (const file of files.listFiles(root)) {
		entries[`${prefix}/${relative(root, file).split(sep).join("/")}`] = new Blob([
			await files.readFile(file),
		]);
	}
}

export async function buildHostPayload(
	hostDir: string,
	comfyDir: string,
	examplesDir: string | undefined,
	files: FileAccess,
): Promise<Uint8Array> {
	const entries: Record<string, Blob> = {};
	await addTree(entries, hostDir, "host", files);
	await addTree(entries, comfyDir, "tools/comfy", files);
	if (examplesDir !== undefined) await addTree(entries, examplesDir, "examples", files);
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

function artifactContentType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "application/gzip";
	if (lower.endsWith(".tar")) return "application/x-tar";
	return "application/octet-stream";
}

function serveArtifact(ctx: AppContext, rel: string): Response {
	if (rel.length === 0) return errorResponse("artifact not found", 404);
	const target = resolveStaticPath(ctx.settings.storage.artifactsDir, `/${rel}`);
	if (target === null) return errorResponse("artifact not found", 404);
	if (!ctx.files.exists(target)) return errorResponse("artifact not found", 404);
	const file = ctx.files.streamFile(target);
	return new Response(file.stream, {
		headers: {
			"content-type": artifactContentType(target),
			"content-length": String(file.size),
			"cache-control": "no-store",
		},
	});
}

export function registerHost(router: Router<AppContext>): void {
	let cached: Promise<Uint8Array> | null = null;
	const payload = (ctx: AppContext): Promise<Uint8Array> => {
		cached ??= buildHostPayload(
			ctx.paths.host,
			join(ctx.paths.tools, "comfy"),
			join(ctx.paths.root, "examples"),
			ctx.files,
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
		async (req, _params, ctx) => {
			if (!authorized(ctx, req)) return errorResponse("invalid or expired launch token", 401);
			return new Response(await ctx.files.readFile(join(ctx.paths.host, "bootstrap.sh")), {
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
