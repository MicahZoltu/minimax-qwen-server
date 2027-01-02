import { AsyncLocalStorage } from "node:async_hooks";
import { dirname } from "node:path";
import { hostScriptPath } from "../config.ts";
import type { ControlConstants } from "../constants.ts";
import { isHostStatusError, parseHostState, type HostStateRecord } from "../host-status.ts";
import { newId } from "../ids.ts";
import type { InstanceRecordStore } from "../instance-record.ts";
import { Logger, errorMessage } from "../logger.ts";
import { TELA_MODEL } from "../model-identity.ts";
import { redactText, type OperatorLocalValues } from "../redaction.ts";
import {
	type ProductSelection,
	productSelectionRefusal,
	refusedProduct,
	selectProduct,
} from "../massed/product-selection.ts";
import {
	MassedApiError,
	MassedBillingError,
	MassedConflictError,
	MassedNotFoundError,
	MassedPermissionError,
	MassedTransportError,
	MassedValidationError,
	isMassedError,
} from "../massed/types.ts";
import {
	type SshHostKeyPinError,
	hostScriptCommand,
	isSshDestinationError,
	isSshError,
	isSshHostKeyPinError,
	resolveSshUser,
	shellQuote,
	stderrExcerpt,
	type Sleep,
} from "../remote/ssh.ts";
import { parseHuggingFaceLoraLink, type SettingsProvider } from "../settings.ts";
import type { TelaApiKey } from "../tela-api-key.ts";
import type {
	GpuSku,
	HostDeliveryReconcile,
	HostState,
	InstanceRecord,
	InstanceStatus,
	InstanceView,
	LaunchOptions,
	LaunchSpec,
	MassedClient,
	MassedInstance,
	Provisioner,
	RestartStart,
	Settings,
	SseEvent,
	ExclusiveGate,
	ExecResult,
	SshKey,
	SshTarget,
	SshTransport,
	Tunnel,
} from "../types.ts";
import {
	sshKeyNamesToAttach,
	unattachableSshKeyDetail,
	unattachableSshKeyNames,
	type ControlKeyRegistrationState,
} from "./control-key.ts";
import {
	hostPayloadArchivePath,
	hostSecretsPath,
	hostStateRecordPath,
	type HostDelivery,
	type HostSecrets,
} from "./host-delivery.ts";
import { launchRefusal } from "./launch-preconditions.ts";

export type ProvisionFailure =
	| "billing"
	| "permission"
	| "validation"
	| "conflict"
	| "capacity"
	| "product"
	| "ssh-key"
	| "boot"
	| "ssh"
	| "tunnel"
	| "teardown"
	| "transport";

export class ProvisionError extends Error {
	readonly kind: ProvisionFailure;
	// Only the dispatcher catch that wraps a provisioning request reads this, and it reads backwards from the name: a retryable error leaves the dispatcher to retry on its next tick with no pause, while a non-retryable error arms its admission backoff first.
	// It decides no retry at all: a failed launch settles the record in error whatever this flag says, the dispatcher retries that record on its status alone, and launchWithRetry paces its own attempts by the classification it folds out of the Massed error.
	readonly retryable: boolean;

	constructor(
		kind: ProvisionFailure,
		message: string,
		options: { retryable?: boolean; cause?: unknown } = {},
	) {
		super(message, { cause: options.cause });
		this.name = new.target.name;
		this.kind = kind;
		this.retryable = options.retryable ?? false;
	}
}

export interface InstanceEventSink {
	emit(event: SseEvent): void;
}

