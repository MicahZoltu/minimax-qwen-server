import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Auth } from "./auth.ts";
import { hostScriptPath, loadConfig, resolveRoot, type Paths } from "./config.ts";
import { createContext, type AppContext, type DispatcherHandle } from "./context.ts";
import { Store, newId } from "./db.ts";
import { createLaunchSecrets } from "./launch-secrets.ts";
import { Logger, parseLogLevel } from "./logger.ts";
import { FileSecretsStore, MemorySecretsStore, type SecretsStore } from "./secrets.ts";
import {
	DbSettingsStore,
	staticSettingsStore,
	unconfiguredSettingsWarnings,
	type RuntimeSettingsStore,
	type SettingsProvider,
} from "./settings.ts";
import { createBillingClient } from "./massed/billing.ts";
import { createMassedClient } from "./massed/client.ts";
import { isMassedError } from "./massed/types.ts";
import { ComfyAdapter } from "./models/comfy.ts";
import { H3Adapter } from "./models/h3.ts";
import { QwenAdapter } from "./models/qwen.ts";
import type { OutputRecorder } from "./models/support.ts";
import { HostAdmission, SshHostStatusProvider } from "./queue/admission.ts";
import { MutablePrerequisiteState } from "./provisioner/prerequisites.ts";
import {
	QueueDispatcher,
	type AdapterRegistry,
	type InstanceState,
	type QueuePresenter,
} from "./queue/dispatcher.ts";
import { DbQueueStore } from "./queue/store.ts";
import { createProvisioner, ProvisionError } from "./provisioner/instance.ts";
import { createWatchdog, storeActivity, TeardownGate } from "./provisioner/watchdog.ts";
import { BunCommandRunner, isSshError, SshCliTransport, SshError, defaultSleep } from "./remote/ssh.ts";
import { BunProcessSpawner, TunnelManager } from "./remote/tunnel.ts";
import { registerRoutes } from "./routes/index.ts";
import {
	authorizeComfyWebSocket,
	comfyWebSocketHandler,
	isComfyWebSocketPath,
	type ComfyWebSocketData,
} from "./routes/comfy-websocket.ts";
import { handleComfyProxy } from "./routes/tools.ts";
import { errorResponse, toJobView } from "./routes/shared.ts";
import { reconcileOutputs } from "./outputs/reconcile.ts";
import type { FileAccess } from "./router.ts";
import { createVolumeStore } from "./storage/volumes.ts";
import { SseHub } from "./sse.ts";
import type {
	Admission,
	BillingClient,
	ExclusiveGate,
	InstanceRecord,
	InstanceStatus,
	MassedClient,
	ModelAdapter,
	ModelId,
	Output,
	OutputRef,
	Provisioner,
	QueueStore,
	Settings,
	SshTarget,
	SshTransport,
	Tunnel,
	TunnelHandle,
	TunnelName,
	TunnelSpec,
	VolumeStore,
	Watchdog,
} from "./types.ts";

export interface TunnelControllerLike extends Tunnel {
	sync(record: InstanceRecord | null): Promise<void>;
}

export interface AppDeps {
	settings: Settings;
	settingsStore?: RuntimeSettingsStore;
	secrets?: SecretsStore;
	paths: Paths;
	webDir?: string;
	files?: FileAccess;
	logger: Logger;
	store?: Store;
	auth?: Auth;
	sse?: SseHub;
	massed?: MassedClient;
	billing?: BillingClient;
	volumes?: VolumeStore;
	ssh?: SshTransport;
	tunnels?: TunnelControllerLike;
	queue?: QueueStore;
	admission?: Admission;
	dispatcher?: DispatcherHandle;
	adapters?: AdapterRegistry;
	provisioner?: Provisioner;
	watchdog?: Watchdog;
	launchSecrets?: ReturnType<typeof createLaunchSecrets>;
	prerequisites?: MutablePrerequisiteState;
	fetch: typeof fetch;
	now: () => number;
	adminPassword?: string;
	statusIntervalMs?: number;
}

export interface App {
	context: AppContext;
	start(): void;
	stop(): Promise<void>;
	tick(): Promise<void>;
}

// The config loader reports invalid input with a plain Error, so this distinguishes that expected failure from a subclass (for example TypeError) that signals a programming error.
function isPlainError(error: unknown): error is Error {
	return error instanceof Error && error.constructor === Error;
}

