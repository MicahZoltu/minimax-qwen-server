import { relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { AppContext } from "../context.ts";
import type { ResolvedSecrets } from "../launch-secrets.ts";
import { json, type FileAccess, type Router } from "../router.ts";
import { createTar, type TarEntry } from "../tar.ts";
import { bearerToken, errorResponse, isErrnoException } from "./shared.ts";

const HOST_SCRIPT_MODE = 0o755;
const PAYLOAD_FILE_MODE = 0o644;
// Both host routes are public and unthrottled, and the container's stdout log file is not rotated, so the refusal line an internet caller can cause is capped at one per window: the first refusal in a window is logged and retained for the admin Logs view, and the refusals after it are counted into the next line the window allows, which bounds what one caller can spend of the log file and of the retained buffer alike.
const REFUSAL_LOG_WINDOW_MS = 60_000;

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

type LaunchRefusalReason = "missing" | "unknown or expired";

type LaunchResolution =
	| { kind: "resolved"; secrets: ResolvedSecrets }
	| { kind: "refused"; reason: LaunchRefusalReason };

function resolveLaunch(ctx: AppContext, req: Request): LaunchResolution {
	const token = bearerToken(req);
	if (token === null) return { kind: "refused", reason: "missing" };
	const resolved = ctx.launchSecrets.resolve(token);
	if (resolved === null) return { kind: "refused", reason: "unknown or expired" };
	return { kind: "resolved", secrets: resolved };
}

export function registerHost(router: Router<AppContext>): void {
	let cached: Promise<Uint8Array> | null = null;
	let refusalWindowStart: number | null = null;
	let suppressedRefusals = 0;

	// The refusal carries only the route and the reason, never the presented token, so an operator can see why a host request was refused without a credential entering the control plane log.
	// The line is retained for the admin Logs view as well as printed to stdout, because a boot whose payload or secrets fetch was refused is what an operator reads that view for; the window below is what keeps a tokenless caller from spending more than one of its lines a minute.
	const refuseLaunch = (ctx: AppContext, path: string, reason: LaunchRefusalReason): Response => {
		const now = ctx.now();
		const windowElapsed =
			refusalWindowStart === null ||
			now < refusalWindowStart ||
			now - refusalWindowStart >= REFUSAL_LOG_WINDOW_MS;
		if (windowElapsed) {
			refusalWindowStart = now;
			ctx.logger.warn("launch token refused", {
				path,
				reason,
				suppressed: suppressedRefusals,
			});
			suppressedRefusals = 0;
		} else {
			suppressedRefusals += 1;
		}
		return errorResponse("invalid or expired launch token", 401);
	};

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
			const launch = resolveLaunch(ctx, req);
			if (launch.kind === "refused") {
				return refuseLaunch(ctx, "/host/payload.tar.gz", launch.reason);
			}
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
			const launch = resolveLaunch(ctx, req);
			if (launch.kind === "refused") return refuseLaunch(ctx, "/host/secrets", launch.reason);
			return json(launch.secrets.secrets, 200, { "cache-control": "no-store" });
		},
		{ public: true },
	);
}
