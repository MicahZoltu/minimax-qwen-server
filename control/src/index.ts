import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountsStore, type AccountsStore } from "./accounts.ts";
import { createActivityRing } from "./activity.ts";
import { Auth } from "./auth.ts";
import {
	LISTEN_HOST,
	LISTEN_PORT,
	hostScriptPath,
	legacyStoreBootRefusal,
	loadConfig,
	resolveRoot,
	type Paths,
} from "./config.ts";
import {
	CONTROL_SSH_KEY_SUFFIX_ENV,
	MAX_CONCURRENT_CONTENT_STREAMS,
	MAX_MEDIA_BYTES,
	MAX_TELA_BODY_BYTES,
	controlConstants,
	type ControlConstants,
} from "./constants.ts";
import { createConfigFileAccess, type ConfigFileAccess } from "./config-files.ts";
import { createContentProxy, type ContentProxy } from "./content-proxy.ts";
import { createContext, type AppContext, type DispatcherHandle } from "./context.ts";
import { createInstanceRecordStore, type InstanceRecordStore } from "./instance-record.ts";
import { createLegacyStoreReader, migrateLegacyConfiguration, removeLegacyStore } from "./legacy-migration.ts";
import { createJobStore, type JobStore } from "./jobs.ts";
import { Logger, errorMessage, parseLogLevel } from "./logger.ts";
import { createLogBuffer, type LogBuffer } from "./log-buffer.ts";
import { createLoginAttempts } from "./login-attempts.ts";
import { createSessionStore, type SessionStore } from "./sessions.ts";
import { createTelaApiKey, type TelaApiKey } from "./tela-api-key.ts";
import { handleUnhandledRejection } from "./unhandled-rejection.ts";
import { FileSecretsStore, MemorySecretsStore, type SecretsStore } from "./secrets.ts";
import {
	createRuntimeSettingsStore,
	staticSettingsStore,
	placeholderOriginWarning,
	unconfiguredSettingsWarnings,
	type RuntimeSettingsStore,
	type SettingsProvider,
} from "./settings.ts";
import { createBillingClient } from "./massed/billing.ts";
import { createMassedClient } from "./massed/client.ts";
import { MassedHttp } from "./massed/http.ts";
import { CANDIDATE_TOKEN_TIMEOUT_MS, candidateTokenReads, checkMassedToken } from "./massed/token-check.ts";
import { isMassedError } from "./massed/types.ts";
import {
	HUGGING_FACE_CHECK_TIMEOUT_MS,
	checkHuggingFaceToken,
	createHuggingFaceProbe,
	huggingFaceRepositoryChecks,
} from "./hugging-face.ts";
import { TelaAdapter, createTelaHealthProbe } from "./models/tela.ts";
import { engineExcerptDeadline } from "./models/support.ts";
import { HostAdmission, SshHostStatusProvider } from "./queue/admission.ts";
import { MutableControlKeyRegistrationState, controlKeyNameForSuffix } from "./provisioner/control-key.ts";
import { MutablePrerequisiteState } from "./provisioner/prerequisites.ts";
import {
	QueueDispatcher,
	type AdapterRegistry,
	type InstanceState,
	type QueuePresenter,
} from "./queue/dispatcher.ts";
import { createHostDelivery, hostStateRecordPath } from "./provisioner/host-delivery.ts";
import { createProvisioner, ProvisionError } from "./provisioner/instance.ts";
import { createWatchdog, TeardownGate } from "./provisioner/watchdog.ts";
import { BunCommandRunner, SshCliTransport, SshError, defaultSleep, isSshError, resolveSshUser } from "./remote/ssh.ts";
import { BunProcessSpawner, TunnelManager, tunnelManagerKey } from "./remote/tunnel.ts";
import { registerRoutes } from "./routes/index.ts";
import { isPlainError } from "./routes/settings.ts";
import { toJobView } from "./routes/shared.ts";
import { createTelaFacade, isTelaPath } from "./routes/tela.ts";
import { TELA_MODEL } from "./model-identity.ts";
import { createStagedInputBytes, createStagedInputDiscarder, type StagedInputBytes } from "./staged-inputs.ts";
import { requestUrl, type FileAccess } from "./router.ts";
import { SseHub } from "./sse.ts";
import type {
	Admission,
	BillingClient,
	CredentialTester,
	EngineHealthProbe,
	ExclusiveGate,
	InstanceRecord,
	InstanceStatus,
	MassedClient,
	ModelAdapter,
	ModelId,
	Provisioner,
	Settings,
	SshTarget,
	SshTransport,
	Tunnel,
	TunnelHandle,
	TunnelName,
	Watchdog,
} from "./types.ts";