export interface UnhandledRejectionDeps {
	logger: Logger;
	exit(code: number): void;
}

function rejectionKind(reason: unknown): string {
	if (reason instanceof Error) return reason.name;
	return typeof reason;
}

// An unhandled rejection leaves the process in an unknown state, so the supervisor is asked to restart it instead of letting the service wedge while holding the GPU instance.
// Only the rejection's class name is logged because an arbitrary rejection message can contain secret-bearing request detail.
export function handleUnhandledRejection(
	reason: unknown,
	deps: UnhandledRejectionDeps,
): void {
	deps.logger.error("unhandled promise rejection", { reasonType: rejectionKind(reason) });
	deps.exit(1);
}

class TunnelController implements TunnelControllerLike {
	private manager: TunnelManager | null = null;
	private key = "";

	constructor(
		private readonly baseSettings: Settings,
		private readonly logger: Logger,
		private readonly settingsProvider: SettingsProvider | null = null,
	) {}

	private get settings(): Settings {
		return this.settingsProvider !== null ? this.settingsProvider.get() : this.baseSettings;
	}

	private async ensureManager(target: SshTarget): Promise<TunnelManager> {
		const key = `${target.host}:${target.user}`;
		if (this.manager !== null && this.key === key) return this.manager;
		await this.closeAll();
		const { ssh } = this.settings;
		this.manager = new TunnelManager({
			target,
			security: {
				knownHostsPath: ssh.knownHostsPath,
				connectTimeoutSec: ssh.connectTimeoutSec,
				keepaliveSec: ssh.keepaliveSec,
			},
			tunnels: ssh.tunnels,
			spawner: new BunProcessSpawner(),
			sleep: defaultSleep,
			controlPath: join(tmpdir(), `control-ssh-${process.pid}-${randomUUID().slice(0, 8)}`),
		});
		this.key = key;
		return this.manager;
	}

	// The ssh tunnel manager reports every failure by throwing a plain Error; this boundary translates that expected failure into SshError so callers classify it, while a subclass (a programming error) propagates.
	private async spawn(start: () => Promise<TunnelHandle>): Promise<TunnelHandle> {
		try {
			return await start();
		} catch (error) {
			if (!isPlainError(error)) throw error;
			throw new SshError(error.message, { cause: error });
		}
	}

	async openNamed(target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		const manager = await this.ensureManager(target);
		return this.spawn(() => manager.start(name));
	}

	async open(spec: TunnelSpec): Promise<TunnelHandle> {
		const manager = this.manager;
		if (manager === null) throw new Error("tunnels are not open");
		return this.spawn(() => manager.open(spec));
	}

	async sync(record: InstanceRecord | null): Promise<void> {
		const { ssh } = this.settings;
		if (
			record === null ||
			record.status !== "ready" ||
			record.ip === null ||
			ssh.privateKeyPath === null
		) {
			await this.closeAll();
			return;
		}
		const target: SshTarget = {
			host: record.ip,
			user: record.sshUser ?? ssh.user,
			port: ssh.port,
			privateKeyPath: ssh.privateKeyPath,
		};
		for (const name of ["comfyui", "h3", "qwen"] as const) {
			// Each tunnel is attempted independently: one forwarding failure must not prevent the others from coming up, and the failure is surfaced through the logger rather than swallowed.
			try {
				await this.openNamed(target, name);
			} catch (error) {
				if (!isSshError(error)) throw error;
				this.logger.warn("tunnel start failed", {
					name,
					error: error.message,
				});
			}
		}
	}

	async closeAll(): Promise<void> {
		const manager = this.manager;
		this.manager = null;
		this.key = "";
		if (manager !== null) await manager.closeAll();
	}
}

function toOutputRef(output: Output): OutputRef {
	return {
		id: output.id,
		jobId: output.jobId,
		ownerUserId: output.ownerUserId,
		model: output.model,
		filename: output.filename,
		mime: output.mime,
		sizeBytes: output.sizeBytes,
		state: output.state,
		localPath: output.localPath,
		persistentPath: output.persistentPath,
		createdAt: output.createdAt,
	};
}

