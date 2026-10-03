import { mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { Auth } from "./auth.ts";
import { loadArms, loadOverrides, loadSettings, resolvePaths, resolveRoot, type Paths } from "./config.ts";
import type { AppContext, BenchmarkEngineLike, CaseServiceLike } from "./context.ts";
import { Store } from "./db.ts";
import { errorMessage, Logger } from "./logger.ts";
import { JobManager } from "./pipeline/jobs.ts";
import { MetricsCollector, parseGpuIds, type MetricsCollectorLike } from "./pipeline/metrics.ts";
import { DockerSglangController, type SglangController } from "./pipeline/sglang.ts";
import { Router } from "./router.ts";
import { buildStatus } from "./routes/core.ts";
import { registerRoutes } from "./routes/index.ts";
import { SseHub } from "./sse.ts";
import { ensureTls } from "./tls.ts";
import type { Arm, CasesOverrides, Settings } from "./types.ts";

interface CaseDeps {
	paths: Paths;
	store: Store;
	settings: Settings;
	arms: Arm[];
	overrides: CasesOverrides;
}

interface EngineDeps extends CaseDeps {
	sse: SseHub;
	jobs: JobManager;
	cases: CaseServiceLike | null;
	sglang: SglangController;
	metrics: MetricsCollectorLike;
}

type CaseServiceCtor = new (paths: Paths, settings: Settings, overrides: CasesOverrides) => CaseServiceLike;
type BenchmarkEngineCtor = new (deps: EngineDeps) => BenchmarkEngineLike;

async function loadCaseService(deps: CaseDeps, logger: Logger): Promise<CaseServiceLike | null> {
	const specifier = "./pipeline/cases.ts";
	try {
		const mod = (await import(specifier)) as { CaseService?: CaseServiceCtor };
		if (mod.CaseService === undefined) return null;
		return new mod.CaseService(deps.paths, deps.settings, deps.overrides);
	} catch (err) {
		logger.error("case service unavailable", { error: errorMessage(err) });
		return null;
	}
}

async function loadBenchmarkEngine(deps: EngineDeps, logger: Logger): Promise<BenchmarkEngineLike | null> {
	const specifier = "./pipeline/engine.ts";
	try {
		const mod = (await import(specifier)) as { BenchmarkEngine?: BenchmarkEngineCtor };
		if (mod.BenchmarkEngine === undefined) return null;
		return new mod.BenchmarkEngine(deps);
	} catch (err) {
		logger.error("benchmark engine unavailable", { error: errorMessage(err) });
		return null;
	}
}

function resolveTlsHost(): string {
	const fromEnv = process.env.H3BENCH_TLS_HOST;
	if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv.trim();
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family === "IPv4" && !entry.internal) return entry.address;
		}
	}
	return "127.0.0.1";
}

function printPasswordBanner(password: string): void {
	const line = "=".repeat(56);
	process.stdout.write(`\n${line}\nh3bench initial password (shown once, store it now):\n\n    ${password}\n\n${line}\n\n`);
}

async function main(): Promise<void> {
	const root = resolveRoot();
	const paths = resolvePaths(root);
	for (const dir of [paths.data, paths.logs, paths.secrets, paths.models, paths.outputs, paths.media]) {
		mkdirSync(dir, { recursive: true });
	}
	const settings = loadSettings(root);
	const arms = loadArms(root);
	const overrides = loadOverrides(root);

	const password = Auth.ensurePassword(paths.secrets);
	if (password.created && password.password !== undefined) printPasswordBanner(password.password);

	const tlsHost = resolveTlsHost();
	const tls = await ensureTls(paths.secrets, tlsHost);

	const store = Store.open(paths.dbPath);
	const logger = new Logger(store);
	const sse = new SseHub();
	const jobs = new JobManager(store, sse);
	jobs.resumeOnBoot();
	const auth = new Auth(store, settings, paths.secrets);

	const caseDeps: CaseDeps = { paths, store, settings, arms, overrides };
	const cases = await loadCaseService(caseDeps, logger);
	const sglang = new DockerSglangController({ settings, paths });
	const metrics = new MetricsCollector({
		intervalMs: settings.benchmark.vramSampleMs,
		gpuIds: parseGpuIds(settings.gpus.h3),
	});
	const engine = await loadBenchmarkEngine({ ...caseDeps, sse, jobs, cases, sglang, metrics }, logger);

	const ctx: AppContext = { settings, arms, overrides, paths, store, auth, sse, jobs, cases, engine };
	const router = new Router(ctx);
	registerRoutes(router, ctx);

	const server = Bun.serve({
		hostname: settings.web.host,
		port: settings.web.port,
		idleTimeout: 0,
		tls: { cert: Bun.file(tls.cert), key: Bun.file(tls.key) },
		fetch: (req, server) => router.handle(req, server.requestIP(req)?.address ?? "unknown"),
	});

	logger.info("h3bench web listening", {
		url: `https://${settings.web.host}:${settings.web.port}`,
		pid: process.pid,
	});

	const statusInterval = setInterval(() => {
		void buildStatus(ctx)
			.then((snapshot) => {
				sse.emit({
					type: "status",
					gpus: snapshot.gpus,
					docker: snapshot.host.docker,
					models: snapshot.models,
					activeJob: snapshot.activeJob,
				});
			})
			.catch(() => {});
	}, 10_000);

	const shutdown = (signal: string): void => {
		logger.info("shutting down", { signal });
		clearInterval(statusInterval);
		server.stop(true);
		store.close();
		process.exit(0);
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
	new Logger().error("fatal", { error: errorMessage(err) });
	process.exit(1);
});