export interface TunnelControllerLike extends Tunnel {
	sync(record: InstanceRecord | null): Promise<void>;
}

export interface AppDeps {
	settings: Settings;
	constants: ControlConstants;
	settingsStore?: RuntimeSettingsStore;
	secrets?: SecretsStore;
	accounts?: AccountsStore;
	sessions?: SessionStore;
	configFiles?: ConfigFileAccess;
	paths: Paths;
	webDir?: string;
	files?: FileAccess;
	logger: Logger;
	// Must be the same buffer the logger's retain sink writes into, because `GET /api/logs` serves only this buffer.
	logs: LogBuffer;
	contentProxy?: ContentProxy;
	records?: InstanceRecordStore;
	stagedInputs?: StagedInputBytes;
	auth?: Auth;
	sse?: SseHub;
	massed?: MassedClient;
	billing?: BillingClient;
	credentials?: CredentialTester;
	ssh?: SshTransport;
	tunnels?: TunnelControllerLike;
	queue?: JobStore;
	admission?: Admission;
	dispatcher?: DispatcherHandle;
	adapters?: AdapterRegistry;
	provisioner?: Provisioner;
	watchdog?: Watchdog;
	engine?: EngineHealthProbe;
	telaApiKey?: TelaApiKey;
	prerequisites?: MutablePrerequisiteState;
	fetch: typeof fetch;
	now: () => number;
	adminPassword?: string;
	statusIntervalMs?: number;
}

export interface App {
	context: AppContext;
	// The one HTTP entrypoint: a /tela path takes the façade's bearer stack and every other path the session router, so an embedding that serves this handler serves both.
	handle(req: Request, clientIp?: string): Promise<Response>;
	start(): void;
	stop(): Promise<void>;
	tick(): Promise<void>;
	// Boot recovery is queued ahead of any provisioning request and returns without waiting for the refresh: an instance refresh can poll through the registration grace, and the control plane answers requests while it runs.
	recoverInstance(): Promise<void>;
}

class TunnelController implements TunnelControllerLike {
	private manager: TunnelManager | null = null;
	private key = "";

	constructor(
		private readonly baseSettings: Settings,
		private readonly constants: ControlConstants,
		private readonly logger: Logger,
		private readonly settingsProvider: SettingsProvider | null = null,
	) {}

	private get settings(): Settings {
		return this.settingsProvider !== null ? this.settingsProvider.get() : this.baseSettings;
	}