function createAdapters(
	settingsProvider: SettingsProvider,
	recorder: OutputRecorder,
	fetchImpl: typeof fetch,
): AdapterRegistry {
	const tunnel = (name: TunnelName): number => settingsProvider.get().ssh.tunnels[name];
	const adapters: Record<ModelId, ModelAdapter> = {
		h3: new H3Adapter({
			recorder,
			baseUrl: () => `http://127.0.0.1:${tunnel("h3")}`,
			port: () => tunnel("h3"),
			fetch: fetchImpl,
		}),
		qwen: new QwenAdapter({
			recorder,
			baseUrl: () => `http://127.0.0.1:${tunnel("qwen")}`,
			port: () => tunnel("qwen"),
			fetch: fetchImpl,
		}),
		comfy: new ComfyAdapter({
			recorder,
			baseUrl: () => `http://127.0.0.1:${tunnel("comfyui")}`,
			port: () => tunnel("comfyui"),
			fetch: fetchImpl,
		}),
	};
	return { get: (model) => adapters[model] };
}

function createPresenter(store: Store): QueuePresenter {
	return { queue: () => store.listJobs().map((job) => toJobView(store, job)) };
}

function createInstanceState(provisioner: Provisioner, gate: ExclusiveGate): InstanceState {
	return {
		status: () => provisioner.current()?.status ?? "absent",
		exclusive: () => gate.exclusive(),
		ensureInstance: () => provisioner.ensureInstance(),
	};
}

function collectFiles(root: string, dir: string = root, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) collectFiles(root, full, out);
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

function createFileAccess(): FileAccess {
	return {
		exists: (path) => existsSync(path),
		readFile: async (path) => readFileSync(path),
		streamFile: (path) => {
			const file = Bun.file(path);
			return { stream: file.stream(), size: file.size };
		},
		listFiles: (root) => (existsSync(root) ? collectFiles(root) : []),
	};
}

