import { relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { AppContext } from "../context.ts";
import type { ResolvedSecrets } from "../launch-secrets.ts";
import { json, resolveStaticPath, type FileAccess, type Router } from "../router.ts";
import { createTar, type TarEntry } from "../tar.ts";
import { bearerToken, errorResponse, isErrnoException } from "./shared.ts";

const HOST_SCRIPT_MODE = 0o755;
const PAYLOAD_FILE_MODE = 0o644;

async function collectEntries(
	root: string,
	prefix: string,
	files: FileAccess,
): Promise<TarEntry[]> {
	if (!files.exists(root)) return [];
	const entries: TarEntry[] = [];
	for (const file of files.listFiles(root)) {
		const name = `${prefix}/${relative(root, file).split(sep).join("/")}`;
		entries.push({
			name,
			bytes: await files.readFile(file),
			mode: name.endsWith(".sh") ? HOST_SCRIPT_MODE : PAYLOAD_FILE_MODE,
		});
	}
	return entries;
}

// The archive records 0755 for every host script and 0644 for the rest of the payload.
// Every host script is invoked through bash, so a lost mode cannot break a boot.
async function buildHostPayload(
	hostDir: string,
	files: FileAccess,
): Promise<Uint8Array> {
	const entries = await collectEntries(hostDir, "host", files);
	return gzipSync(createTar(entries));
}

function resolveLaunch(ctx: AppContext, req: Request): ResolvedSecrets | null {
	const token = bearerToken(req);
	if (token === null) return null;
	return ctx.launchSecrets.resolve(token);
}

function authorized(ctx: AppContext, req: Request): boolean {
	return resolveLaunch(ctx, req) !== null;
}

function artifactContentType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "application/gzip";
	if (lower.endsWith(".tar")) return "application/x-tar";
	return "application/octet-stream";
}

function serveArtifact(ctx: AppContext, rel: string): Response {
	if (rel.length === 0) return errorResponse("artifact not found", 404);
	const target = resolveStaticPath(ctx.paths.artifacts, `/${rel}`);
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
		if (cached !== null) return cached;
		const build = buildHostPayload(ctx.paths.host, ctx.files);
		cached = build;
		// A rejected build is dropped from the memo, so one transient filesystem error does not leave the endpoint answering 503 for the lifetime of the process.
		build.catch(() => {
			if (cached === build) cached = null;
		});
		return build;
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
		"/host/secrets",
		(req, _params, ctx) => {
			const resolved = resolveLaunch(ctx, req);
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
}