	private async ensureManager(target: SshTarget): Promise<TunnelManager> {
		const key = tunnelManagerKey(target);
		if (this.manager !== null && this.key === key) return this.manager;
		await this.closeAll();
		const ssh = this.constants.ssh;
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

	// The provisioner retries a tunnel open only for SshError and tears the instance down after the last failure, so every failure in opening a tunnel — manager start, closeAll, and socket cleanup — is translated into SshError here instead of escaping unclassified and stranding the instance.
	private async spawn(start: () => Promise<TunnelHandle>): Promise<TunnelHandle> {
		try {
			return await start();
		} catch (error) {
			if (error instanceof SshError) throw error;
			throw new SshError(errorMessage(error), { cause: error });
		}
	}

	async openNamed(target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		return this.spawn(async () => {
			const manager = await this.ensureManager(target);
			return manager.start(name);
		});
	}

	// A record has a tunnel target only while it names a ready instance whose address and vendor id are known and a private key is stored.
	private tunnelTarget(record: InstanceRecord | null): SshTarget | null {
		const privateKeyPath = this.settings.ssh.privateKeyPath;
		if (record === null || record.status !== "ready" || record.ip === null) return null;
		if (record.uuid.length === 0 || privateKeyPath === null) return null;
		return {
			host: record.ip,
			user: resolveSshUser(record.sshUser, this.constants.ssh.user),
			port: this.constants.ssh.port,
			privateKeyPath,
			hostKeyAlias: record.uuid,
		};
	}

	async sync(record: InstanceRecord | null): Promise<void> {
		// The launch path owns the master that openTunnels is waiting on while the instance boots, so a sync in that window must not close it.
		if (record?.status === "booting") return;
		const target = this.tunnelTarget(record);
		if (target === null) {
			await this.closeAll();
			return;
		}
		// The forwarding failure is surfaced through the logger rather than swallowed; the next sync retries it.
		try {
			await this.openNamed(target, TELA_MODEL);
		} catch (error) {
			if (!isSshError(error)) throw error;
			this.logger.warn("tunnel start failed", {
				name: TELA_MODEL,
				error: error.message,
			});
		}
	}

	async closeAll(): Promise<void> {
		const manager = this.manager;
		this.manager = null;
		this.key = "";
		if (manager !== null) await manager.closeAll();
	}
}

function createAdapters(
	telaBaseUrl: () => string,
	fetchImpl: typeof fetch,
	apiKey: () => string | null,
	stagedInputs: StagedInputBytes,
	logger: Logger,
	clock: () => number,
): AdapterRegistry {
	const adapters: Record<ModelId, ModelAdapter> = {
		[TELA_MODEL]: new TelaAdapter({
			baseUrl: telaBaseUrl,
			apiKey,
			fetch: fetchImpl,
			stagedInputs,
			logger,
			excerptReadDeadline: () => engineExcerptDeadline(clock),
		}),
	};
	return { get: (model) => adapters[model] };
}

function createPresenter(queue: JobStore, accounts: AccountsStore): QueuePresenter {
	return { queue: () => queue.list().map((job) => toJobView(accounts, job)) };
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
		listFiles: (root) => collectFiles(root),
	};
}