export interface ProvisionerDeps {
	records: InstanceRecordStore;
	massed: MassedClient;
	ssh: SshTransport;
	tunnels: Tunnel;
	settings: Settings;
	constants: ControlConstants;
	gate: ExclusiveGate;
	settingsProvider: SettingsProvider | null;
	hub: InstanceEventSink | null;
	logger: Logger;
	clock: () => number;
	sleep: Sleep;
	random: () => number;
	instanceName?: string;
	pollIntervalMs?: number;
	maxLaunchAttempts?: number;
	maxTeardownAttempts?: number;
	telaApiKey: TelaApiKey;
	hfTokenProvider: () => string | null;
	hostDelivery: HostDelivery;
	controlKeyRegistration: ControlKeyRegistrationState;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_LAUNCH_ATTEMPTS = 4;
const DEFAULT_MAX_TEARDOWN_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;
const SSH_PROBE_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 30_000;
const CONTAINER_RECOVER_TIMEOUT_MS = 600_000;
const TUNNEL_OPEN_ATTEMPTS = 3;
const TUNNEL_RETRY_DELAY_MS = 5_000;

// Re-delivering the payload to an instance that lost it is bounded, so an instance that keeps losing what it was given, or a push that never lands, ends in teardown with the reason recorded instead of an endless loop of pushes.
const MAX_HOST_DELIVERY_ATTEMPTS = 3;

// Massed's single-instance route answers an empty list for a short window after a launch response, so an instance it has not listed yet is retried for this long, or for the boot timeout when that is shorter, and that wait is logged once.
const REGISTRATION_GRACE_MS = 60_000;
const NOT_LISTED_MESSAGE = "instance not listed yet; waiting for it to register";

export interface LaunchCommandOptions {
	payloadDir: string;
	bootstrapScript: string;
	env?: Record<string, string>;
	// How long the instance waits for the control plane to push its payload and secrets, which is the allowance the control plane's own boot wait uses: the host and the control plane give up on the same window from their own sides.
	payloadWaitSec: number;
}

// The control plane pushes the payload and the secrets over the SSH channel it opens outward to the instance, so this command fetches nothing and carries no credential: Massed stores the startup command and echoes it back on instance reads, so a secret here would be readable by anyone holding the Massed account token.
export function buildLaunchCommand(sessionId: string, options: LaunchCommandOptions): string {
	const payloadDir = options.payloadDir;
	const archive = hostPayloadArchivePath(payloadDir);
	const secretsFile = hostSecretsPath(payloadDir);
	const bootstrap = hostScriptPath(payloadDir, options.bootstrapScript);
	const env: Record<string, string> = {
		...options.env,
		HOST_SESSION_ID: sessionId,
		HOST_SECRETS_FILE: secretsFile,
	};
	// The payload is not on the instance when this command first runs, so this writer runs before any host script exists: host/state.sh's write_host_state is not available here, so its fields are the seven header fields that writer emits plus the eight names in HOST_STATE_ENGINE_NAMES, and a name added to HOST_STATE_ENGINE_NAMES must be added here too.
	// The path resolves as host/env.sh does and every write is guarded so set -e cannot skip the record.
	// The directory it resolves to is the one the reconcile reads the record out of, so the path the startup command writes and the directory the reconcile reads both come from hostStateRecordPath.
	// As in host/state.sh, the temp file is written under umask 077 because it carries TELA_API_KEY, so it is private from creation rather than only from the chmod; a boot that re-runs this command keeps the key an earlier boot stored, because the delivered secrets document is read by bootstrap after this write.
	const stateDir = dirname(hostStateRecordPath());
	const statePaths =
		`state_dir="\${HOST_STATE_DIR:-${stateDir}}"; state_file="$state_dir/host.env"; prior_key=""; if [ -f "$state_file" ]; then prior_key="$(launch_prior_key "$state_file")"; fi; tela_api_key="\${TELA_API_KEY:-$prior_key}";`;
	const stateWriter =
		'launch_write() { local phase="$1" ready="$2" step="$3" message="$4" now; now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; mkdir -p "$state_dir" 2>/dev/null || true; ( umask 077; { printf \'HOST_PHASE=%q\\nHOST_READY=%q\\nHOST_SESSION_ID=%q\\nHOST_STARTED_AT=%q\\nHOST_UPDATED_AT=%q\\nHOST_BOOTSTRAP_STEP=%q\\nHOST_ERROR=%q\\nTELA_API_KEY=%q\\nTELA_LORA_DOWNLOAD=%q\\nTELA_LORA_STRENGTH=%q\\nTELA_SAMPLER=%q\\nTELA_SIGMA_KNOTS=%q\\nTELA_STEPS=%q\\nTELA_SHIFT=%q\\nTELA_CFG=%q\\n\' "$phase" "$ready" "${HOST_SESSION_ID:-}" "$now" "$now" "$step" "$message" "$tela_api_key" "${TELA_LORA_DOWNLOAD:-}" "${TELA_LORA_STRENGTH:-}" "${TELA_SAMPLER:-}" "${TELA_SIGMA_KNOTS:-}" "${TELA_STEPS:-}" "${TELA_SHIFT:-}" "${TELA_CFG:-}"; } >"$state_file.tmp.$$" 2>/dev/null || true ); chmod 600 "$state_file.tmp.$$" 2>/dev/null || true; mv -f "$state_file.tmp.$$" "$state_file" 2>/dev/null || true; };';
	const stateFailure =
		'launch_fail() { launch_write failed false "$1" "$2"; printf \'bootstrap failed at %s: %s\\n\' "$1" "$2" >&2; exit 1; };';
	// Massed runs this command as root while the record belongs to the instance's login user once the payload has booted, so the previous key is read out of the one assignment that carries it rather than sourced: no part of the record is evaluated, and the quoting printf %q wrote is undone for that value alone.
	const priorKeyReader = `launch_prior_key() { local text; text="$(sed -n 's/^TELA_API_KEY=//p' "$1" 2>/dev/null | tail -n 1)" || text=""; if [ "$text" = "''" ]; then return 0; fi; if [ "\${text:0:2}" = "\\$'" ]; then printf '%b' "\${text:2:\${#text}-3}"; return 0; fi; printf '%s' "$text" | sed 's/\\\\\\(.\\)/\\1/g' || true; }`;
	// The startup command waits for the archive the control plane pushes last, so a boot that proceeds finds the secrets document beside it; a boot whose files are already in place, as a reboot of the same instance is, proceeds at once.
	const payloadWait = `archive=${shellQuote(archive)}; secrets_file=${shellQuote(secretsFile)}; waited=0; while [ ! -s "$archive" ] || [ ! -s "$secrets_file" ]; do if [ "$waited" -ge ${options.payloadWaitSec} ]; then launch_fail awaiting-payload "no host payload was delivered within ${options.payloadWaitSec}s"; fi; sleep 5; waited=$((waited + 5)); done;`;
	const payloadInstall = `launch_write bootstrapping false extracting ""; mkdir -p ${shellQuote(payloadDir)} || launch_fail awaiting-payload "cannot create the host payload directory"; tar -xzf "$archive" -C ${shellQuote(payloadDir)} || launch_fail awaiting-payload "cannot extract the host payload archive"; exec ${hostScriptCommand(bootstrap)}`;
	const inner = `set -euo pipefail; ${priorKeyReader}; ${statePaths} ${stateWriter} ${stateFailure} launch_write awaiting-payload false awaiting-payload ""; ${payloadWait} ${payloadInstall}`;
	const prefix = Object.entries(env)
		.map(([key, value]) => `${key}=${shellQuote(value)}`)
		.join(" ");
	return `${prefix} bash -lc ${shellQuote(inner)}`;
}

// The idle window the watchdog would terminate an instance at, which the view carries so the dashboard counts down to the moment the watchdog acts on instead of one of its own reading.
export interface IdleWindow {
	// Epoch milliseconds, or null while no instance is subject to the idle window.
	deadlineMs: number | null;
	// How long the window is, which the countdown measures its colour against.
	timeoutMs: number;
	// The clock reading the view is built at, which turns the deadline into the time left from this answer alone.
	nowMs: number;
}

export function toInstanceView(
	record: InstanceRecord | null,
	derived: "busy" | "idle" | null,
	settledError: string | null,
	idle: IdleWindow,
): InstanceView {
	if (record === null) {
		return {
			uuid: null,
			status: "absent",
			derived: null,
			degraded: false,
			ip: null,
			productName: null,
			priceCentsPerHour: null,
			launchedAt: null,
			readyAt: null,
			idleSince: null,
			idleDeadline: null,
			idleTimeoutMs: idle.timeoutMs,
			idleRemainingMs: null,
			terminatedAt: null,
			launchWarning: null,
			// A record the control plane tore down answers null from the provisioner, so the absent view carries the failure that settled it instead of the reason vanishing with the instance.
			lastError: settledError,
		};
	}
	return {
		uuid: record.uuid.length > 0 ? record.uuid : null,
		status: record.status,
		derived,
		degraded: record.degraded,
		ip: record.ip,
		productName: record.productName.length > 0 ? record.productName : null,
		priceCentsPerHour: record.priceCentsPerHour,
		launchedAt: record.launchedAt,
		readyAt: record.readyAt,
		idleSince: record.idleSince,
		idleDeadline: idleDeadlineText(idle.deadlineMs),
		idleTimeoutMs: idle.timeoutMs,
		idleRemainingMs: idleRemainingMs(idle),
		terminatedAt: record.terminatedAt,
		launchWarning: record.launchWarning,
		lastError: record.lastError,
	};
}

// A deadline the watchdog can report is a finite moment; anything else is no deadline at all rather than a date the page would render as an invalid time.
function idleDeadlineText(deadlineMs: number | null): string | null {
	if (deadlineMs === null || !Number.isFinite(deadlineMs)) return null;
	return new Date(deadlineMs).toISOString();
}

// The time the instance has left as of this answer, so a browser whose own clock is behind the control plane's counts down from the moment it received the view rather than promising time the instance does not have.
function idleRemainingMs(idle: IdleWindow): number | null {
	if (idle.deadlineMs === null || !Number.isFinite(idle.deadlineMs)) return null;
	return Math.max(0, idle.deadlineMs - idle.nowMs);
}

interface Classified {
	kind: ProvisionFailure;
	message: string;
	retryable: boolean;
}

function classifyMassedError(error: unknown): Classified {
	// The message becomes the body provisionFailureResponse answers and a lastError the dashboard renders, so a vendor or platform message that echoes a secret is scrubbed here.
	const message = redactText(errorMessage(error));
	if (error instanceof MassedBillingError) return { kind: "billing", message, retryable: false };
	if (error instanceof MassedPermissionError) {
		return { kind: "permission", message, retryable: false };
	}
	if (error instanceof MassedValidationError) {
		return { kind: "validation", message, retryable: false };
	}
	if (error instanceof MassedConflictError) {
		return { kind: "conflict", message, retryable: false };
	}
	if (error instanceof MassedTransportError) return { kind: "transport", message, retryable: true };
	if (error instanceof MassedApiError) {
		return { kind: "transport", message, retryable: error.retryable };
	}
	// Every remaining MassedError (for example a decode failure) is a response-level failure; anything that is not a MassedError is a programming error and propagates rather than being mislabeled as transport.
	if (isMassedError(error)) return { kind: "transport", message, retryable: false };
	throw error;
}

function blankRecord(now: string): InstanceRecord {
	return {
		uuid: "",
		name: "",
		productName: "",
		region: "",
		imageId: 0,
		ip: null,
		sshUser: null,
		status: "launching",
		osBooted: false,
		active: false,
		degraded: false,
		priceCentsPerHour: null,
		launchWarning: null,
		launchedAt: null,
		readyAt: null,
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: now,
		updatedAt: now,
	};
}

// A ready record carries both the launch response time and the ready time, so the boot duration is the gap between them.
function bootDurationSeconds(record: InstanceRecord): number | null {
	const launched = record.launchedAt === null ? Number.NaN : Date.parse(record.launchedAt);
	const ready = record.readyAt === null ? Number.NaN : Date.parse(record.readyAt);
	if (!Number.isFinite(launched) || !Number.isFinite(ready)) return null;
	return Math.round((ready - launched) / 1000);
}

// The record snapshot a serialized body checks after every await: every write advances the revision, so a restart that rewrites the same booting status is still detected, while the watchdog's idle stamp writes without advancing it and leaves the snapshot current.
interface RecordStamp {
	uuid: string;
	status: InstanceStatus;
	terminatedAt: string | null;
	revision: number;
}

// The outcome of one boot poll; a timeout carries the last poll or decode error, so the failure reason names what kept the instance from booting.
interface BootPoll {
	outcome: "booted" | "gone" | "unlisted" | "superseded" | "timeout";
	error: string | null;
}

// The outcome of one SSH probe window; an unreachable window carries the last probe's reason, so the record names what kept SSH from answering instead of only that it did not, and a refused window carries the transport's refusal of the destination itself, which no further probe can change.
type SshPollOutcome =
	| { kind: "reachable" }
	| { kind: "superseded" }
	| { kind: "unreachable"; reason: string }
	| { kind: "refused"; reason: string };

function impossibleSshPollOutcome(outcome: never): never {
	throw new Error(`unhandled ssh poll outcome: ${String(outcome)}`);
}

// The host treats the quadruple as a path under its models root, so an invalid stored link fails here rather than reaching the host with a partial value; launchRefusal refuses the same link before a launch calls this.
// The provisioner owns the host layout, so the loras/ destination is composed here from the link's file name rather than by the settings parser.
function loraDownloadValue(loraUrl: string | null): string {
	if (loraUrl === null) return "";
	const parsed = parseHuggingFaceLoraLink(loraUrl);
	if (parsed.kind === "invalid") {
		throw new ProvisionError("boot", `settings.tela.loraUrl ${parsed.message}`);
	}
	const reference = parsed.reference;
	return `${reference.repo}|${reference.repoPath}|loras/${reference.fileName}|${reference.revision}`;
}

function neverBootedReason(error: string | null): string {
	return error === null ? "instance never booted" : `instance never booted: ${error}`;
}

function neverReadyReason(error: string | null): string {
	return error === null ? "host never became ready" : `host never became ready: ${error}`;
}

// OpenSSH reports a key it cannot load or a refused login as exit 255 with the reason on stderr, so the exit status alone would leave an operator guessing why the probe failed.
function sshProbeReason(result: ExecResult, operatorLocalValues: OperatorLocalValues): string {
	const detail = stderrExcerpt(result.stderr, operatorLocalValues);
	return detail.length > 0 ? `ssh probe exit ${result.code}: ${detail}` : `ssh probe exit ${result.code}`;
}

export class InstanceProvisioner implements Provisioner {
	private readonly records: InstanceRecordStore;
	private readonly massed: MassedClient;
	private readonly ssh: SshTransport;
	private readonly tunnels: Tunnel;
	private readonly baseSettings: Settings;
	private readonly constants: ControlConstants;
	private readonly gate: ExclusiveGate;
	private readonly settingsProvider: SettingsProvider | null;
	private readonly hub: InstanceEventSink | null;
	private readonly log: Logger;
	private readonly clock: () => number;
	private readonly sleep: Sleep;
	private readonly random: () => number;
	private readonly instanceNameOverride: string | null;
	private readonly pollIntervalMs: number;
	private readonly maxLaunchAttempts: number;
	private readonly maxTeardownAttempts: number;
	private readonly telaApiKey: TelaApiKey;
	private readonly hfTokenProvider: () => string | null;
	private readonly hostDelivery: HostDelivery;
	private readonly controlKeyRegistration: ControlKeyRegistrationState;
	private readonly recovered = new Set<string>();

