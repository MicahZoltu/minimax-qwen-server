import type { AccountsStore } from "./accounts.ts";
import type { Auth } from "./auth.ts";
import { TRUST_PROXY, type Paths } from "./config.ts";
import { TELA_SUBMISSION_LIMIT, TELA_SUBMISSION_WINDOW_MS, type ControlConstants } from "./constants.ts";
import type { ContentProxy } from "./content-proxy.ts";
import type { JobStore } from "./jobs.ts";
import { errorMessage, type Logger } from "./logger.ts";
import type { LogBuffer } from "./log-buffer.ts";
import { ensureControlKey, type ControlKeyRegistrationState } from "./provisioner/control-key.ts";
import { runPrerequisiteProbe, type PrerequisiteState } from "./provisioner/prerequisites.ts";
import type { HostStatusProvider } from "./queue/admission.ts";
import type { AdapterRegistry } from "./queue/dispatcher.ts";
import { Router, type FileAccess, type RouterContext } from "./router.ts";
import { MemorySecretsStore, type SecretsStore } from "./secrets.ts";
import { staticSettingsStore, type RuntimeSettingsStore } from "./settings.ts";
import type { SseHub } from "./sse.ts";
import type { StagedInputBytes } from "./staged-inputs.ts";
import { createSubmissionWindow, type SubmissionWindow } from "./submission-window.ts";
import type {
	Admission,
	BillingClient,
	CancelOutcome,
	CredentialTester,
	Dispatcher,
	EngineHealthProbe,
	Job,
	MassedClient,
	PrerequisiteReport,
	Provisioner,
	RequeueOutcome,
	Settings,
	SshTransport,
	Tunnel,
	Watchdog,
} from "./types.ts";

export interface DispatcherHandle extends Dispatcher {
	cancel(id: string): CancelOutcome;
	isBusy(): boolean;
	progress(jobId: string): number;
	requeue(job: Job): Promise<RequeueOutcome>;
}

export interface AppContext extends RouterContext {
	settings: Settings;
	accounts: AccountsStore;
	constants: ControlConstants;
	settingsStore: RuntimeSettingsStore;
	secrets: SecretsStore;
	paths: Paths;
	webDir: string;
	files: FileAccess;
	logger: Logger;
	logs: LogBuffer;
	// The staged media bytes a job still needs, held beside the jobs that name them so a settled job releases them.
	stagedInputs: StagedInputBytes;
	auth: Auth;
	sse: SseHub;
	router: Router<AppContext>;
	massed: MassedClient;
	billing: BillingClient;
	// A secret is put to the vendor that issues it before it is stored, so the dashboard refuses a credential that does not work or lacks a permission the deployment depends on.
	credentials: CredentialTester;
	ssh: SshTransport;
	tunnels: Tunnel;
	queue: JobStore;
	admission: Admission;
	hostStatus: HostStatusProvider;
	dispatcher: DispatcherHandle;
	adapters: AdapterRegistry;
	provisioner: Provisioner;
	watchdog: Watchdog;
	engine: EngineHealthProbe;
	contentProxy: ContentProxy;
	prerequisites: PrerequisiteState;
	// Both submission paths draw on this one window, so a user cannot enqueue past the cap by switching from the façade to the session route.
	submissions: SubmissionWindow;
	reprobe(): Promise<PrerequisiteReport>;
	// Resolves once the newest queued probe has settled; a refreshPrerequisites() call becomes that probe from the moment it starts, so awaiting this also waits for the key registration the refresh runs before its probe, and a reader that follows a settings write waits for the report that write started instead of reading the snapshot the write invalidated.
	probeSettled(): Promise<void>;
	// The control plane's key registration runs at boot and again from every re-check, because the token that authorises registration can arrive after the first boot.
	ensureControlKey(): Promise<void>;
	// A re-check retries the key registration before it probes, so the reported row reflects a credential stored after boot; the probe runs whichever way the registration ends, and the whole chain, registration included, becomes the newest queued probe that probeSettled() waits for, so a status read after a settings write sees the report the write started.
	refreshPrerequisites(): Promise<PrerequisiteReport>;
	fetch: typeof fetch;
	now: () => number;
}