export async function buildApp(deps: AppDeps): Promise<App> {
	const { settings, constants, paths } = deps;
	const logger = deps.logger;
	const settingsStore = deps.settingsStore ?? staticSettingsStore(settings);
	const secrets = deps.secrets ?? new MemorySecretsStore();
	const configFiles = deps.configFiles ?? createConfigFileAccess();
	const accounts =
		deps.accounts ?? createAccountsStore({ path: paths.usersConfigPath, files: configFiles, now: deps.now });
	// The instance record is the one non-config file the control plane writes, and the file is how a restarted control plane finds the instance it launched.
	const records =
		deps.records ?? createInstanceRecordStore({ path: paths.instancePath, files: configFiles, now: deps.now });
	const stagedInputs = deps.stagedInputs ?? createStagedInputBytes();
	const files = deps.files ?? createFileAccess();
	const sessions = deps.sessions ?? createSessionStore({ now: deps.now });
	const loginAttempts = createLoginAttempts({ now: deps.now });
	const auth =
		deps.auth ??
		new Auth({
			accounts,
			sessions,
			loginAttempts,
			now: deps.now,
			config: {
				sessionHours: constants.web.sessionHours,
				maxLoginAttempts: constants.security.maxLoginAttempts,
				lockoutMinutes: constants.security.lockoutMinutes,
			},
		});
	const sse = deps.sse ?? new SseHub();
	const massedConfig = {
		baseUrl: constants.massed.baseUrl,
		token: settings.massed.token,
		tokenProvider: () => settingsStore.get().massed.token,
		launchTimeoutMs: constants.massed.launchTimeoutSec * 1000,
	};
	const httpDeps = { fetch: deps.fetch, sleep: defaultSleep, random: Math.random };
	const massed = deps.massed ?? createMassedClient(massedConfig, logger, httpDeps);
	const billing = deps.billing ?? createBillingClient(massedConfig, logger, httpDeps);
	const huggingFace = createHuggingFaceProbe({ fetch: deps.fetch, timeoutMs: HUGGING_FACE_CHECK_TIMEOUT_MS });
	// A candidate secret is tested the way the deployment uses it: the Massed token through the same vendor client with the candidate in place of the stored one, and the Hugging Face token against the repositories a launch downloads as the settings stand at the moment of the test.
	const credentials = deps.credentials ?? {
		test: (name, value) => {
			if (name === "massedToken") {
				const http = new MassedHttp({ baseUrl: constants.massed.baseUrl, token: value }, { ...httpDeps, timeoutMs: CANDIDATE_TOKEN_TIMEOUT_MS, maxAttempts: 1 });
				return checkMassedToken(candidateTokenReads(http), value);
			}
			const repositories = huggingFaceRepositoryChecks(constants.host.modelRepositories, settingsStore.get().tela.loraUrl);
			return checkHuggingFaceToken({ probe: huggingFace }, value, repositories);
		},
	};
	const ssh =
		deps.ssh ??
		new SshCliTransport({
			knownHostsPath: constants.ssh.knownHostsPath,
			connectTimeoutSec: constants.ssh.connectTimeoutSec,
			keepaliveSec: constants.ssh.keepaliveSec,
			runner: new BunCommandRunner(),
		});
	const tunnels = deps.tunnels ?? new TunnelController(settings, constants, logger, settingsStore);
	const gate = new TeardownGate();
	const queue = deps.queue ?? createJobStore({ now: deps.now });
	const telaApiKey =
		deps.telaApiKey ??
		createTelaApiKey({
			path: paths.telaApiKeyPath,
			files: configFiles,
			randomKey: () => randomBytes(32).toString("hex"),
		});
	const prerequisites = deps.prerequisites ?? new MutablePrerequisiteState();
	// One carrier serves the boot registration, every re-check the settings routes start, the prerequisite probe, and the provisioner's launch refusal, so a vendor refusal of the control-plane key reaches the dashboard that reports the key missing.
	const controlKeyRegistration = new MutableControlKeyRegistrationState();
	// The guard detail and a refused host push carry ssh's own stderr to the admission event and the instance record every signed-in member reads, and ssh echoes the operator-local values on its command line into it; the exec ssh opens no control socket, and the rest are read when a refusal is scrubbed because the control key is stored after this point and the login user comes from the instance record.
	const operatorLocalValues = () => ({
		privateKeyPath: settingsStore.get().ssh.privateKeyPath,
		controlPath: null,
		knownHostsPath: constants.ssh.knownHostsPath,
		loginUser: resolveSshUser(records.current()?.sshUser ?? null, constants.ssh.user),
	});
	const hostStatus = new SshHostStatusProvider({
		transport: ssh,
		statusScript: hostScriptPath(constants.host.payloadDir, constants.host.statusScript),
		operatorLocalValues,
	});
	const admission = deps.admission ?? new HostAdmission(hostStatus);
	const telaBaseUrl = (): string => `http://127.0.0.1:${constants.ssh.tunnels[TELA_MODEL]}`;
	const adapters =
		deps.adapters ??
		createAdapters(
			telaBaseUrl,
			deps.fetch,
			() => telaApiKey.telaApiKey(),
			stagedInputs,
			logger,
			deps.now,
		);
	const engine: EngineHealthProbe =
		deps.engine ??
		createTelaHealthProbe({
			fetch: deps.fetch,
			baseUrl: telaBaseUrl,
			apiKey: () => telaApiKey.telaApiKey(),
			clock: deps.now,
		});
	const contentProxy: ContentProxy =
		deps.contentProxy ??
		createContentProxy({
			fetch: deps.fetch,
			baseUrl: telaBaseUrl,
			apiKey: () => telaApiKey.telaApiKey(),
			maxStreamBytes: MAX_MEDIA_BYTES,
			maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
		});
	const provisioner =
		deps.provisioner ??
		createProvisioner({
			records,
			massed,
			ssh,
			tunnels,
			settings,
			constants,
			gate,
			settingsProvider: settingsStore,
			hub: sse,
			logger,
			clock: deps.now,
			sleep: defaultSleep,
			random: Math.random,
			telaApiKey,
			hfTokenProvider: () => secrets.read("hfToken"),
			hostDelivery: createHostDelivery({
				ssh,
				files,
				hostDir: paths.host,
				payloadDir: constants.host.payloadDir,
				bootstrapScript: constants.host.bootstrapScript,
				stateRecordPath: hostStateRecordPath(),
				knownHostsPath: constants.ssh.knownHostsPath,
				logger,
				operatorLocalValues,
			}),
			controlKeyRegistration,
		});
	const watchdog =
		deps.watchdog ??
		createWatchdog({
			queue,
			activity: createActivityRing({ now: deps.now }),
			hub: sse,
			provisioner,
			constants,
			gate,
			ssh,
			logger,
			clock: deps.now,
			sleep: defaultSleep,
		});
	ssh.on("close", () => {
		logger.warn("ssh transport closed; instance may be lost");
	});
	const discardStaged = createStagedInputDiscarder(stagedInputs, queue);
	const dispatcher =
		deps.dispatcher ??
		new QueueDispatcher({
			store: queue,
			accounts,
			admission,
			adapters,
			instance: createInstanceState(provisioner, gate),
			hub: sse,
			presenter: createPresenter(queue, accounts),
			logger,
			fetch: deps.fetch,
			clock: deps.now,
			discardStaged,
			config: {
				resumeInterrupted: true,
				jobTimeoutMs: constants.queue.defaultTimeoutSec * 1000,
				maxAttempts: constants.queue.maxAttempts,
			},
		});

	const webDir = deps.webDir ?? join(paths.control, "src", "web");
	const context = createContext({
		settings,
		accounts,
		constants,
		settingsStore,
		secrets,
		paths,
		webDir,
		files,
		logger,
		logs: deps.logs,
		stagedInputs,
		auth,
		sse,
		massed,
		billing,
		credentials,
		ssh,
		tunnels,
		queue,
		admission,
		hostStatus,
		dispatcher,
		adapters,
		provisioner,
		watchdog,
		engine,
		contentProxy,
		prerequisites,
		controlKeyRegistration,
		fetch: deps.fetch,
		now: deps.now,
	});
	registerRoutes(context.router);

	queue.markRunningJobsInterrupted();
	const bootstrap = await auth.bootstrapAdmin(deps.adminPassword);
	if (bootstrap !== null) {
		logger.credential("initial admin password generated", {
			username: bootstrap.user.username,
			password: bootstrap.password,
		});
	}
	// The control plane brings its own SSH key, so a fresh install needs no SSH configuration and no key name setting; a key an operator pasted before this step existed is left exactly as they stored it.
	await context.ensureControlKey();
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
			if (isMassedError(error)) {
				logger.warn("startup prerequisite probe failed", { error: errorMessage(error) });
				return;
			}
			logger.error("startup prerequisite probe failed unexpectedly", { error: errorMessage(error) });
		});

	const tela = createTelaFacade();
	const handle = async (req: Request, clientIp = "unknown"): Promise<Response> => {
		const pathname = requestUrl(req.url).pathname;
		if (isTelaPath(pathname)) return tela.handle(req, context);
		return context.router.handle(req, clientIp);
	};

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

	// A background failure is logged with its detail rather than rethrown: an unexpected error here must not reach the process-exit handler and kill a serving control plane.
	const recoverInstance = async (): Promise<void> => {
		try {
			if (provisioner.current() === null) return;
			await provisioner.refresh();
		} catch (error) {
			if (error instanceof ProvisionError) {
				logger.warn("instance refresh on boot failed", { error: errorMessage(error) });
				return;
			}
			logger.error("instance refresh on boot failed unexpectedly", { error: errorMessage(error) });
		}
	};

	return {
		context,
		handle,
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
		recoverInstance,
	};
}

