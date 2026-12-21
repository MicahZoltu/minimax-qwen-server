import type { Auth } from "./auth.ts";
import { TRUST_PROXY, type Paths } from "./config.ts";
import type { ControlConstants } from "./constants.ts";
import type { Store } from "./db.ts";
import type { Logger } from "./logger.ts";
import type { LaunchSecrets } from "./launch-secrets.ts";
import { runPrerequisiteProbe, type PrerequisiteState } from "./provisioner/prerequisites.ts";
import type { AdapterRegistry } from "./queue/dispatcher.ts";
import { Router, type FileAccess, type RouterContext } from "./router.ts";
import { MemorySecretsStore, type SecretsStore } from "./secrets.ts";
import { staticSettingsStore, type RuntimeSettingsStore } from "./settings.ts";
import type { SseHub } from "./sse.ts";
import type {
	Admission,
	BillingClient,
	Dispatcher,
	EngineHealthProbe,
	MassedClient,
	PrerequisiteReport,
	Provisioner,
	QueueStore,
	Settings,
	SshTransport,
	Tunnel,
	Watchdog,
} from "./types.ts";

export interface DispatcherHandle extends Dispatcher {
	cancel(id: string): boolean;
	isBusy(): boolean;
	progress(jobId: string): number;
}

export interface AppContext extends RouterContext {
	settings: Settings;
	constants: ControlConstants;
	settingsStore: RuntimeSettingsStore;
	secrets: SecretsStore;
	paths: Paths;
	webDir: string;
	files: FileAccess;
	logger: Logger;
	store: Store;
	auth: Auth;
	sse: SseHub;
	router: Router<AppContext>;
	massed: MassedClient;
	billing: BillingClient;
	ssh: SshTransport;
	tunnels: Tunnel;
	queue: QueueStore;
	admission: Admission;
	dispatcher: DispatcherHandle;
	adapters: AdapterRegistry;
	provisioner: Provisioner;
	watchdog: Watchdog;
	engine: EngineHealthProbe;
	launchSecrets: LaunchSecrets;
	prerequisites: PrerequisiteState;
	reprobe(): Promise<PrerequisiteReport>;
	fetch: typeof fetch;
	now: () => number;
}

export interface AppContextDeps {
	settings: Settings;
	constants: ControlConstants;
	settingsStore?: RuntimeSettingsStore;
	secrets?: SecretsStore;
	paths: Paths;
	webDir: string;
	files: FileAccess;
	logger: Logger;
	store: Store;
	auth: Auth;
	sse: SseHub;
	massed: MassedClient;
	billing: BillingClient;
	ssh: SshTransport;
	tunnels: Tunnel;
	queue: QueueStore;
	admission: Admission;
	dispatcher: DispatcherHandle;
	adapters: AdapterRegistry;
	provisioner: Provisioner;
	watchdog: Watchdog;
	engine: EngineHealthProbe;
	launchSecrets: LaunchSecrets;
	prerequisites: PrerequisiteState;
	fetch: typeof fetch;
	now: () => number;
}

export function createContext(deps: AppContextDeps): AppContext {
	const settingsStore = deps.settingsStore ?? staticSettingsStore(deps.settings);
	const secrets = deps.secrets ?? new MemorySecretsStore();
	let router: Router<AppContext> | null = null;
	const context: AppContext = {
		...deps,
		settingsStore,
		secrets,
		get settings() {
			return settingsStore.get();
		},
		get router() {
			if (router === null) throw new Error("router is not initialized");
			return router;
		},
		reprobe: async (): Promise<PrerequisiteReport> => {
			const report = await runPrerequisiteProbe({
				massed: deps.massed,
				settings: deps.settings,
				constants: deps.constants,
				settingsProvider: settingsStore,
				clock: deps.now,
			});
			deps.prerequisites.set(report);
			return report;
		},
		fetch: deps.fetch,
		now: deps.now,
	};
	router = new Router<AppContext>(context, {
		webDir: deps.webDir,
		files: deps.files,
		trustProxy: TRUST_PROXY,
		logError: (message, error) =>
			deps.logger.error(message, {
				error: error instanceof Error ? error.message : String(error),
			}),
	});
	return context;
}