export interface AppContextDeps {
	settings: Settings;
	accounts: AccountsStore;
	constants: ControlConstants;
	settingsStore?: RuntimeSettingsStore;
	secrets?: SecretsStore;
	paths: Paths;
	webDir: string;
	files: FileAccess;
	logger: Logger;
	logs: LogBuffer;
	stagedInputs: StagedInputBytes;
	auth: Auth;
	sse: SseHub;
	massed: MassedClient;
	billing: BillingClient;
	credentials: CredentialTester;
	ssh: SshTransport;
	tunnels: Tunnel;
	queue: JobStore;
	admission: Admission;
	hostStatus: HostStatusProvider;
	dispatcher: DispatcherHandle;
	adapters: AdapterRegistry;
	provisioner: Provisioner;
	watchdog: Watchdog;
	engine: EngineHealthProbe;
	contentProxy: ContentProxy;
	prerequisites: PrerequisiteState;
	controlKeyRegistration: ControlKeyRegistrationState;
	submissions?: SubmissionWindow;
	fetch: typeof fetch;
	now: () => number;
}

export function createContext(deps: AppContextDeps): AppContext {
	const settingsStore = deps.settingsStore ?? staticSettingsStore(deps.settings);
	const secrets = deps.secrets ?? new MemorySecretsStore();
	const submissions = deps.submissions ?? createSubmissionWindow(TELA_SUBMISSION_LIMIT, TELA_SUBMISSION_WINDOW_MS);
	let router: Router<AppContext> | null = null;
	// Probes run one at a time in start order, so a probe a settings write starts reads the settings that write left behind and an earlier probe can never publish its report over a later one's.
	let queuedProbe: Promise<void> = Promise.resolve();
	let newestProbe: Promise<PrerequisiteReport> | null = null;
	const startProbe = (): Promise<PrerequisiteReport> =>
		runPrerequisiteProbe({
			massed: deps.massed,
			settings: deps.settings,
			constants: deps.constants,
			controlKeyRegistration: deps.controlKeyRegistration,
			settingsProvider: settingsStore,
			clock: deps.now,
		}).then((report) => {
			deps.prerequisites.set(report);
			return report;
		});
	const reprobe = (): Promise<PrerequisiteReport> => {
		const probe = queuedProbe.then(startProbe);
		// The tail of the chain settles either way, so one probe's failure cannot stop the next one from starting.
		queuedProbe = probe.then(
			() => undefined,
			() => undefined,
		);
		newestProbe = probe;
		return probe;
	};
	// A settings or secret write, a re-check, and the boot path each start the registration, so a call that overlaps one already in flight waits for that one instead of issuing a second create-key call the vendor would refuse.
	let inFlightControlKey: { token: string | null; run: Promise<void> } | null = null;
	const runEnsureControlKey = (): Promise<void> => {
		const token = settingsStore.get().massed.token;
		// Only an attempt started under the token that authorises the vendor calls stands in for this one: an attempt begun with the previously stored token is doomed to be refused, and reusing it would carry its refusal into a re-check the operator triggered by supplying the right one.
		if (inFlightControlKey !== null && inFlightControlKey.token === token) return inFlightControlKey.run;
		const attempt: Promise<void> = ensureControlKey({
			keyName: deps.constants.massed.controlKeyName,
			massed: deps.massed,
			secrets,
			claim: settingsStore,
			registration: deps.controlKeyRegistration,
			logger: deps.logger,
		}).finally(() => {
			// Only the attempt still holding the slot clears it, so an attempt that replaced it keeps its own place.
			if (inFlightControlKey !== null && inFlightControlKey.run === attempt) inFlightControlKey = null;
		});
		inFlightControlKey = { token, run: attempt };
		return attempt;
	};
	const context: AppContext = {
		...deps,
		settingsStore,
		secrets,
		submissions,
		get settings() {
			return settingsStore.get();
		},
		get router() {
			if (router === null) throw new Error("router is not initialized");
			return router;
		},
		reprobe,
		probeSettled: async (): Promise<void> => {
			const probe = newestProbe;
			if (probe === null) return;
			await probe;
		},
		ensureControlKey: runEnsureControlKey,
		// A rejected registration is logged rather than left to skip the probe, so the report an operator reads after a settings write is fresh either way and this promise rejects only when the probe itself does.
		refreshPrerequisites: (): Promise<PrerequisiteReport> => {
			const refresh = runEnsureControlKey()
				.then(
					() => undefined,
					(error: unknown) => {
						deps.logger.error("control-plane SSH key registration failed unexpectedly", {
							error: errorMessage(error),
						});
					},
				)
				.then(reprobe);
			newestProbe = refresh;
			return refresh;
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