export async function main(): Promise<void> {
	const logs = createLogBuffer();
	const logger = new Logger(parseLogLevel(process.env.CONTROL_LOG_LEVEL), (line) => process.stdout.write(line), (line) => logs.record(line));
	process.on("unhandledRejection", (reason) => {
		handleUnhandledRejection(reason, { logger, exit: (code) => process.exit(code) });
	});
	// The control-plane key name is composed here, beside the log-level read, because this is the one place the control plane reads its environment: a suffix that cannot name a Massed key of its own stops the boot with the reason it was refused, rather than leaving every launch to refuse at the vendor for a missing key.
	const controlKeyNameChoice = controlKeyNameForSuffix(controlConstants.massed.controlKeyName, process.env[CONTROL_SSH_KEY_SUFFIX_ENV]);
	if (controlKeyNameChoice.kind === "refusal") {
		logger.error("control-plane SSH key name is unusable", { error: controlKeyNameChoice.reason });
		process.exitCode = 1;
		return;
	}
	const config = loadConfig(resolveRoot());
	const secrets = new FileSecretsStore(config.paths.secrets);
	const configFiles = createConfigFileAccess();
	// One-time migration off the legacy SQLite store (REQUIREMENTS.md R17): this call and control/src/legacy-migration.ts exist only for deployments upgrading from the legacy store and are meant to be deleted in one piece once every deployment has migrated.
	try {
		const outcome = migrateLegacyConfiguration({
			dataDirectory: config.paths.data,
			runtimeConfigPath: config.paths.runtimeConfigPath,
			usersConfigPath: config.paths.usersConfigPath,
			telaApiKeyPath: config.paths.telaApiKeyPath,
			instancePath: config.paths.instancePath,
			defaults: config.runtime,
			files: configFiles,
			exists: existsSync,
			readLegacyStore: createLegacyStoreReader(),
			removeLegacyStore,
		});
		if (outcome === "migrated") logger.info("legacy SQLite store migrated to configuration files");
	} catch (error) {
		if (!isPlainError(error)) throw error;
		logger.error("legacy store migration failed", { error: error.message });
		process.exitCode = 1;
		return;
	}
	const bootRefusal = legacyStoreBootRefusal({
		legacyStorePresent: existsSync(join(config.paths.data, "control.sqlite")),
		runtimeConfigPresent: existsSync(config.paths.runtimeConfigPath),
		usersConfigPresent: existsSync(config.paths.usersConfigPath),
	});
	if (bootRefusal !== null) {
		logger.error("legacy store blocks boot", { error: bootRefusal });
		process.exitCode = 1;
		return;
	}
	let settingsStore: RuntimeSettingsStore;
	let settings: Settings;
	let accounts: AccountsStore;
	let telaApiKey: TelaApiKey;
	// Every configuration file is read and validated when it opens, so a file that cannot be parsed or fails its validation stops the boot with a structured log naming the fault rather than starting on defaults or empty.
	try {
		settingsStore = createRuntimeSettingsStore({
			path: config.paths.runtimeConfigPath,
			files: configFiles,
			secrets,
			secretsDir: config.paths.secrets,
			defaults: config.runtime,
		});
		settings = settingsStore.get();
		accounts = createAccountsStore({ path: config.paths.usersConfigPath, files: configFiles, now: Date.now });
		telaApiKey = createTelaApiKey({
			path: config.paths.telaApiKeyPath,
			files: configFiles,
			randomKey: () => randomBytes(32).toString("hex"),
		});
	} catch (error) {
		if (!isPlainError(error)) throw error;
		logger.error("configuration could not be loaded", { error: error.message });
		process.exitCode = 1;
		return;
	}
	// A fresh install boots healthy with placeholder runtime settings and configures them through the admin UI, so these are advisory warnings rather than a startup failure; the shipped placeholder origin clears the launch precondition, so this line is what tells a deployment it never set one.
	const bootWarnings = [...unconfiguredSettingsWarnings(settings)];
	const placeholderWarning = placeholderOriginWarning(settings);
	if (placeholderWarning !== null) bootWarnings.push(placeholderWarning);
	for (const warning of bootWarnings) {
		logger.warn("runtime settings are not fully configured", { warning });
	}
	const app = await buildApp({
		settings,
		// The effective key name rides the constants every consumer of it already receives, so registering, comparing against the vendor listing, and reporting the name cannot diverge.
		constants: { ...controlConstants, massed: { ...controlConstants.massed, controlKeyName: controlKeyNameChoice.name } },
		settingsStore,
		secrets,
		accounts,
		configFiles,
		telaApiKey,
		paths: config.paths,
		logger,
		logs,
		fetch,
		now: Date.now,
	});
	// Boot recovery takes the serialized slot before the dispatcher can provision onto a ready row left over from the previous process, and it is not awaited so the listener binds while the refresh polls.
	void app.recoverInstance();
	app.start();
	const server = Bun.serve({
		hostname: LISTEN_HOST,
		port: LISTEN_PORT,
		idleTimeout: 60,
		maxRequestBodySize: MAX_TELA_BODY_BYTES,
		fetch: (req, srv) => app.handle(req, srv.requestIP(req)?.address ?? "unknown"),
	});
	logger.info("control plane listening", {
		host: LISTEN_HOST,
		port: server.port,
	});

	let shuttingDown = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info("shutting down", { signal });
		await app.stop();
		server.stop(true);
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