export async function buildApp(deps: AppDeps): Promise<App> {
	const { settings, paths } = deps;
	const logger = deps.logger;
	const settingsStore = deps.settingsStore ?? staticSettingsStore(settings);
	const secrets = deps.secrets ?? new MemorySecretsStore();
	const store = deps.store ?? Store.open(paths.dbPath);
	const auth =
		deps.auth ??
		new Auth(store, {
			settingsProvider: settingsStore,
		});
	const sse = deps.sse ?? new SseHub();
	const massedConfig = {
		baseUrl: settings.massed.baseUrl,
		token: settings.massed.token,
		baseUrlProvider: () => settingsStore.get().massed.baseUrl,
		tokenProvider: () => settingsStore.get().massed.token,
		launchTimeoutProvider: () => settingsStore.get().massed.launchTimeoutSec * 1000,
	};
	const httpDeps = { fetch: deps.fetch, sleep: defaultSleep, random: Math.random };
	const massed = deps.massed ?? createMassedClient(massedConfig, logger, httpDeps);
	const billing = deps.billing ?? createBillingClient({ config: massedConfig, deps: httpDeps });
	const ssh =
		deps.ssh ??
		new SshCliTransport({
			knownHostsPath: settings.ssh.knownHostsPath,
			connectTimeoutSec: settings.ssh.connectTimeoutSec,
			keepaliveSec: settings.ssh.keepaliveSec,
			runner: new BunCommandRunner(),
			sleep: defaultSleep,
			securityProvider: () => {
				const current = settingsStore.get().ssh;
				return {
					knownHostsPath: current.knownHostsPath,
					connectTimeoutSec: current.connectTimeoutSec,
					keepaliveSec: current.keepaliveSec,
				};
			},
		});
	const volumes =
		deps.volumes ??
		createVolumeStore(
			massedConfig,
			{
				store,
				persistentMount: settings.storage.persistentMount,
				persistentMountProvider: () => settingsStore.get().storage.persistentMount,
				sleep: defaultSleep,
				now: deps.now,
				logger,
			},
			httpDeps,
		);
	const tunnels = deps.tunnels ?? new TunnelController(settings, logger, settingsStore);
	const gate = new TeardownGate();
	const queue = deps.queue ?? new DbQueueStore(store);
	const launchSecrets =
		deps.launchSecrets ??
		createLaunchSecrets({
			hfTokenProvider: () => secrets.read("hfToken"),
			clock: deps.now,
			randomToken: () => randomBytes(32).toString("hex"),
		});
	const prerequisites = deps.prerequisites ?? new MutablePrerequisiteState();
	const hostStatus = new SshHostStatusProvider({
		transport: ssh,
		statusScript: () => {
			const current = settingsStore.get().host;
			return hostScriptPath(current.payloadDir, current.statusScript);
		},
	});
	const admission = deps.admission ?? new HostAdmission(hostStatus);
	const recorder: OutputRecorder = {
		record: (input) => toOutputRef(store.upsertOutput(input)),
	};
	const adapters = deps.adapters ?? createAdapters(settingsStore, recorder, deps.fetch);
	const provisioner =
		deps.provisioner ??
		createProvisioner({
			store,
			massed,
			volumes,
			ssh,
			tunnels,
			settings,
			settingsProvider: settingsStore,
			hub: sse,
			logger,
			clock: deps.now,
			sleep: defaultSleep,
			random: Math.random,
			sessionId: newId(),
			launchSecrets,
		});
	const watchdog =
		deps.watchdog ??
		createWatchdog({
			queue,
			activity: storeActivity(store),
			hub: sse,
			provisioner,
			settings,
			settingsProvider: settingsStore,
			gate,
			ssh,
			logger,
			clock: deps.now,
			sleep: defaultSleep,
		});
	ssh.on("close", () => {
		logger.warn("ssh transport closed; instance may be lost");
	});
	const dispatcher =
		deps.dispatcher ??
		new QueueDispatcher({
			store: queue,
			admission,
			adapters,
			instance: createInstanceState(provisioner, gate),
			hub: sse,
			presenter: createPresenter(store),
			logger,
			fetch: deps.fetch,
			clock: deps.now,
			settingsProvider: settingsStore,
			config: {
				outputsDir: paths.outputs,
				resumeInterrupted: true,
			},
		});

	const webDir = deps.webDir ?? join(paths.control, "src", "web");
	const files = deps.files ?? createFileAccess();
	const context = createContext({
		settings,
		settingsStore,
		secrets,
		paths,
		webDir,
		files,
		logger,
		store,
		auth,
		sse,
		massed,
		billing,
		volumes,
		ssh,
		tunnels,
		queue,
		admission,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		launchSecrets,
		prerequisites,
		fetch: deps.fetch,
		now: deps.now,
	});
	registerRoutes(context.router);

	const reconciliation = reconcileOutputs({
		store,
		fileExists: (path) => files.exists(path),
		nowIso: () => new Date(deps.now()).toISOString(),
	});
	if (reconciliation.lost > 0 || reconciliation.recovered > 0) {
		logger.warn("output reconciliation updated incomplete rows", {
			checked: reconciliation.checked,
			recovered: reconciliation.recovered,
			lost: reconciliation.lost,
		});
	}
	store.markRunningJobsInterrupted();
	const bootstrap = await auth.bootstrapAdmin(deps.adminPassword);
	if (bootstrap !== null) {
		logger.credential("initial admin password generated", {
			username: bootstrap.user.username,
			password: bootstrap.password,
		});
	}
	// The startup probe is advisory: a failed or rejected probe is surfaced but must not stop the control plane from serving, so the boot continues and the failure is logged.
	void context
		.reprobe()
		.then((report) => {
			if (!report.ok) {
				logger.warn("startup prerequisite probe reported problems", {
					items: report.items.filter((item) => !item.ok).map((item) => item.name),
				});
			}
		})
		.catch((error) => {
			if (!isMassedError(error)) throw error;
			logger.warn("startup prerequisite probe failed", { error: error.message });
		});
	if (provisioner.current() !== null) {
		try {
			await provisioner.refresh();
		} catch (err) {
			if (!(err instanceof ProvisionError)) throw err;
			logger.warn("instance refresh on boot failed", { error: err.message });
		}
	}

	let statusTimer: ReturnType<typeof setInterval> | null = null;
	let lastStatus: InstanceStatus | "absent" | null = null;

	const tick = async (): Promise<void> => {
		const record = provisioner.current();
		// Tunnel reconciliation runs on a timer: a transient failure is surfaced and retried on the next tick rather than tearing down the loop.
		try {
			await tunnels.sync(record);
		} catch (error) {
			if (!isSshError(error)) throw error;
			logger.warn("tunnel sync failed", { error: error.message });
		}
		const status = record?.status ?? "absent";
		if (status !== "absent" && status !== lastStatus) {
			lastStatus = status;
			sse.emit({ type: "instance.status", status });
		}
	};

	return {
		context,
		start() {
			dispatcher.start();
			watchdog.start();
			if (statusTimer === null) {
				statusTimer = setInterval(() => {
					void tick();
				}, deps.statusIntervalMs ?? 5000);
			}
		},
		async stop() {
			dispatcher.stop();
			watchdog.stop();
			if (statusTimer !== null) {
				clearInterval(statusTimer);
				statusTimer = null;
			}
			await tunnels.closeAll();
		},
		tick,
	};
}

