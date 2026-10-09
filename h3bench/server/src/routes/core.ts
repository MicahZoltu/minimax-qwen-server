import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { AppContext } from "../context.ts";
import type { JobHandle } from "../pipeline/jobs.ts";
import { body, COOKIE_NAME, cookieValue, json, type Router } from "../router.ts";
import { errorMessage } from "../logger.ts";
import type { GpuStatus, JobKind, JobProgress, StatusSnapshot } from "../types.ts";

export interface CommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type CommandRunner = (cmd: string[]) => Promise<CommandResult>;

export interface CoreDeps {
	run?: CommandRunner;
}

async function streamText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
	return stream === null ? "" : new Response(stream).text();
}

async function defaultRun(cmd: string[]): Promise<CommandResult> {
	try {
		const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr] = await Promise.all([streamText(proc.stdout), streamText(proc.stderr)]);
		const exitCode = await proc.exited;
		return { exitCode, stdout, stderr };
	} catch (err) {
		return { exitCode: 127, stdout: "", stderr: errorMessage(err) };
	}
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
	return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

const CLEAR_COOKIE = `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;

export function parseProgressLine(line: string): Partial<JobProgress> | null {
	const trimmed = line.trim();
	const staged = trimmed.match(/^===\s*\[(\d+)\/(\d+)\]\s*(.*?)\s*===$/);
	if (staged !== null) {
		const current = Number(staged[1]);
		const total = Number(staged[2]);
		const step = staged[3] ?? "";
		return { current, total, step: step.length > 0 ? step : null };
	}
	const section = trimmed.match(/^===\s*(.*?)\s*===$/);
	if (section !== null) {
		const step = section[1] ?? "";
		return { step: step.length > 0 ? step : null };
	}
	return null;
}

async function readLines(stream: ReadableStream<Uint8Array> | null, name: "stdout" | "stderr", handle: JobHandle): Promise<void> {
	if (stream === null) return;
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	type ReadResult = Awaited<ReturnType<typeof reader.read>>;
	let pending: Promise<ReadResult> | null = reader.read();
	try {
		while (true) {
			handle.throwIfCancelled();
			if (pending === null) pending = reader.read();
			const result = await Promise.race([pending, Bun.sleep(250).then(() => null)]);
			if (result === null) continue;
			pending = null;
			if (result.done) break;
			buffer += decoder.decode(result.value, { stream: true });
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index);
				handle.log(name, line);
				if (name === "stdout") {
					const progress = parseProgressLine(line);
					if (progress !== null) handle.progress(progress);
				}
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
			}
		}
	} finally {
		buffer += decoder.decode();
		if (buffer.length > 0) {
			handle.log(name, buffer);
			if (name === "stdout") {
				const progress = parseProgressLine(buffer);
				if (progress !== null) handle.progress(progress);
			}
		}
		try {
			await reader.cancel();
		} catch {
		}
	}
}

const DEFAULT_SCRIPT_TIMEOUT_MS = 3_600_000;
const MODEL_DOWNLOAD_TIMEOUT_MS = 21_600_000;

async function runScript(
	handle: JobHandle,
	ctx: AppContext,
	script: string,
	timeoutMs: number,
	extraEnv?: Record<string, string>,
): Promise<void> {
	const scriptPath = join(ctx.paths.root, "scripts", script);
	const proc = Bun.spawn(["bash", scriptPath], {
		cwd: ctx.paths.root,
		stdout: "pipe",
		stderr: "pipe",
		env: extraEnv === undefined ? undefined : { ...process.env, ...extraEnv },
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);
	try {
		await Promise.all([readLines(proc.stdout, "stdout", handle), readLines(proc.stderr, "stderr", handle)]);
		const exitCode = await proc.exited;
		if (timedOut) throw new Error(`${script} timed out after ${Math.round(timeoutMs / 1000)}s`);
		if (exitCode !== 0) throw new Error(`${script} exited with code ${exitCode}`);
	} catch (err) {
		proc.kill();
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

function startSetup(
	ctx: AppContext,
	kind: JobKind,
	script: string,
	params: Record<string, unknown>,
	timeoutMs: number,
	extraEnv?: Record<string, string>,
): Response {
	try {
		const id = ctx.jobs.start(kind, params, (handle) => runScript(handle, ctx, script, timeoutMs, extraEnv));
		return json({ jobId: id }, 202);
	} catch (err) {
		return json({ error: errorMessage(err) }, 409);
	}
}

const SETUP_LOG_NAMES = new Set(["install-deps", "build"]);
const SETUP_LOG_MAX_BYTES = 64 * 1024;

async function readSetupLog(ctx: AppContext, name: string): Promise<string | null> {
	if (!SETUP_LOG_NAMES.has(name)) return null;
	const path = join(ctx.paths.logs, `${name}.log`);
	if (!existsSync(path)) return null;
	const file = Bun.file(path);
	const start = Math.max(0, file.size - SETUP_LOG_MAX_BYTES);
	return file.slice(start).text();
}

function hfTokenPath(ctx: AppContext): string {
	return join(ctx.paths.secrets, "hf.env");
}

export function readHfToken(ctx: AppContext): string | null {
	const path = hfTokenPath(ctx);
	if (existsSync(path)) {
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (line.startsWith("HF_TOKEN=")) {
				const value = line.slice("HF_TOKEN=".length).trim();
				if (value.length > 0) return value;
			}
		}
	}
	const fromEnv = process.env.HF_TOKEN;
	return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : null;
}

export function writeHfToken(ctx: AppContext, token: string): void {
	const path = hfTokenPath(ctx);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `HF_TOKEN=${token}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
}