	private record: InstanceRecord | null = null;
	private bootsInFlight = 0;
	private hostDeliveryAttempts: { uuid: string; attempts: number; failure: string | null } | null = null;
	private serial: Promise<void> = Promise.resolve();
	private writeRevision = 0;
	private readonly serialContext = new AsyncLocalStorage<boolean>();

	constructor(deps: ProvisionerDeps) {
		this.records = deps.records;
		this.massed = deps.massed;
		this.ssh = deps.ssh;
		this.tunnels = deps.tunnels;
		this.baseSettings = deps.settings;
		this.constants = deps.constants;
		this.gate = deps.gate;
		this.settingsProvider = deps.settingsProvider;
		this.hub = deps.hub;
		this.log = deps.logger;
		this.clock = deps.clock;
		this.sleep = deps.sleep;
		this.random = deps.random;
		this.instanceNameOverride = deps.instanceName ?? null;
		this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.maxLaunchAttempts = deps.maxLaunchAttempts ?? DEFAULT_MAX_LAUNCH_ATTEMPTS;
		this.maxTeardownAttempts = deps.maxTeardownAttempts ?? DEFAULT_MAX_TEARDOWN_ATTEMPTS;
		this.telaApiKey = deps.telaApiKey;
		this.hfTokenProvider = deps.hfTokenProvider;
		this.hostDelivery = deps.hostDelivery;
		this.controlKeyRegistration = deps.controlKeyRegistration;
	}

	private get settings(): Settings {
		return this.settingsProvider !== null ? this.settingsProvider.get() : this.baseSettings;
	}