export async function main(): Promise<void> {
	const logger = new Logger(parseLogLevel(process.env.CONTROL_LOG_LEVEL), (line) => process.stdout.write(line));
	process.on("unhandledRejection", (reason) => {
		handleUnhandledRejection(reason, { logger, exit: (code) => process.exit(code) });
	});
	let config: ReturnType<typeof loadConfig>;
	// Configuration is a precondition for every downstream dependency, so a load failure exits non-zero rather than booting a partially configured control plane.
	try {
		config = loadConfig(resolveRoot(), {
			warn: (message, fields) => logger.warn(message, fields),
		});
	} catch (error) {
		if (!isPlainError(error)) throw error;
		logger.error("configuration failed", { error: error.message });
		process.exitCode = 1;
		return;
	}
	const secrets = new FileSecretsStore(config.paths.secrets);
	const store = Store.open(config.paths.dbPath);
	let settingsStore: DbSettingsStore;
	let settings: Settings;
	// The settings store re-validates the persisted runtime document when it opens, so a stored document that fails validation after a deploy exits non-zero with the same structured log as a configuration failure rather than a raw stack trace.
	try {
		settingsStore = new DbSettingsStore(
			store,
			config.deployment,
			secrets,
			config.paths.secrets,
			config.runtime,
			(message, fields) => logger.warn(message, fields),
		);
		settings = settingsStore.get();
	} catch (error) {
		if (!isPlainError(error)) throw error;
		logger.error("runtime settings are invalid", { error: error.message });
		process.exitCode = 1;
		return;
	}
	// A fresh install boots healthy with placeholder runtime settings and configures them through the admin UI, so these are advisory warnings rather than a startup failure.
	for (const warning of unconfiguredSettingsWarnings(settings)) {
		logger.warn("runtime settings are not fully configured", { warning });
	}
	const app = await buildApp({
		settings,
		settingsStore,
		secrets,
		paths: config.paths,
		logger,
		fetch,
		now: Date.now,
	});
	app.start();
	const server = Bun.serve<ComfyWebSocketData>({
		hostname: config.deployment.host,
		port: config.deployment.port,
		idleTimeout: 0,
		websocket: comfyWebSocketHandler,
		fetch: async (req, srv) => {
			const url = new URL(req.url);
			if (isComfyWebSocketPath(url.pathname)) {
				const authorization = await authorizeComfyWebSocket(req, url, {
					validate: (token) => app.context.auth.validate(token),
					publicOrigin: app.context.settings.web.publicOrigin,
					comfyPort: app.context.settings.ssh.tunnels.comfyui,
				});
				if (authorization.kind === "reject") return authorization.response;
				app.context.watchdog.touch(authorization.user.id, "ui");
				if (srv.upgrade(req, { data: authorization.data })) return;
				return errorResponse("websocket upgrade failed", 400);
			}
			if (url.pathname === "/comfy" || url.pathname.startsWith("/comfy/")) {
				return handleComfyProxy(req, app.context);
			}
			const ip = srv.requestIP(req)?.address ?? "unknown";
			return app.context.router.handle(req, ip);
		},
	});
	logger.info("control plane listening", {
		host: config.deployment.host,
		port: server.port,
	});

	let shuttingDown = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info("shutting down", { signal });
		await app.stop();
		server.stop(true);
		app.context.store.close();
	};
	process.on("SIGINT", () => {
		void shutdown("SIGINT");
	});
	process.on("SIGTERM", () => {
		void shutdown("SIGTERM");
	});
}

if (import.meta.main) {
	await main();
}