function numberOrNull(value: string): number | null {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

export function parseGpus(stdout: string): GpuStatus[] {
	const gpus: GpuStatus[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (line.length === 0) continue;
		const parts = line.split(",").map((part) => part.trim());
		if (parts.length < 5) continue;
		const index = Number(parts[0]);
		const used = Number(parts[2]);
		const total = Number(parts[3]);
		const utilization = Number(parts[4]);
		if (![index, used, total, utilization].every(Number.isFinite)) continue;
		gpus.push({
			index,
			name: parts[1] as string,
			usedMb: used,
			totalMb: total,
			utilization,
			memoryUtilization: numberOrNull(parts[5] ?? "") ?? 0,
			temperatureC: numberOrNull(parts[6] ?? ""),
			powerDrawW: numberOrNull(parts[7] ?? ""),
			powerLimitW: numberOrNull(parts[8] ?? ""),
		});
	}
	return gpus;
}

let lastCpuTimes: { idle: number; total: number } | null = null;

function readCpu(): { cpuPercent: number | null; cpuCores: number; load1: number } {
	const cores = cpus();
	let idle = 0;
	let total = 0;
	for (const core of cores) {
		idle += core.times.idle;
		total += core.times.user + core.times.nice + core.times.sys + core.times.idle + core.times.irq;
	}
	let cpuPercent: number | null = null;
	if (lastCpuTimes !== null) {
		const idleDelta = idle - lastCpuTimes.idle;
		const totalDelta = total - lastCpuTimes.total;
		if (totalDelta > 0) cpuPercent = Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
	}
	lastCpuTimes = { idle, total };
	return { cpuPercent, cpuCores: cores.length, load1: loadavg()[0] ?? 0 };
}

function readMemory(): { memUsedMb: number; memTotalMb: number } {
	const total = totalmem();
	const totalMb = Math.round(total / 1024 / 1024);
	const usedMb = Math.round((total - freemem()) / 1024 / 1024);
	return { memUsedMb: usedMb, memTotalMb: totalMb };
}

function probeModels(ctx: AppContext): Record<string, boolean> {
	const dirs = new Set<string>(["MiniMax-H3", "Qwen3-VL-32B-FP8"]);
	for (const arm of ctx.arms) {
		if (arm.lora === null) continue;
		dirs.add(arm.lora.fl2va.path);
		dirs.add(arm.lora.ref2va.path);
	}
	const models: Record<string, boolean> = {};
	for (const dir of dirs) models[dir] = existsSync(join(ctx.paths.models, dir));
	return models;
}

const STATUS_CACHE_MS = 2_000;
let statusCache: { at: number; value: StatusSnapshot } | null = null;

function activeJobOf(ctx: AppContext): StatusSnapshot["activeJob"] {
	const active = ctx.jobs.active();
	if (active === null) return null;
	return { id: active.id, kind: active.kind, status: active.status, startedAt: active.startedAt, progress: ctx.jobs.progressOf(active.id) };
}

export async function buildStatus(ctx: AppContext, run: CommandRunner = defaultRun): Promise<StatusSnapshot> {
	const now = Date.now();
	if (statusCache !== null && now - statusCache.at < STATUS_CACHE_MS) {
		return { ...statusCache.value, activeJob: activeJobOf(ctx), hfTokenSet: readHfToken(ctx) !== null };
	}
	const [gpuResult, dockerResult] = await Promise.all([
		run([
			"nvidia-smi",
			"--query-gpu=index,name,memory.used,memory.total,utilization.gpu,utilization.memory,temperature.gpu,power.draw,power.limit",
			"--format=csv,noheader,nounits",
		]),
		run(["docker", "info"]),
	]);
	const imageResult = await run(["docker", "image", "inspect", ctx.settings.sglang.image]);
	const gpus = gpuResult.exitCode === 0 ? parseGpus(gpuResult.stdout) : [];
	const cpu = readCpu();
	const memory = readMemory();
	const value: StatusSnapshot = {
		web: { authenticated: true },
		host: {
			docker: dockerResult.exitCode === 0,
			nvidia: gpuResult.exitCode === 0 && gpus.length > 0,
			bun: Bun.version,
			cpuPercent: cpu.cpuPercent,
			cpuCores: cpu.cpuCores,
			load1: cpu.load1,
			memUsedMb: memory.memUsedMb,
			memTotalMb: memory.memTotalMb,
		},
		gpus,
		models: probeModels(ctx),
		image: { present: imageResult.exitCode === 0 },
		hfTokenSet: readHfToken(ctx) !== null,
		activeJob: activeJobOf(ctx),
	};
	statusCache = { at: now, value };
	return value;
}

export function registerCoreRoutes(router: Router, ctx: AppContext, deps: CoreDeps = {}): void {
	const run = deps.run ?? defaultRun;

	router.add("GET", "/healthz", () => json({ ok: true }), { public: true });

	router.add(
		"POST",
		"/api/login",
		async (req, _params, _ctx, info) => {
			const payload = await body<{ password?: unknown }>(req);
			const password = typeof payload?.password === "string" ? payload.password : "";
			const result = await ctx.auth.login(password, info.clientIp);
			if ("error" in result) {
				const status = result.error === "locked" ? 429 : 401;
				return json({ error: result.error }, status);
			}
			const maxAge = Math.max(0, Math.floor(ctx.settings.web.sessionHours * 3600));
			return json({ ok: true }, 200, { "set-cookie": sessionCookie(result.token, maxAge) });
		},
		{ public: true },
	);

	router.add("POST", "/api/logout", async (req) => {
		const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
		if (token !== undefined) await ctx.auth.logout(token);
		return json({ ok: true }, 200, { "set-cookie": CLEAR_COOKIE });
	});

	router.add("GET", "/api/session", async (req) => {
		const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
		const authenticated = await ctx.auth.validate(token);
		return json({ authenticated, expiresAt: authenticated ? ctx.auth.expiry(token) : null });
	});

	router.add("GET", "/api/status", async () => json(await buildStatus(ctx, run)));

	router.add("GET", "/api/events", (req) => ctx.sse.stream(req));

	router.add("GET", "/api/setup/log", async (req) => {
		const name = new URL(req.url).searchParams.get("name") ?? "";
		const text = await readSetupLog(ctx, name);
		return text === null ? json({ error: "not found" }, 404) : json({ name, text });
	});

	router.add("POST", "/api/setup/host", async () => {
		const sudo = await run(["sudo", "-n", "true"]);
		if (sudo.exitCode !== 0) {
			return json(
				{
					error:
						"Host setup runs during bootstrap.sh because it needs root, and this web service has no passwordless sudo. Re-run 'bash bootstrap.sh' from a terminal; follow logs/install-deps.log in the Setup log viewer.",
				},
				409,
			);
		}
		return startSetup(ctx, "setup-host", "01-install-deps.sh", {}, DEFAULT_SCRIPT_TIMEOUT_MS);
	});

	router.add("POST", "/api/setup/hf-token", async (req) => {
		const payload = await body<{ token?: unknown }>(req);
		const token = typeof payload?.token === "string" ? payload.token.trim() : "";
		if (token.length === 0) return json({ error: "token is required" }, 400);
		writeHfToken(ctx, token);
		return json({ ok: true, hfTokenSet: true });
	});

	router.add("POST", "/api/setup/models", () => {
		const token = readHfToken(ctx);
		return startSetup(ctx, "setup-models", "02-fetch-models.sh", {}, MODEL_DOWNLOAD_TIMEOUT_MS, token === null ? undefined : { HF_TOKEN: token });
	});

	router.add("POST", "/api/setup/image", () => startSetup(ctx, "setup-image", "03-build-image.sh", {}, DEFAULT_SCRIPT_TIMEOUT_MS));

	router.add("GET", "/api/jobs", () => json({ items: ctx.store.listJobs() }));

	router.add("GET", "/api/jobs/:id", (_req, params) => {
		const job = ctx.store.getJob(params.id ?? "");
		return job === null ? json({ error: "not found" }, 404) : json(job);
	});

	router.add("GET", "/api/jobs/:id/log", (req, params) => {
		const url = new URL(req.url);
		const raw = Number(url.searchParams.get("offset") ?? "0");
		const offset = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
		const { lines, nextOffset } = ctx.store.getJobLogs(params.id ?? "", offset);
		return json({ offset: nextOffset, lines });
	});

	router.add("GET", "/api/logs", (req) => {
		const url = new URL(req.url);
		const raw = Number(url.searchParams.get("offset") ?? "0");
		const offset = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
		const { lines, nextOffset } = ctx.store.getJobLogsAll(offset);
		return json({ offset: nextOffset, lines });
	});
}