	// Boot recovery and a provisioning request both drive the one instance record, and every write spreads over whatever that record holds, so they run one at a time: the second starts from the record the first wrote instead of interleaving a second state machine over it. Terminate, restart, and idle marking write outside that queue, so a body re-checks its snapshot against the record after every await instead of writing over another writer's record.
	// A body calling a serialized method would chain onto its own tail and wait forever for itself, so a reentrant call fails loudly instead of hanging; the call context tells a body's own nested call from an external caller that arrives while the body runs.
	private serialized<T>(run: () => Promise<T>): Promise<T> {
		if (this.serialContext.getStore() === true) {
			return Promise.reject(new Error("serialized provisioner call made from inside a serialized body"));
		}
		const result = this.serial.then(() => this.serialContext.run(true, run));
		this.serial = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	current(): InstanceRecord | null {
		const record = this.record ?? this.records.current();
		if (record === null) return null;
		this.record = record;
		return record.status === "terminated" ? null : record;
	}

	// A record the control plane tore down no longer names a live instance, so `current()` answers null for it; the failure that settled that record stays, so the instance view reads it here instead of the reason vanishing with the instance.
	settledError(): string | null {
		const record = this.record ?? this.records.current();
		if (record === null || record.status !== "terminated") return null;
		return record.lastError;
	}

	ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord> {
		return this.serialized(() => this.provisionInstance(opts));
	}

	// A launching or booting record is torn down by the watchdog once nothing is driving it, so the provisioner answers which boots it is driving rather than leaving the watchdog to read staleness off record timestamps.
	bootInFlight(): boolean {
		return this.bootsInFlight > 0;
	}

	private drivingBoot<T>(run: () => Promise<T>): Promise<T> {
		this.bootsInFlight += 1;
		return run().finally(() => {
			this.bootsInFlight -= 1;
		});
	}

	markIdle(idleSince: string | null): void {
		const record = this.record ?? this.records.current();
		if (record === null || record.status !== "ready") return;
		if (record.idleSince === idleSince) return;
		this.record = record;
		this.persist({ idleSince }, { advancesRevision: false });
	}

	refresh(): Promise<InstanceRecord> {
		return this.serialized(() => this.refreshRecord());
	}

	private async provisionInstance(opts?: LaunchOptions): Promise<InstanceRecord> {
		// The region a member asks for reaches the launch this call runs and nothing after it, so it travels through the call instead of sitting in the provisioner where every later launch would inherit it.
		const requestedRegion = opts?.regionName !== undefined && opts.regionName.length > 0 ? opts.regionName : undefined;
		const pendingError = this.pendingErrorRecord();
		if (pendingError !== null) return pendingError;
		const live = this.liveRecord();
		if (live === null) return this.launch(requestedRegion);
		if (live.status === "tearing-down") return live;
		if (!this.hasTelaApiKey()) return this.launchFresh(requestedRegion);
		if (live.status === "ready") return live;
		if (live.status === "booting" && live.uuid.length > 0) return this.awaitReady();
		return this.launch(requestedRegion);
	}

	private async refreshRecord(): Promise<InstanceRecord> {
		const record = this.record ?? this.records.current();
		if (record === null || record.uuid.length === 0) return this.provisionInstance();
		this.record = record;
		const stamp = this.stampOf(record);
		let instance = await this.fetchInstance(record.uuid);
		const settledAfterFetch = this.supersededRecord(stamp);
		if (settledAfterFetch !== null) return settledAfterFetch;
		if (instance === null && record.status !== "tearing-down" && this.awaitsFirstListing(record)) {
			instance = await this.waitForFirstListing(record.uuid, stamp);
			const settledAfterGrace = this.supersededRecord(stamp);
			if (settledAfterGrace !== null) return settledAfterGrace;
		}
		if (instance === null) {
			if (record.status === "tearing-down") {
				return this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false });
			}
			if (this.vendorHasListed(record)) {
				return this.failOutOfBand();
			}
			return this.terminateAndFail("instance never registered with Massed");
		}
		if (!instance.active) {
			if (record.status === "tearing-down") {
				return this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false });
			}
			if (record.status === "booting" && !record.osBooted) {
				return this.persist({
					ip: instance.ip,
					osBooted: instance.osBooted,
					active: instance.active,
					sshUser: this.retainedSshUser(instance.username),
				});
			}
			return this.failOutOfBand();
		}
		if (record.status === "tearing-down") {
			await this.terminate("retry teardown");
			const terminated = this.record;
			if (terminated === null) {
				throw new ProvisionError("teardown", "terminate completed without an instance record");
			}
			return terminated;
		}
		if (!this.hasTelaApiKey()) return this.launchFresh(undefined);
		if (record.status === "ready") return this.adoptRecord(instance, stamp);
		return this.persist({
			ip: instance.ip,
			osBooted: instance.osBooted,
			active: instance.active,
			sshUser: this.retainedSshUser(instance.username),
		});
	}

	// Only a record the previous process settled ready is an adoption candidate, and the vendor's word that the instance is active is not enough: the instance is adopted only when its own host answers that it is serving, and one whose host cannot confirm that is torn down rather than left billing behind a record nothing can serve.
	private async adoptRecord(instance: MassedInstance, stamp: RecordStamp): Promise<InstanceRecord> {
		// The vendor's own answer is what the connection to the instance is built from, so it rides the record the host is read through without being written through: the record names the instance as serving only once the host has said so.
		this.record = {
			...this.currentRecord(),
			ip: instance.ip,
			osBooted: instance.osBooted,
			active: instance.active,
			sshUser: this.retainedSshUser(instance.username),
		};
		const serving = await this.confirmHostServing();
		const settledWhileReading = this.supersededRecord(stamp);
		if (settledWhileReading !== null) return settledWhileReading;
		if (!serving.serving) return this.terminateAndFail(serving.reason);
		// The instance's idle window starts at the adoption rather than at the launch the previous process recorded, so a restart never makes a live instance idle-eligible on the first watchdog tick.
		return this.persist({ status: "ready", readyAt: this.nowIso(), lastError: null });
	}

	// The instance's own state record is the only reading that says whether it is serving, and the read rests on the host-key pin the control plane recorded for that uuid: no ambient known-hosts file and no accept-any-key path admits an instance here, so a pin that is missing, unreadable, or does not match refuses the adoption with the fault that stopped it named.
	private async confirmHostServing(): Promise<{ serving: true } | { serving: false; reason: string }> {
		let state: HostStateRecord | null;
		try {
			state = await this.readHostStateRecord();
		} catch (error) {
			if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
			return { serving: false, reason: error.message };
		}
		if (state === null) return { serving: false, reason: "the instance holds no state record" };
		if (state.phase !== "ready") {
			return { serving: false, reason: `the instance's host reported phase ${state.phase}` };
		}
		if (!state.ready) {
			return { serving: false, reason: "the instance's host reported phase ready without a ready flag" };
		}
		return { serving: true };
	}

	// A record whose instance Massed has never listed yet is still registering, so a refresh waits out the bounded registration grace before settling it.
	private awaitsFirstListing(record: InstanceRecord): boolean {
		return record.status === "booting" && !this.vendorHasListed(record);
	}

	// The one registration grace the refresh and the boot poll share, so the window and the debug line that reports it are read in one place.
	private registrationGraceMs(): number {
		return Math.min(REGISTRATION_GRACE_MS, this.constants.provision.bootTimeoutSec * 1000);
	}

	// A record carrying a vendor-reported address, login user, boot flag, or active flag proves Massed had the instance even before this process polls it, and so does a status of ready: the boot chain reaches that status only after the vendor reported the instance's address, while a record restored from the instance file carries none of the other fields.
	private vendorHasListed(record: InstanceRecord | null): boolean {
		if (record === null) return false;
		if (record.status === "ready") return true;
		return record.ip !== null || record.osBooted || record.active || record.sshUser !== null;
	}

	// The client reports a 404 and an empty envelope alike as null, so absence carries no reason and each caller decides what it means from the observed and vendor-reported facts.
	private async fetchInstance(uuid: string): Promise<MassedInstance | null> {
		try {
			return await this.massed.getInstance(uuid);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			const classified = classifyMassedError(error);
			throw new ProvisionError(classified.kind, classified.message, { retryable: classified.retryable, cause: error });
		}
	}

	// The loop re-checks the record on every pass, so a record another writer settled stops polling instead of running out the registration grace.
	private async waitForFirstListing(uuid: string, stamp: RecordStamp): Promise<MassedInstance | null> {
		const deadline = this.clock() + this.registrationGraceMs();
		let logged = false;
		for (;;) {
			if (this.supersededRecord(stamp) !== null) return null;
			if (this.clock() >= deadline) return null;
			if (!logged) {
				logged = true;
				this.log.debug(NOT_LISTED_MESSAGE, { uuid });
			}
			await this.sleep(this.pollIntervalMs);
			const instance = await this.fetchInstance(uuid);
			if (instance !== null) return instance;
		}
	}

	private stampOf(record: InstanceRecord): RecordStamp {
		return {
			uuid: record.uuid,
			status: record.status,
			terminatedAt: record.terminatedAt,
			revision: this.writeRevision,
		};
	}

	// The one guard on a serialized body's snapshot: it re-reads the record after every await, and a record whose uuid, status, terminatedAt, or write revision moved belongs to the writer that settled it, which the body returns instead of writing over it, while an unrelated write such as an idle stamp leaves the snapshot current.
	private supersededRecord(stamp: RecordStamp): InstanceRecord | null {
		const current = this.record ?? this.records.current();
		if (current === null) return null;
		const settled =
			current.uuid !== stamp.uuid ||
			current.status !== stamp.status ||
			current.terminatedAt !== stamp.terminatedAt ||
			this.writeRevision !== stamp.revision;
		return settled ? current : null;
	}

	// A serialized body starts from a record this provisioner holds, so a record missing after an await is a defect rather than a state to report.
	private currentRecord(): InstanceRecord {
		const record = this.record ?? this.records.current();
		if (record === null) throw new ProvisionError("boot", "the instance record disappeared while provisioning");
		return record;
	}

	// A terminate settles the record a launch shares with it, so each launch step checks this after an await and abandons the launch instead of buying an instance for a record that is already terminated.
	private launchTerminated(): boolean {
		const record = this.record ?? this.records.current();
		if (record === null) return false;
		return record.status === "terminated" || record.status === "tearing-down" || record.terminatedAt !== null;
	}

	async startRestart(): Promise<RestartStart> {
		// A restart holds the exclusive gate a teardown takes and reads the record only after acquiring it, so two restarts, or a restart and a teardown, cannot both pass their state checks against the same record and then act on it.
		if (!this.gate.acquire()) {
			return { kind: "refused", error: new ProvisionError("conflict", "another instance operation is in progress; try again once it finishes") };
		}
		try {
			const record = this.records.current() ?? this.record;
			if (record === null || record.uuid.length === 0) {
				return { kind: "refused", error: new ProvisionError("boot", "no instance to restart") };
			}
			// A record carrying a termination time names an instance the control plane already tore down, so a restart is refused here rather than sent to Massed as a request about an instance that no longer exists.
			if (record.terminatedAt !== null) {
				return { kind: "refused", error: new ProvisionError("conflict", "the instance has been terminated; launch a new one") };
			}
			// A record being terminated is left to the teardown that owns it; a booting instance or one with a job running accepts a restart because Restart is a troubleshooting control, and a job caught by the reboot is left for the dispatcher to settle.
			if (record.status === "tearing-down") {
				return { kind: "refused", error: new ProvisionError("conflict", "the instance is being terminated; launch a new one once it is gone") };
			}
			this.record = record;
			try {
				await this.massed.restart([record.uuid]);
			} catch (error) {
				if (!isMassedError(error)) throw error;
				if (error instanceof MassedNotFoundError) {
					return { kind: "refused", error: new ProvisionError("conflict", "the vendor instance no longer exists", { cause: error }) };
				}
				const classified = classifyMassedError(error);
				return { kind: "refused", error: new ProvisionError(classified.kind, classified.message, { retryable: classified.retryable, cause: error }) };
			}
			// The vendor restart awaits, so re-read the record before the booting write: a teardown that completed meanwhile, through a path that does not take the gate, has already persisted terminated, and a booting write over it would leave a record that is booting with a termination time.
			const latest = this.records.current();
			if (
				latest === null ||
				latest.uuid !== record.uuid ||
				latest.status !== record.status ||
				latest.terminatedAt !== null
			) {
				const message =
					latest !== null && latest.terminatedAt !== null
						? "the instance has been terminated; launch a new one"
						: "the instance changed while the restart was in flight; try again";
				return { kind: "refused", error: new ProvisionError("conflict", message) };
			}
			this.record = latest;
			this.persist({ status: "booting", readyAt: null, lastError: null });
			return { kind: "restarting", settled: this.awaitReady() };
		} finally {
			this.gate.release();
		}
	}

	async terminate(reason: string): Promise<void> {
		const record = this.record ?? this.records.current();
		if (record === null) return;
		this.record = record;
		if (record.uuid.length === 0) {
			this.persist({ status: "terminated", terminatedAt: this.nowIso(), active: false, lastError: reason });
			return;
		}
		// A teardown that continues an error-driven one keeps the failure the record already carries, whether it starts from the record in error or from tearing-down where a watchdog retry or a refresh resumes a teardown that did not finish, so the record and the view still name that failure once the instance is gone, while a deliberate teardown of a live record clears an error the record no longer has.
		// A record already settled terminated keeps the reason it settled with, because the launch abort path tears down an instance the vendor created after a termination settled the record, and the fresh termination time that teardown writes must not erase that reason.
		if (record.status === "error" || record.status === "tearing-down" || record.status === "terminated") {
			this.persist({ status: "tearing-down" });
		} else {
			this.persist({ status: "tearing-down", lastError: null });
		}
		let attempt = 0;
		for (;;) {
			try {
				await this.massed.terminate([record.uuid]);
				if (await this.confirmGone(record.uuid)) {
					this.persist({
						status: "terminated",
						terminatedAt: this.nowIso(),
						active: false,
						osBooted: false,
					});
					return;
				}
			} catch (error) {
				if (error instanceof MassedNotFoundError) {
					this.persist({
						status: "terminated",
						terminatedAt: this.nowIso(),
						active: false,
						osBooted: false,
					});
					return;
				}
				if (!isMassedError(error)) throw error;
				this.log.warn("terminate attempt failed", { attempt: attempt + 1, error: errorMessage(error) });
			}
			attempt += 1;
			if (attempt >= this.maxTeardownAttempts) {
				this.persist({ status: "tearing-down", lastError: `terminate failed: ${reason}` });
				throw new ProvisionError("teardown", `terminate failed after ${attempt} attempts`, {
					retryable: true,
				});
			}
			await this.sleep(this.backoff(attempt));
		}
	}

	private launch(requestedRegion: string | undefined): Promise<InstanceRecord> {
		return this.drivingBoot(() => this.launchChain(requestedRegion));
	}

	private async launchChain(requestedRegion: string | undefined): Promise<InstanceRecord> {
		const regionName = requestedRegion ?? this.constants.massed.regionName;
		this.record = blankRecord(this.nowIso());
		this.emitStatus("launching");
		try {
			const refusal = launchRefusal(this.settings, this.constants);
			if (refusal !== null) {
				this.log.error("instance launch refused", { reason: refusal });
				return this.failRecord(refusal);
			}

			let sku: GpuSku;
			try {
				sku = await this.resolveTarget();
			} catch (error) {
				if (!(error instanceof ProvisionError)) throw error;
				if (this.launchTerminated()) return this.currentRecord();
				return this.failRecord(error.message);
			}
			if (this.launchTerminated()) return this.currentRecord();
			const imageId = this.constants.massed.launchImageId;

			this.persist({
				productName: sku.name,
				region: regionName,
				imageId,
				priceCentsPerHour: sku.priceCentsPerHour,
			});

			let sshKeyNames: string[];
			try {
				sshKeyNames = await this.resolveSshKeyNames();
			} catch (error) {
				if (!(error instanceof ProvisionError)) throw error;
				if (this.launchTerminated()) return this.currentRecord();
				return this.failRecord(error.message);
			}
			if (this.launchTerminated()) return this.currentRecord();

			const instanceName = this.instanceNameOverride ?? this.deriveInstanceName();
			const spec: LaunchSpec = {
				imageId,
				productName: sku.name,
				regionName,
				instanceName,
				command: buildLaunchCommand(newId(), {
					payloadDir: this.constants.host.payloadDir,
					bootstrapScript: this.constants.host.bootstrapScript,
					env: this.launchEnv(),
					payloadWaitSec: this.constants.provision.bootTimeoutSec,
				}),
				sshKeys: sshKeyNames,
			};

			this.log.info("instance launch requested", {
				name: instanceName,
				region: regionName,
				product: sku.name,
			});

			let result: { uuid: string; warning?: string } | null;
			try {
				result = await this.launchWithRetry(spec);
			} catch (error) {
				if (error instanceof ProvisionError) {
					if (this.launchTerminated()) return this.currentRecord();
					return this.failRecord(error.message);
				}
				if (!isMassedError(error)) throw error;
				if (this.launchTerminated()) return this.currentRecord();
				return this.failRecord(classifyMassedError(error).message);
			}
			if (result === null) return this.currentRecord();

			// A terminate that landed while the vendor create ran wrote a termination state over this launch's record, so the instance the vendor just created is torn down here instead of the booting write spreading over that record, which would leave a live instance carrying a termination time that no route can stop.
			if (this.launchTerminated()) {
				this.log.warn("instance launch abandoned: the record was terminated while the vendor instance was being created", {
					uuid: result.uuid,
				});
				// The record already names the instance as terminated, so the uuid goes back on it with no termination time and the ordinary teardown runs: it terminates the vendor instance and writes a fresh termination time, while a teardown that fails leaves a tearing-down record that the terminate route and the watchdog retry.
				this.persist({ uuid: result.uuid, terminatedAt: null });
				await this.terminate("the record was terminated while the instance was launching");
				return this.currentRecord();
			}

			this.persist({
				uuid: result.uuid,
				name: instanceName,
				status: "booting",
				launchedAt: this.nowIso(),
				launchWarning: result.warning !== undefined ? redactText(result.warning) : null,
				ip: null,
				osBooted: false,
				active: false,
				lastError: null,
			});

			if (result.warning !== undefined) {
				this.persist({ degraded: true });
			}

			return await this.awaitReady();
		} catch (error) {
			// A defect escaping the launch chain leaves the record launching with no error, so the record is settled in error here before the rejection reaches the detached caller; a boot-chain defect has already settled it and the status guard leaves that write alone.
			const record = this.record ?? this.records.current();
			if (record !== null && record.status === "launching" && !this.launchTerminated()) {
				this.record = record;
				this.failRecord(errorMessage(error));
			}
			throw error;
		}
	}

	private async resolveTarget(): Promise<GpuSku> {
		const inventory = await this.readInventory();
		const selection = selectProduct(inventory, this.constants.massed.productNames);
		const sku = selection.selected;
		if (sku === null) {
			this.log.warn("instance launch refused: no preferred product is launchable", {
				products: selection.trials,
			});
			if (selection.failure === "none-offered") {
				throw new ProvisionError("product", productSelectionRefusal(selection));
			}
			this.persistRefusedProduct(selection);
			throw new ProvisionError("capacity", productSelectionRefusal(selection), { retryable: true });
		}
		return sku;
	}

	// A launch refused for want of capacity leaves the record naming the product that had no capacity, so the refusal shows in /api/instance and the UI and not only in the error text.
	private persistRefusedProduct(selection: ProductSelection): void {
		const sku = refusedProduct(selection);
		if (sku === null) return;
		this.persist({ productName: sku.name, priceCentsPerHour: sku.priceCentsPerHour });
	}

	private async readInventory(): Promise<GpuSku[]> {
		try {
			return await this.massed.inventory();
		} catch (error) {
			if (!isMassedError(error)) throw error;
			throw new ProvisionError("transport", `inventory failed: ${errorMessage(error)}`, {
				retryable: true,
				cause: error,
			});
		}
	}

	private async resolveSshKeyNames(): Promise<string[]> {
		const attachment = sshKeyNamesToAttach(this.settings, this.constants);
		if (attachment.kind === "refusal") throw new ProvisionError("ssh-key", attachment.reason);
		let registered: SshKey[];
		try {
			registered = await this.massed.listSshKeys();
		} catch (error) {
			if (!isMassedError(error)) throw error;
			throw new ProvisionError("ssh-key", `could not list SSH keys: ${errorMessage(error)}`, {
				retryable: true,
				cause: error,
			});
		}
		const detail = unattachableSshKeyDetail(
			unattachableSshKeyNames(attachment.names, registered, this.settings, this.constants),
			this.constants.massed.controlKeyName,
			this.controlKeyRegistration.lastFailure(),
		);
		if (detail !== null) throw new ProvisionError("ssh-key", detail);
		return attachment.names;
	}

	private async launchWithRetry(spec: LaunchSpec): Promise<{ uuid: string; warning?: string } | null> {
		let attempt = 0;
		for (;;) {
			// A terminate that settled the record while an earlier attempt slept or retried stops the chain before another vendor create.
			if (this.launchTerminated()) return null;
			try {
				return await this.massed.launch(spec);
			} catch (error) {
				if (!isMassedError(error)) throw error;
				if (this.launchTerminated()) return null;
				if (error instanceof MassedConflictError) {
					throw new ProvisionError("conflict", errorMessage(error), { cause: error });
				}
				const classified = classifyMassedError(error);
				if (!classified.retryable || attempt + 1 >= this.maxLaunchAttempts) {
					throw new ProvisionError(classified.kind, classified.message, {
						retryable: classified.retryable,
						cause: error,
					});
				}
				attempt += 1;
				await this.sleep(this.backoff(attempt));
			}
		}
	}

	private awaitReady(): Promise<InstanceRecord> {
		return this.drivingBoot(() => this.awaitReadyChain());
	}

	private async awaitReadyChain(): Promise<InstanceRecord> {
		const stamp = this.stampOf(this.currentRecord());
		try {
			const first = await this.pollBoot(stamp);
			if (first.outcome === "superseded") return this.currentRecord();
			if (first.outcome === "gone") return this.failOutOfBand();
			if (first.outcome === "unlisted") return this.terminateAndFail("instance never registered with Massed");
			if (first.outcome === "timeout") {
				const settledBeforeRestart = this.supersededRecord(stamp);
				if (settledBeforeRestart !== null) return settledBeforeRestart;
				await this.restartOnce();
				const second = await this.pollBoot(stamp);
				if (second.outcome === "superseded") return this.currentRecord();
				if (second.outcome === "gone") return this.failOutOfBand();
				if (second.outcome === "unlisted") return this.terminateAndFail("instance never registered with Massed");
				if (second.outcome === "timeout") {
					return this.terminateAndFail(neverBootedReason(second.error ?? first.error));
				}
			}
			const sshSettled = await this.awaitSshReachable(stamp);
			if (sshSettled !== null) return sshSettled;
			const delivered = await this.deliverHostPayload(stamp);
			if (delivered !== null) return delivered;
			try {
				await this.openTunnels(stamp);
			} catch (error) {
				if (!(error instanceof ProvisionError)) throw error;
				const settled = this.supersededRecord(stamp);
				if (settled !== null) return settled;
				return this.terminateAndFail(`tunnel setup failed: ${error.message}`);
			}
			return this.waitForHealth(stamp);
		} catch (error) {
			// A defect escaping the boot chain leaves the record booting with no error, so the record is settled in error here before the rejection reaches the detached caller.
			const record = this.record ?? this.records.current();
			if (record !== null && record.status === "booting") {
				this.record = record;
				this.failRecord(errorMessage(error));
			}
			throw error;
		}
	}

	// The instance boots from what the control plane pushes over the SSH channel it opens outward, so the push runs once the probe has proved SSH answers and the pin that probe recorded is in place.
	// A push that fails leaves an instance that can never boot, so the record settles and the paid instance is torn down rather than left running for a watchdog that never sees it become ready.
	private async deliverHostPayload(stamp: RecordStamp): Promise<InstanceRecord | null> {
		try {
			await this.hostDelivery.deliver(stamp.uuid, this.hostSecrets());
			return null;
		} catch (error) {
			if (!isSshError(error)) throw error;
			const settled = this.supersededRecord(stamp);
			if (settled !== null) return settled;
			return this.terminateAndFail(`host delivery failed: ${error.message}`);
		}
	}

	private hostSecrets(): HostSecrets {
		return {
			hfToken: this.hfTokenProvider(),
			telaApiKey: this.telaApiKey.ensureTelaApiKey(),
		};
	}

	// A ready instance that lost the payload archive or the secrets document it was given cannot come back on its own, and a Massed restart re-runs the startup command, which waits for what the control plane pushes: the watchdog tick reads the instance's own state record and what the probe saw of the two delivered files, and pushes both again when nothing is installed or when the record still says ready while one of them is gone, so a reboot or a control-plane restart that lost what it pushed needs no operator action.
	// The pushes are bounded per instance, so an instance that keeps losing what it was given, or a push that never lands, is reported as abandoned and the watchdog tears it down with the reason recorded.
	async reconcileHostDelivery(): Promise<HostDeliveryReconcile> {
		const record = this.current();
		if (record === null || record.status !== "ready") return { kind: "none", reason: "no ready instance" };
		if (record.ip === null) return { kind: "none", reason: "the instance address is not known" };
		let state: HostStateRecord | null;
		try {
			state = await this.readHostStateRecord();
		} catch (error) {
			if (isSshHostKeyPinError(error)) return this.abandonUnpinnedInstance(record.uuid, error);
			if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
			this.log.warn("host state record read failed", { error: error.message });
			return { kind: "none", reason: error.message };
		}
		if (state === null || state.phase === "awaiting-payload") return this.pushHostDelivery(record.uuid);
		// A record that still reads ready while the probe found one of the two delivered files gone is a ready instance that lost what it was given: it cannot come back on its own, so it is served again like an instance waiting for its payload.
		if (state.phase === "ready" && state.ready && (!state.archivePresent || !state.secretsPresent)) {
			this.log.warn("the ready instance lost what the control plane delivered; pushing it again", {
				uuid: record.uuid,
				archivePresent: state.archivePresent,
				secretsPresent: state.secretsPresent,
			});
			return this.pushHostDelivery(record.uuid);
		}
		// Every other reading means the instance is not waiting for a push, so whatever went wrong before is over.
		this.hostDeliveryAttempts = null;
		if (state.phase === "bootstrapping") return { kind: "none", reason: "the instance is bootstrapping" };
		if (state.phase === "ready") {
			if (!state.ready) return { kind: "none", reason: "the instance is finishing its boot" };
			return { kind: "none", reason: "the instance holds its payload" };
		}
		if (state.phase === "failed") {
			return { kind: "abandoned", reason: `the instance's boot failed: ${state.error ?? `bootstrap step ${state.step}`}` };
		}
		return { kind: "abandoned", reason: `the instance reported phase ${state.phase}` };
	}

	// No later tick records a pin an instance does not have, so the state-record read and the push both abandon the instance here with the pin fault as the reason: retrying instead would spend the re-delivery bound and report the instance as the fault, where the next launch probes and records a pin.
	private abandonUnpinnedInstance(uuid: string, error: SshHostKeyPinError): HostDeliveryReconcile {
		this.log.warn("the instance has no pinned host key; abandoning it", { uuid, error: error.message });
		return { kind: "abandoned", reason: error.message };
	}

	private async pushHostDelivery(uuid: string): Promise<HostDeliveryReconcile> {
		const pending = this.hostDeliveryAttempts !== null && this.hostDeliveryAttempts.uuid === uuid ? this.hostDeliveryAttempts : null;
		const attempts = pending === null ? 0 : pending.attempts;
		if (pending !== null && attempts >= MAX_HOST_DELIVERY_ATTEMPTS) {
			const detail = pending.failure ?? "the pushes landed and the instance installed nothing";
			return { kind: "abandoned", reason: `the instance holds neither the payload archive nor the secrets document after ${attempts} deliveries: ${detail}` };
		}
		try {
			await this.hostDelivery.deliver(uuid, this.hostSecrets());
		} catch (error) {
			if (isSshHostKeyPinError(error)) return this.abandonUnpinnedInstance(uuid, error);
			if (!isSshError(error)) throw error;
			this.hostDeliveryAttempts = { uuid, attempts: attempts + 1, failure: error.message };
			if (attempts + 1 >= MAX_HOST_DELIVERY_ATTEMPTS) {
				return { kind: "abandoned", reason: `host delivery failed: ${error.message}` };
			}
			this.log.warn("host delivery failed; will retry", { attempt: attempts + 1, error: error.message });
			return { kind: "none", reason: "host delivery failed" };
		}
		this.hostDeliveryAttempts = { uuid, attempts: attempts + 1, failure: null };
		this.log.info("host delivery landed again", { uuid, attempt: attempts + 1 });
		return { kind: "delivered" };
	}

	// The payload's status script does not exist before the payload is installed, so the reconcile reads the state record the startup command wrote rather than the payload: the connection is opened here because the provisioner owns the target, and the read itself belongs to the host delivery module.
	private async readHostStateRecord(): Promise<HostStateRecord | null> {
		const target = this.sshTarget();
		await this.ssh.connect(target);
		return this.hostDelivery.readStateRecord(target.hostKeyAlias);
	}

	// No stored Tela API key means the engine a live instance was started with cannot be reached with the key this control plane holds, which is what a control plane that lost its own state sees, so a caller holding one relaunches it through launchFresh: a refresh terminates running infrastructure and downloads the models again.
	private hasTelaApiKey(): boolean {
		return this.telaApiKey.telaApiKey() !== null;
	}

	// A teardown of a record that holds a vendor uuid keeps no reason on the record and the launch that follows replaces it, so the cause of this replacement reaches the operator in the log.
	private async launchFresh(requestedRegion: string | undefined): Promise<InstanceRecord> {
		const reason = "the deployment holds no engine API key, so a running instance cannot be reached";
		this.log.warn("instance teardown requested", { reason, uuid: this.record?.uuid ?? null });
		await this.terminate(reason);
		return this.launch(requestedRegion);
	}

	private async openTunnels(stamp: RecordStamp): Promise<void> {
		const target = this.sshTarget();
		// A tunnel that fails right after boot often opens once the host settles, and a fixed count of attempts keeps the launch bounded when every attempt fails; every failure in the open counts, so one outside SshError still reaches the retry and teardown path instead of stranding the instance.
		for (let attempt = 0; attempt < TUNNEL_OPEN_ATTEMPTS; attempt += 1) {
			if (this.supersededRecord(stamp) !== null) return;
			try {
				await this.tunnels.openNamed(target, TELA_MODEL);
				return;
			} catch (error) {
				const detail = errorMessage(error);
				if (attempt + 1 >= TUNNEL_OPEN_ATTEMPTS) {
					this.log.warn("tunnel open attempt failed; no retries left", { attempt: attempt + 1, error: detail });
					throw new ProvisionError("tunnel", `failed to open tela tunnel: ${detail}`, {
						retryable: true,
						cause: error,
					});
				}
				this.log.warn("tunnel open attempt failed; will retry", { attempt: attempt + 1, error: detail });
				await this.sleep(TUNNEL_RETRY_DELAY_MS);
			}
		}
	}

	private async pollBoot(stamp: RecordStamp): Promise<BootPoll> {
		const uuid = this.requireUuid();
		const deadline = this.clock() + this.constants.provision.bootTimeoutSec * 1000;
		// An instance Massed has never listed is still registering rather than gone, so an empty answer or a 404 is retried until the registration grace runs out; after a first sighting, absence is a real failure.
		const registrationDeadline = this.clock() + this.registrationGraceMs();
		let observed = this.vendorHasListed(this.record);
		let notListedLogged = false;
		let lastError: string | null = null;
		for (;;) {
			if (this.supersededRecord(stamp) !== null) return { outcome: "superseded", error: lastError };
			let instance: MassedInstance | null;
			try {
				instance = await this.massed.getInstance(uuid);
			} catch (error) {
				if (!isMassedError(error)) throw error;
				lastError = errorMessage(error);
				this.log.warn("getInstance failed during boot; will retry", { error: lastError });
				if (this.clock() >= deadline) return { outcome: "timeout", error: lastError };
				await this.sleep(this.pollIntervalMs);
				continue;
			}
			if (this.supersededRecord(stamp) !== null) return { outcome: "superseded", error: lastError };
			if (instance === null) {
				if (observed) return { outcome: "gone", error: lastError };
				if (this.clock() >= registrationDeadline) return { outcome: "unlisted", error: lastError };
				if (!notListedLogged) {
					notListedLogged = true;
					this.log.debug(NOT_LISTED_MESSAGE, { uuid });
				}
				await this.sleep(this.pollIntervalMs);
				continue;
			}
			// A non-null answer means Massed has listed the instance, even while it is still inactive, so it is never treated as unregistered.
			observed = true;
			const updated = this.persist({
				ip: instance.ip,
				osBooted: instance.osBooted,
				active: instance.active,
				sshUser: this.retainedSshUser(instance.username),
			});
			// This body's own write advances the record revision, so the stamp moves with it and the next pass checks against the write it just made rather than its start snapshot.
			Object.assign(stamp, this.stampOf(updated));
			if (instance.osBooted && instance.active && instance.ip !== null) return { outcome: "booted", error: lastError };
			if (this.clock() >= deadline) return { outcome: "timeout", error: lastError };
			await this.sleep(this.pollIntervalMs);
		}
	}

	// The boot chain probes SSH in two windows — the first, and one after a Massed restart — and both of them settle here: null is this method's keep-going answer, and everything else is the settled record.
	private async awaitSshReachable(stamp: RecordStamp): Promise<InstanceRecord | null> {
		let outcome = await this.pollSshOnce(stamp);
		if (outcome.kind === "unreachable") {
			const settledBeforeRestart = this.supersededRecord(stamp);
			if (settledBeforeRestart !== null) return settledBeforeRestart;
			await this.restartOnce();
			outcome = await this.pollSshOnce(stamp);
		}
		return this.settleSshPoll(outcome);
	}

	// The exhaustive switch makes an outcome added to the type a compile error here rather than a window the chain falls through as though the target had answered.
	private async settleSshPoll(outcome: SshPollOutcome): Promise<InstanceRecord | null> {
		switch (outcome.kind) {
			case "reachable":
				return null;
			case "superseded":
				return this.currentRecord();
			case "refused":
				return this.terminateAndFail(`SSH target refused: ${outcome.reason}`);
			case "unreachable":
				return this.terminateAndFail(`SSH unreachable: ${outcome.reason}`);
			default:
				return impossibleSshPollOutcome(outcome);
		}
	}

	private async pollSshOnce(stamp: RecordStamp): Promise<SshPollOutcome> {
		const deadline = this.clock() + this.constants.provision.sshTimeoutSec * 1000;
		let warned = false;
		for (;;) {
			if (this.supersededRecord(stamp) !== null) return { kind: "superseded" };
			let failure: string | null;
			try {
				failure = await this.probeSsh();
			} catch (error) {
				// The window ends on the refusal rather than spending its whole timeout probing a target no connection can use.
				if (isSshDestinationError(error)) return { kind: "refused", reason: error.message };
				throw error;
			}
			if (this.supersededRecord(stamp) !== null) return { kind: "superseded" };
			if (failure === null) return { kind: "reachable" };
			this.log.debug("ssh probe failed", { error: failure });
			// The window probes on every poll interval, so one line per streak keeps the reason visible while SSH stays unreachable without burying it under an attempt per poll.
			if (!warned) {
				warned = true;
				this.log.warn("SSH unreachable; will keep probing", { error: failure });
			}
			if (this.clock() >= deadline) return { kind: "unreachable", reason: failure };
			await this.sleep(this.pollIntervalMs);
		}
	}

	// A probe that answered is null, so a caller branches on one value: either SSH worked or the returned reason says why it did not; it carries no credential, so it is the one connection allowed to record the instance's host key.
	// A destination the transport refuses is rethrown rather than answered as a probe failure.
	private async probeSsh(): Promise<string | null> {
		try {
			const target = this.sshTarget();
			await this.ssh.connect(target);
			const result = await this.ssh.exec("true", {
				timeoutMs: SSH_PROBE_TIMEOUT_MS,
				acceptNewHostKey: true,
			});
			if (result.code === 0) return null;
			return sshProbeReason(result, this.operatorLocalValues(target));
		} catch (error) {
			if (isSshDestinationError(error)) throw error;
			if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
			return errorMessage(error);
		}
	}

	private async waitForHealth(stamp: RecordStamp): Promise<InstanceRecord> {
		const deadline = this.clock() + this.constants.provision.bootTimeoutSec * 1000;
		// The last status read error, so a host that never reported ready names what its health check kept failing on instead of only that it was never ready.
		let lastFailure: string | null = null;
		for (;;) {
			const settledBeforeRead = this.supersededRecord(stamp);
			if (settledBeforeRead !== null) return settledBeforeRead;
			let status: HostState | null = null;
			try {
				status = await this.readHostState();
			} catch (error) {
				if (!isSshError(error) && !(error instanceof ProvisionError)) throw error;
				lastFailure = errorMessage(error);
				this.log.debug("status read failed", { error: lastFailure });
			}
			if (status !== null) {
				if (status.phase === "failed") {
					const settled = this.supersededRecord(stamp);
					if (settled !== null) return settled;
					this.log.error("instance bootstrap failed", { step: status.step, error: status.error });
					return this.failRecord(status.error ?? "bootstrap failed");
				}
				await this.recoverContainers(status);
				if (status.ready) {
					const settled = this.supersededRecord(stamp);
					if (settled !== null) return settled;
					const ready = this.persist({
						status: "ready",
						readyAt: this.nowIso(),
						osBooted: true,
						active: true,
						lastError: null,
					});
					this.log.info("instance ready", {
						uuid: ready.uuid,
						ip: ready.ip,
						bootSeconds: bootDurationSeconds(ready),
					});
					return ready;
				}
			}
			if (this.clock() >= deadline) {
				const settled = this.supersededRecord(stamp);
				if (settled !== null) return settled;
				return this.terminateAndFail(neverReadyReason(lastFailure));
			}
			await this.sleep(this.pollIntervalMs);
		}
	}

	private async readHostState(): Promise<HostState> {
		const script = hostScriptPath(this.constants.host.payloadDir, this.constants.host.statusScript);
		const result = await this.ssh.exec(hostScriptCommand(script, ["--json"]), {
			timeoutMs: STATUS_TIMEOUT_MS,
		});
		if (result.code !== 0) {
			throw new ProvisionError("ssh", `status.sh exit ${result.code}`);
		}
		let state: HostState;
		try {
			state = parseHostState(result.stdout);
		} catch (error) {
			if (!isHostStatusError(error)) throw error;
			throw new ProvisionError("ssh", error.message, { cause: error });
		}
		return state;
	}

	private launchEnv(): Record<string, string> {
		const tela = this.settings.tela;
		return {
			HOST_LOGIN_USER: resolveSshUser(this.knownSshUser(), this.constants.ssh.user),
			TELA_LORA_DOWNLOAD: loraDownloadValue(tela.loraUrl),
			TELA_LORA_STRENGTH: String(tela.loraStrength),
			TELA_SAMPLER: tela.sampler ?? "",
			TELA_SIGMA_KNOTS: tela.sigmaKnots ?? "",
			TELA_STEPS: tela.steps === null ? "" : String(tela.steps),
			TELA_SHIFT: tela.shift ?? "",
			TELA_CFG: tela.cfg === null ? "" : String(tela.cfg),
		};
	}

	// Massed reports the login user only once the instance exists, so a launch reuses the last reported one for the same image, which keeps the state files it writes readable over SSH; a record from another image may name an account that is not the login user there, so the payload falls back to discovering the account that holds the launch key.
	private knownSshUser(): string | null {
		if (this.record !== null && this.record.sshUser !== null) return this.record.sshUser;
		const previous = this.records.current();
		if (previous === null || previous.sshUser === null) return null;
		if (this.record === null || this.record.imageId === 0) return null;
		if (previous.imageId !== this.record.imageId) return null;
		return previous.sshUser;
	}

	private async recoverContainers(status: HostState): Promise<void> {
		for (const model of status.models) {
			if (model.health !== "down") {
				this.recovered.delete(model.name);
				continue;
			}
			if (this.recovered.has(model.name)) continue;
			this.recovered.add(model.name);
			try {
				const upScript = hostScriptPath(
					this.constants.host.payloadDir,
					this.constants.host.upScript,
				);
				await this.ssh.exec(
					hostScriptCommand(upScript, [model.name]),
					{ timeoutMs: CONTAINER_RECOVER_TIMEOUT_MS },
				);
			} catch (error) {
				if (!isSshError(error)) throw error;
				this.log.warn("container recovery failed", {
					model: model.name,
					error: errorMessage(error),
				});
			}
		}
	}

	private async restartOnce(): Promise<void> {
		const uuid = this.record?.uuid;
		if (uuid === undefined || uuid.length === 0) return;
		if (this.launchTerminated()) return;
		try {
			await this.massed.restart([uuid]);
		} catch (error) {
			if (!isMassedError(error)) throw error;
			this.log.warn("restart attempt failed", { error: errorMessage(error) });
		}
	}

	// The watchdog tears down a record nothing could finish through this, so the reason stays on the record the way a failed boot's does: terminate() alone clears an error a deliberate teardown no longer has.
	async terminateAndFail(reason: string): Promise<InstanceRecord> {
		try {
			await this.terminate(reason);
		} catch (error) {
			if (!(error instanceof ProvisionError)) throw error;
			this.log.warn("terminate during failure path failed", { error: errorMessage(error) });
			// The record keeps no termination time and names both failures, so the operator sees that teardown failed and the vendor instance may still be live.
			return this.failRecord(`${reason}; ${error.message}; the vendor instance may still be live`);
		}
		return this.failRecord(reason);
	}

	private async confirmGone(uuid: string): Promise<boolean> {
		for (let i = 0; i < 3; i += 1) {
			let instance: MassedInstance | null;
			try {
				instance = await this.massed.getInstance(uuid);
			} catch (error) {
				if (!isMassedError(error)) throw error;
				return false;
			}
			if (instance === null || !instance.active) return true;
			await this.sleep(this.pollIntervalMs);
		}
		return false;
	}

	// A response that omits the login user or reports a blank one keeps the user an earlier response reported, because forgetting it would send the next SSH connection to the configured fallback user that an Ubuntu image refuses.
	private retainedSshUser(reported: string | null): string | null {
		if (reported !== null && reported.trim().length > 0) return reported;
		return this.record?.sshUser ?? null;
	}

	private sshTarget(): SshTarget {
		const record = this.record;
		if (record === null || record.ip === null) {
			throw new ProvisionError("ssh", "instance IP is not known");
		}
		if (record.uuid.length === 0) {
			throw new ProvisionError("ssh", "instance uuid is not known");
		}
		const privateKeyPath = this.settings.ssh.privateKeyPath;
		if (privateKeyPath === null) {
			throw new ProvisionError("ssh", "no SSH private key configured");
		}
		return {
			host: record.ip,
			user: resolveSshUser(record.sshUser, this.constants.ssh.user),
			port: this.constants.ssh.port,
			privateKeyPath,
			hostKeyAlias: record.uuid,
		};
	}

	// The exec ssh opens no control socket, and the key path and login user are the ones its own command line carries.
	private operatorLocalValues(target: SshTarget): OperatorLocalValues {
		return {
			privateKeyPath: target.privateKeyPath,
			controlPath: null,
			knownHostsPath: this.constants.ssh.knownHostsPath,
			loginUser: target.user,
		};
	}

	private requireUuid(): string {
		const uuid = this.record?.uuid;
		if (uuid === undefined || uuid.length === 0) {
			throw new ProvisionError("boot", "instance uuid is not known");
		}
		return uuid;
	}

	private liveRecord(): InstanceRecord | null {
		const record = this.record ?? this.records.current();
		if (record === null) return null;
		if (record.status === "terminated" || record.status === "error") return null;
		this.record = record;
		return record;
	}

	private pendingErrorRecord(): InstanceRecord | null {
		const record = this.record ?? this.records.current();
		if (record === null || record.status !== "error") return null;
		if (record.uuid.length === 0 || record.terminatedAt !== null) return null;
		this.record = record;
		return record;
	}

	private failRecord(message: string): InstanceRecord {
		// The reason a launch failed reaches lastError, which the instance view reports only while the record is live; this retained line keeps it readable in the Logs view at the default level after the teardown, for a refusal that never reached a host such as an unregistered SSH key or a host that never became ready.
		this.log.error("instance settled in error", { error: message });
		return this.persist({ status: "error", lastError: message });
	}

	// The vendor no longer holds the instance the record names, so the record keeps its uuid and its error detail while gaining a termination time: the dashboard then offers Launch instead of Restart and Terminate, and a restart answers a conflict instead of asking Massed about an instance it no longer has.
	private failOutOfBand(): InstanceRecord {
		return this.persist({
			status: "error",
			terminatedAt: this.nowIso(),
			active: false,
			lastError: "instance terminated out-of-band",
		});
	}

	// Every lastError write reaches /api/instance and the UI, and a host or vendor message can echo a secret, so it is scrubbed once here instead of at each writer.
	// Every write advances the record revision that supersedes an in-flight serialized body; the watchdog's idle stamp passes advancesRevision: false because it leaves the snapshot current.
	private persist(
		patch: Partial<InstanceRecord>,
		options: { advancesRevision?: boolean } = {},
	): InstanceRecord {
		const base = this.record;
		if (base === null) {
			throw new ProvisionError("boot", "instance write attempted before the provisioner held a record");
		}
		const now = this.nowIso();
		const next: InstanceRecord = { ...base, ...patch, updatedAt: now };
		if (patch.lastError !== undefined && patch.lastError !== null) {
			next.lastError = redactText(patch.lastError);
		}
		this.record = next;
		if (options.advancesRevision !== false) this.writeRevision += 1;
		if (next.uuid.length > 0) this.records.save(next);
		if (patch.status !== undefined) this.emitStatus(next.status);
		return next;
	}

	private emitStatus(status: InstanceStatus): void {
		this.hub?.emit({ type: "instance.status", status });
	}

	private deriveInstanceName(): string {
		return `${this.constants.massed.instanceNamePrefix}-${newId().slice(0, 8).toLowerCase()}`;
	}

	private backoff(attempt: number): number {
		const ceiling = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
		return Math.max(1, Math.floor(this.random() * ceiling));
	}

	private nowIso(): string {
		return new Date(this.clock()).toISOString();
	}
}

export function createProvisioner(deps: ProvisionerDeps): InstanceProvisioner {
	return new InstanceProvisioner(deps);
}
