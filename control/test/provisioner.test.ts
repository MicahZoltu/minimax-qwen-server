import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createInstanceRecordStore, type InstanceRecordStore } from "../src/instance-record.ts";
import { Logger, errorMessage } from "../src/logger.ts";
import {
	MassedBillingError,
	MassedNotFoundError,
	MassedPermissionError,
	MassedRateLimitError,
	MassedTimeoutError,
	MassedTransportError,
	MassedValidationError,
} from "../src/massed/types.ts";
import {
	InstanceProvisioner,
	type InstanceEventSink,
	buildLaunchCommand,
	ProvisionError,
	toInstanceView,
} from "../src/provisioner/instance.ts";
import { IdleWatchdog, TeardownGate } from "../src/provisioner/watchdog.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import {
	createHostDelivery,
	hostStateRecordPath,
	type HostDelivery,
} from "../src/provisioner/host-delivery.ts";
import { createTelaApiKey, type TelaApiKey } from "../src/tela-api-key.ts";
import { MutableControlKeyRegistrationState } from "../src/provisioner/control-key.ts";
import { FakeFileAccess, makeConfigFiles, makePaths, type MemoryConfigFiles } from "./fakes.ts";
import {
	MAX_STDERR_EXCERPT_CHARS,
	SshDestinationError,
	SshError,
	SshHostKeyPinError,
	sshDestination,
} from "../src/remote/ssh.ts";
import type { ControlConstants } from "../src/constants.ts";
import type {
	ExecOptions,
	ExecResult,
	GpuSku,
	HostState,
	InstanceRecord,
	LaunchSpec,
	MassedClient,
	MassedInstance,
	RestartStart,
	Settings,
	SseEvent,
	SshKey,
	SshTarget,
	SshTransport,
	Tunnel,
	TunnelHandle,
	TunnelName,
} from "../src/types.ts";

class FakeClock {
	now = 1_700_000_000_000;
	clock = (): number => this.now;
	sleep = async (ms: number): Promise<void> => {
		this.now += ms;
	};
}

class FakeHub implements InstanceEventSink {
	events: SseEvent[] = [];
	emit(event: SseEvent): void {
		this.events.push(event);
	}
	statuses(): string[] {
		const out: string[] = [];
		for (const event of this.events) {
			if (event.type === "instance.status") out.push(event.status);
		}
		return out;
	}
}

class FakeSsh implements SshTransport {
	connectCalls = 0;
	targets: SshTarget[] = [];
	execCalls: string[] = [];
	upCalls: string[] = [];
	// Every command that carried bytes on standard input, with what it carried and the host-key policy it ran under.
	pushes: Array<{ command: string; bytes: Uint8Array; acceptNewHostKey: boolean | undefined }> = [];
	// The host-key policy each secret-free probe ran under.
	probeHostKeyPolicies: Array<boolean | undefined> = [];
	// The commands whose push fails, so a delivery failure is exercised at either file.
	pushFailures: string[] = [];
	// What the instance's own state record answers each reconcile read, in order, falling back to one that reports a ready instance.
	stateRecords: ExecResult[] = [];
	stateRecordReads = 0;
	// The host-key policy each state-record probe ran under.
	stateRecordHostKeyPolicies: Array<boolean | undefined> = [];
	trueThrows = false;
	trueResult: ExecResult | null = null;
	// The fake probe writes the pin into the known-hosts file the delivery reads, the way ssh's accept-new does; a test clearing this is an instance whose pin ssh could not save.
	recordPinOnProbe = true;
	pinFile: FakeFileAccess | null = null;
	statusQueue: ExecResult[] = [];
	lastStatus: ExecResult = { code: 1, stdout: "", stderr: "no status" };

	// A destination the transport refuses outright, scripted so a test can put the refusal in a later connect than the first.
	destinationRefusal: SshDestinationError | null = null;

	// The real transport refuses a destination ssh would read as something other than the host the caller named, so the fake refuses it the same way instead of standing in for a connection ssh never makes.
	async connect(target: SshTarget): Promise<void> {
		if (this.destinationRefusal !== null) throw this.destinationRefusal;
		sshDestination(target.user, target.host);
		this.connectCalls += 1;
		this.targets.push(target);
	}

	private recordPin(): void {
		if (!this.recordPinOnProbe || this.pinFile === null) return;
		const target = this.targets.at(-1);
		if (target === undefined) return;
		this.pinFile.files.set(
			KNOWN_HOSTS_PATH,
			new TextEncoder().encode(`${target.hostKeyAlias} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpin\n`),
		);
	}

	async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		if (opts?.stdin !== undefined) {
			this.pushes.push({ command, bytes: opts.stdin, acceptNewHostKey: opts.acceptNewHostKey });
			if (this.pushFailures.some((marker) => command.includes(marker))) {
				return {
					code: 255,
					stdout: "",
					stderr: `Load key "${opts.cwd ?? "/keys/id_ed25519"}": invalid format.`,
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		}
		if (command === "true") {
			this.probeHostKeyPolicies.push(opts?.acceptNewHostKey);
			if (this.trueThrows) throw new SshError("ssh connection refused");
			const result = this.trueResult ?? { code: 0, stdout: "", stderr: "" };
			if (result.code === 0 && opts?.acceptNewHostKey === true) this.recordPin();
			return result;
		}
		if (command.includes("status")) {
			const next = this.statusQueue.shift();
			if (next !== undefined) this.lastStatus = next;
			return this.lastStatus;
		}
		if (command.includes("up.sh")) {
			this.upCalls.push(command);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (command.includes(hostStateRecordPath())) {
			this.stateRecordReads += 1;
			this.stateRecordHostKeyPolicies.push(opts?.acceptNewHostKey);
			return this.stateRecords.shift() ?? { code: 0, stdout: stateRecord("ready", true), stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	}

	async close(): Promise<void> {}
	on(): void {}
}

class FakeTunnel implements Tunnel {
	opened: TunnelName[] = [];
	failures: TunnelName[] = [];
	openAttempts = 0;
	openErrors: Error[] = [];
	async openNamed(_target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		this.openAttempts += 1;
		const error = this.openErrors.shift();
		if (error !== undefined) throw error;
		if (this.failures.includes(name)) throw new SshError(`tunnel ${name} refused`);
		this.opened.push(name);
		return { localPort: 0, close: async () => {} };
	}
	async closeAll(): Promise<void> {}
}

// The public line of the key the provisioner's settings say the control plane owns, which the vendor listing below holds under the control-plane name.
const CONTROL_KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIcontrolPlaneTestKey";

// The public line of a stored key the operator supplied, which every name a launch attaches has to hold while that key is the one stored.
const OPERATOR_KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIoperatorTestKey";

class FakeMassed implements MassedClient {
	inventoryResult: GpuSku[] = [pro6000()];
	inventoryCalls = 0;
	sshKeysResult: SshKey[] = [{ id: "key-1", name: "tela control", publicKey: CONTROL_KEY_LINE }];
	instance: MassedInstance | null = null;
	launchResults: Array<{ uuid: string; warning?: string }> = [];
	launchErrors: Error[] = [];
	terminateErrors: Error[] = [];
	launchCalls: LaunchSpec[] = [];
	restartCalls: string[][] = [];
	restartErrors: Error[] = [];
	terminateCalls: string[][] = [];
	getInstanceResponses: Array<MassedInstance | null | Error> = [];
	private readonly terminated = new Set<string>();

	async inventory(): Promise<GpuSku[]> {
		this.inventoryCalls += 1;
		return this.inventoryResult;
	}
	async getInstance(uuid: string): Promise<MassedInstance | null> {
		const next = this.getInstanceResponses.shift();
		if (next !== undefined) {
			if (next instanceof Error) throw next;
			return next === null ? null : { ...next, uuid };
		}
		if (this.terminated.has(uuid)) return null;
		if (this.instance === null) return null;
		return { ...this.instance, uuid };
	}
	async launch(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }> {
		this.launchCalls.push(spec);
		const error = this.launchErrors.shift();
		if (error !== undefined) throw error;
		const result = this.launchResults.shift();
		if (result !== undefined) return result;
		return { uuid: "uuid-1" };
	}
	async restart(uuids: string[]): Promise<void> {
		this.restartCalls.push(uuids);
		const error = this.restartErrors.shift();
		if (error !== undefined) throw error;
	}
	async terminate(uuids: string[]): Promise<void> {
		this.terminateCalls.push(uuids);
		const error = this.terminateErrors.shift();
		if (error !== undefined) throw error;
		for (const uuid of uuids) this.terminated.add(uuid);
	}
	async createSshKey(): Promise<void> {}
	async listSshKeys(): Promise<SshKey[]> {
		return this.sshKeysResult;
	}
	async validateToken(): Promise<{ valid: boolean }> {
		return { valid: true };
	}
}

// An absent instance is subject to no idle window: it has no idle deadline, and the window length the view carries with it is the deployment's.
const NO_IDLE_WINDOW = { deadlineMs: null, timeoutMs: 20 * 60_000 };

function pro6000(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		serversAvailable: 1,
		...overrides,
	};
}

function pro6000LowStorage(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell_low_storage",
		priceCentsPerHour: 219,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 350 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		serversAvailable: 1,
		...overrides,
	};
}

function massedInstance(overrides: Partial<MassedInstance> = {}): MassedInstance {
	return {
		uuid: "uuid-1",
		name: "tela-control-test",
		ip: "203.0.113.10",
		username: "root",
		status: "running",
		osBooted: true,
		active: true,
		image: "tela-runtime",
		product: { name: "gpu_1x_pro_6000_blackwell", priceHr: 3.62, finalPriceHr: 3.62 },
		...overrides,
	};
}

function seededRecord(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
	return {
		uuid: "uuid-1",
		name: "tela-control-test",
		productName: "gpu_1x_pro_6000_blackwell",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: null,
		status: "ready",
		osBooted: true,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
		launchWarning: null,
		launchedAt: "2026-01-01T00:00:00.000Z",
		readyAt: "2026-01-01T00:05:00.000Z",
		idleSince: null,
		terminatedAt: null,
		lastError: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:05:00.000Z",
		...overrides,
	};
}

// A refused restart carries the classification as a ProvisionError, so these tests narrow the refused arm and read the kind and message off it instead of matching a message alone.
function refusedProvisionFailure(start: RestartStart): ProvisionError {
	if (start.kind !== "refused") throw new Error(`expected a refused restart, got ${start.kind}`);
	if (!(start.error instanceof ProvisionError)) {
		throw new Error(`expected a ProvisionError, got ${errorMessage(start.error)}`);
	}
	return start.error;
}

// What the probe reads off the instance's state record, which is the same reading the launch command and bootstrap leave behind; the two delivered files sit beside the record in it, so a test meaning a healthy instance names both as present.
function stateRecord(
	phase: string,
	ready: boolean,
	detail: { step?: string; error?: string; archive?: "present" | "missing"; secrets?: "present" | "missing" } = {},
): string {
	return [
		`secrets=${detail.secrets ?? "present"}`,
		`archive=${detail.archive ?? "present"}`,
		"state=present",
		`phase=${phase}`,
		`ready=${ready ? "true" : "false"}`,
		`step=${detail.step ?? phase}`,
		`error=${detail.error ?? ""}`,
	].join("\n") + "\n";
}

function readyStatus(): string {
	const state: HostState = {
		phase: "ready",
		step: "ready",
		ready: true,
		error: null,
		guardOk: true,
		admit: true,
		models: [
			{
				name: "tela",
				container: "tela",
				port: 8765,
				running: true,
				health: "ok",
				vramUsedMb: 0,
				vramUsedGb: 0,
			},
		],
	};
	return JSON.stringify({
		host: {
			phase: state.phase,
			bootstrap_step: state.step,
			ready: state.ready,
			error: state.error,
			queue: { guard_ok: state.guardOk, admit: state.admit },
		},
		models: state.models,
	});
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
	const base: Settings = {
		web: { publicOrigin: "https://control.example:8443" },
		massed: {
			token: null,
			extraSshKeyName: null,
		},
		ssh: {
			privateKeyPath: "/keys/id_ed25519",
			keyOwner: "control-plane",
			storedPublicKeyLine: CONTROL_KEY_LINE,
		},
		tela: {
			loraUrl: null,
			loraStrength: 1.0,
			sampler: "lcm",
			sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
			steps: null,
			shift: null,
			cfg: null,
		},
	};
	return { ...base, ...overrides };
}

function makeConstants(overrides: Partial<ControlConstants> = {}): ControlConstants {
	const base: ControlConstants = {
		web: { sessionHours: 168 },
		massed: {
			baseUrl: "https://vm.example/api/v1",
			regionName: "any",
			productNames: ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"],
			launchImageId: 184,
			instanceNamePrefix: "tela-control",
			controlKeyName: "tela control",
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 2, sshTimeoutSec: 2, teardownTimeoutSec: 5 },
		watchdog: { idleMinutes: 20, reminderMinutes: [15, 10, 5], pollIntervalSec: 30 },
		queue: { maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
		ssh: {
			user: "root",
			port: 22,
			knownHostsPath: "/data/known_hosts",
			connectTimeoutSec: 20,
			keepaliveSec: 15,
			tunnels: { tela: 8765 },
		},
		host: {
			payloadDir: "/opt/tela-control",
			bootstrapScript: "host/bootstrap.sh",
			upScript: "host/up.sh",
			teardownScript: "host/teardown.sh",
			statusScript: "host/status.sh",
			telaImage: "ghcr.io/micahzoltu/tela:latest@sha256:11f079c045065fb80f914c9e609122c0ddeb9487a4561f6ad66706a919711d93",
			modelRepositories: ["ideogram-ai/Ideogram-4.6-dev-Comfy", "Comfy-Org/MiniMax-H3"],
		},
	};
	return { ...base, ...overrides };
}

let records: InstanceRecordStore;
let recordFiles: MemoryConfigFiles;
let jobs: JobStore;
let clock: FakeClock;
let massed: FakeMassed;
let ssh: FakeSsh;
let tunnels: FakeTunnel;
let hub: FakeHub;
let settings: Settings;
let constants: ControlConstants;
let controlKeyRegistration: MutableControlKeyRegistrationState;
let gate: TeardownGate;
let hostPayloadFiles: FakeFileAccess;
// A test that means an instance whose host delivery finds its pin missing hands the provisioner a delivery of its own, because the real one reads the same pin the state-record read just accepted.
let hostDeliveryOverride: HostDelivery | null = null;

// The delivery reads the payload it pushes out of the host directory, so a test hands it an in-memory host script rather than the repository's.
const HOST_SOURCE_DIR = "/host-payload-source";
const KNOWN_HOSTS_PATH = "/data/known_hosts";
const RECORD_PATH = makePaths("/control-test").instancePath;
const HOST_TEARDOWN_COMMAND = "if [ -f '/opt/tela-control/host/teardown.sh' ]; then bash '/opt/tela-control/host/teardown.sh'; fi";

function hostFiles(bootstrap = "#!/usr/bin/env bash\n"): FakeFileAccess {
	const files = new FakeFileAccess();
	files.files.set(join(HOST_SOURCE_DIR, "bootstrap.sh"), new TextEncoder().encode(bootstrap));
	return files;
}

const ENGINE_KEY_PATH = makePaths("/control-test").telaApiKeyPath;
const FIRST_MINTED_ENGINE_KEY = "a".repeat(64);
const SECOND_MINTED_ENGINE_KEY = "b".repeat(64);
const STORED_ENGINE_KEY = "1".repeat(64);
const GENERATED_ENGINE_KEY = "2".repeat(64);

// A control plane that already holds its engine API key, which is what a record left by an earlier launch of the same control plane is read against.
function storedTelaApiKey(): TelaApiKey {
	const files = makeConfigFiles();
	files.files.set(ENGINE_KEY_PATH, `${STORED_ENGINE_KEY}\n`);
	return createTelaApiKey({ path: ENGINE_KEY_PATH, files, randomKey: () => GENERATED_ENGINE_KEY });
}

// A control plane whose engine key file holds no key yet: the next launch mints one.
function emptyTelaApiKey(randomKey: () => string = () => GENERATED_ENGINE_KEY): TelaApiKey {
	return createTelaApiKey({ path: ENGINE_KEY_PATH, files: makeConfigFiles(), randomKey });
}

function makeProvisioner(
	overrides: Partial<Settings> = {},
	telaApiKey: TelaApiKey = storedTelaApiKey(),
	logger: Logger = new Logger("error", () => {}, null),
	hfToken: string | null = "hf-secret",
): InstanceProvisioner {
	settings = makeSettings(overrides);
	constants = makeConstants();
	return new InstanceProvisioner({
		records,
		massed,
		ssh,
		tunnels,
		settings,
		constants,
		gate,
		settingsProvider: null,
		hub,
		logger,
		clock: clock.clock,
		sleep: clock.sleep,
		random: () => 1,
		instanceName: "tela-control-test",
		telaApiKey,
		hfTokenProvider: () => hfToken,
		hostDelivery:
			hostDeliveryOverride ??
			createHostDelivery({
				ssh,
				files: hostPayloadFiles,
				hostDir: HOST_SOURCE_DIR,
				payloadDir: constants.host.payloadDir,
				bootstrapScript: constants.host.bootstrapScript,
				stateRecordPath: hostStateRecordPath(),
				knownHostsPath: KNOWN_HOSTS_PATH,
				logger,
				operatorLocalValues: () => ({
					privateKeyPath: settings.ssh.privateKeyPath,
					controlPath: null,
					knownHostsPath: constants.ssh.knownHostsPath,
					loginUser: "root",
				}),
			}),
		controlKeyRegistration,
	});
}

// The watchdog tick the running control plane drives, over the real provisioner; the host teardown is skipped unless a test passes the transport that carries it, because most of these tests are about what the tick decides and what the record keeps.
function watchdogFor(provisioner: InstanceProvisioner, teardownSsh: SshTransport | null = null): IdleWatchdog {
	return new IdleWatchdog({
		queue: jobs,
		activity: { lastActivityAt: () => null, lastActivityPerUser: () => new Map() },
		hub,
		provisioner,
		constants,
		gate,
		ssh: teardownSsh,
		logger: new Logger("error", () => {}, null),
		clock: clock.clock,
		sleep: clock.sleep,
	});
}

// An instance whose host-key pin is missing refuses every connection, so the connection a teardown opens to stop its containers fails on every attempt while the paid instance still has to be terminated at the vendor.
function unreachableSsh(): SshTransport {
	return {
		connect: async () => {},
		exec: async () => ({ code: 255, stdout: "", stderr: "Host key verification failed." }),
		close: async () => {},
		on: () => {},
	};
}

beforeEach(() => {
	jobs = createJobStore({ now: () => Date.now() });
	clock = new FakeClock();
	recordFiles = makeConfigFiles();
	records = newRecordStore();
	massed = new FakeMassed();
	ssh = new FakeSsh();
	tunnels = new FakeTunnel();
	hub = new FakeHub();
	controlKeyRegistration = new MutableControlKeyRegistrationState();
	gate = new TeardownGate();
	hostPayloadFiles = hostFiles();
	ssh.pinFile = hostPayloadFiles;
	hostDeliveryOverride = null;
});

// Each control plane process reads the instance record file once when it opens, so a reboot builds a store of its own over the same file.
function newRecordStore(): InstanceRecordStore {
	return createInstanceRecordStore({ path: RECORD_PATH, files: recordFiles, now: clock.clock });
}

// A control plane that restarted holds nothing of the process that wrote the record: what the instance record file carries is the whole of what the boot adoption reads.
function rebootWithRecord(record: InstanceRecord): void {
	records.save(record);
	records = newRecordStore();
}

// The pin the boot chain's probe recorded under the instance uuid, which is what admits every later connection to that instance and nothing else.
function recordHostKeyPin(): void {
	hostPayloadFiles.files.set(
		KNOWN_HOSTS_PATH,
		new TextEncoder().encode("uuid-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpin\n"),
	);
}

// The pin the probe recorded is a line in the known-hosts file, so a test that means an instance launched before pins were recorded removes that line.
function removeHostKeyPin(): void {
	hostPayloadFiles.files.delete(KNOWN_HOSTS_PATH);
}



describe("buildLaunchCommand", () => {
	const baseOptions = {
		payloadDir: "/opt/tela-control",
		bootstrapScript: "host/bootstrap.sh",
		payloadWaitSec: 2400,
	};

	// Massed takes the startup command as one line, and the command runs on the instance before any host script or payload file exists, so it cannot lean on the payload's own work root and fetches nothing over the network.
	test("produces a single-line startup command that names no payload-side variable and fetches nothing", () => {
		const command = buildLaunchCommand("session-1", baseOptions);
		expect(command.includes("\n")).toBe(false);
		expect(command).not.toContain("WORK_DIR");
		expect(command).not.toContain("curl");
	});

	// Massed stores the startup command and echoes it back on instance reads, so a credential here would be readable by anyone holding the Massed account token.
	test("carries no credential and no control-plane address", () => {
		const command = buildLaunchCommand("session-1", baseOptions);
		expect(command).not.toContain("CONTROL_URL");
		expect(command).not.toContain("HF_TOKEN");
		expect(command).not.toContain("Bearer");
		expect(command).not.toContain("https://");
	});
});

describe("InstanceProvisioner launch sequence", () => {
	test("launches, boots, and reaches ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.readyAt).not.toBeNull();
		expect(record.ip).toBe("203.0.113.10");
		expect(hub.statuses()).toEqual(["launching", "booting", "ready"]);
		expect(ssh.execCalls).toContain("bash '/opt/tela-control/host/status.sh' '--json'");

		const spec = massed.launchCalls[0];
		if (spec === undefined) throw new Error("no launch was recorded");
		expect(spec.imageId).toBe(constants.massed.launchImageId);
		expect(spec.productName).toBe("gpu_1x_pro_6000_blackwell");
		expect(spec.regionName).toBe("any");
		expect(spec.sshKeys).toEqual(["tela control"]);
		expect(spec.command).toContain("/opt/tela-control/host-payload.tar.gz");
		expect(spec.command).not.toContain("WORK_DIR");
		expect(spec.command).not.toContain("HF_TOKEN");
		// The instance is served over the SSH channel the control plane opens to it, so the command fetches nothing and carries no credential.
		expect(spec.command).not.toContain("CONTROL_URL");
		expect(spec.command).not.toContain("curl");
		expect(spec.instanceName).toBe("tela-control-test");

		const stored = records.current();
		expect(stored?.status).toBe("ready");
	});

	test("fails when the product is not offered", async () => {
		massed.inventoryResult = [pro6000({ name: "other" })];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("product not offered");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("settles the record in error when capacity is unavailable", async () => {
		massed.inventoryResult = [pro6000({ capacityAvailable: false })];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("no capacity");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("launches on the next request after a failed launch", async () => {
		massed.inventoryResult = [pro6000({ capacityAvailable: false })];
		const provisioner = makeProvisioner();
		const failed = await provisioner.ensureInstance();
		expect(failed.status).toBe("error");

		massed.inventoryResult = [pro6000()];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.uuid).toBe("uuid-1");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("names the refused product on the record when capacity is unavailable", async () => {
		massed.inventoryResult = [pro6000LowStorage({ capacityAvailable: false })];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.productName).toBe("gpu_1x_pro_6000_blackwell_low_storage");
		expect(record.priceCentsPerHour).toBe(219);
	});

	test("settles the record in error when the inventory read fails with a transport error", async () => {
		massed.inventory = async () => {
			throw new MassedTransportError("inventory down");
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("inventory failed");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails when the control-plane SSH key is not registered", async () => {
		massed.sshKeysResult = [];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("SSH key");
	});

	test("honors a region override passed to ensureInstance", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance({ regionName: "us-west" });

		expect(record.region).toBe("us-west");
		expect(massed.launchCalls[0]?.regionName).toBe("us-west");
	});

	test("applies a region override to that launch alone", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance({ regionName: "us-west" });

		await provisioner.terminate("manual terminate");
		massed.instance = massedInstance();
		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const second = await provisioner.ensureInstance();

		expect(second.region).toBe("any");
		expect(massed.launchCalls).toHaveLength(2);
		expect(massed.launchCalls[1]?.regionName).toBe("any");
	});

	test("is idempotent while an instance is ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		await provisioner.ensureInstance();
		expect(massed.launchCalls).toHaveLength(1);
	});

	// A control plane that lost its own state holds no key for the instance's engine, which is what it can no longer reach: the live instance is replaced rather than left unusable.
	test("replaces an active instance when the tela api key is not stored", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const first = makeProvisioner(
			{},
			emptyTelaApiKey(() => FIRST_MINTED_ENGINE_KEY),
		);
		await first.ensureInstance();

		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const restarted = makeProvisioner(
			{},
			emptyTelaApiKey(() => SECOND_MINTED_ENGINE_KEY),
		);
		const record = await restarted.ensureInstance();

		expect(record.uuid).toBe("uuid-2");
		expect(record.status).toBe("ready");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(massed.launchCalls).toHaveLength(2);
		expect(records.current()?.uuid).toBe("uuid-2");
	});

	test("opens the named tunnels before reaching ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(tunnels.opened).toEqual(["tela"]);
	});

	test("fails to error when a tunnel cannot be established", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["tela"];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("tunnel");
		expect(tunnels.opened).toEqual([]);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(record.terminatedAt).not.toBeNull();
	});

	test("terminates the instance when tunnel setup fails outside SshError", async () => {
		massed.instance = massedInstance();
		for (let i = 0; i < 3; i += 1) tunnels.openErrors.push(new Error("ssh control socket cleanup failed"));
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("ssh control socket cleanup failed");
		expect(tunnels.openAttempts).toBe(3);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(record.terminatedAt).not.toBeNull();
	});

	test("keeps the teardown failure visible when terminating after a tunnel failure also fails", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["tela"];
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.terminatedAt).toBeNull();
		expect(record.lastError).toContain("tunnel setup failed");
		expect(record.lastError).toContain("terminate failed after 5 attempts");
		expect(record.lastError).toContain("may still be live");
	});

	test("recovers from a transient tunnel failure on a retry", async () => {
		massed.instance = massedInstance();
		tunnels.openErrors.push(new SshError("tunnel tela refused"));
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(tunnels.openAttempts).toBe(2);
		expect(massed.terminateCalls).toEqual([]);
	});

	test("stops retrying the tunnel once the attempt bound is spent", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["tela"];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(tunnels.openAttempts).toBe(3);
	});

	test("stops promising a retry once the last tunnel attempt fails", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["tela"];
		const lines: string[] = [];
		const provisioner = makeProvisioner({}, undefined, new Logger("warn", (line) => lines.push(line), null));

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const warnings = lines.filter((line) => line.includes("tunnel open attempt failed"));
		expect(warnings).toHaveLength(tunnels.openAttempts);
		expect(warnings.filter((line) => line.includes("will retry"))).toHaveLength(tunnels.openAttempts - 1);
	});

	test("redacts a secret-shaped tunnel failure in the warn lines and in lastError", async () => {
		massed.instance = massedInstance();
		for (let i = 0; i < 3; i += 1) tunnels.openErrors.push(new SshError("tunnel tela refused token=tunnel-secret"));
		const lines: string[] = [];
		const provisioner = makeProvisioner({}, undefined, new Logger("warn", (line) => lines.push(line), null));

		const record = await provisioner.ensureInstance();

		const warnings = lines.filter((line) => line.includes("tunnel open attempt failed"));
		expect(warnings).toHaveLength(tunnels.openAttempts);
		for (const line of warnings) {
			expect(line).not.toContain("tunnel-secret");
		}
		expect(record.lastError).not.toContain("tunnel-secret");
	});

	test("stops retrying the tunnel once another writer settles the record", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["tela"];
		let provisioner: InstanceProvisioner | null = null;
		let terminated = false;
		clock.sleep = async (ms: number) => {
			clock.now += ms;
			if (terminated || provisioner === null || tunnels.openAttempts === 0) return;
			terminated = true;
			await provisioner.terminate("manual terminate");
		};
		provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("terminated");
		expect(tunnels.openAttempts).toBe(1);
	});

	test("leaves a record another writer settles during the last tunnel attempt alone", async () => {
		massed.instance = massedInstance();
		let provisioner: InstanceProvisioner | null = null;
		const refused = tunnels.openNamed.bind(tunnels);
		tunnels.openNamed = async (target, name) => {
			if (tunnels.openAttempts === 2 && provisioner !== null) await provisioner.terminate("manual terminate");
			return refused(target, name);
		};
		tunnels.failures = ["tela"];
		provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("terminated");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("keeps polling boot through a transient getInstance error", async () => {
		massed.getInstanceResponses.push(
			new MassedTransportError("network reset"),
			massedInstance(),
		);
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
	});

	test("keeps polling while a freshly launched instance is not listed yet", async () => {
		massed.getInstanceResponses.push(null, null, massedInstance());
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.uuid).toBe("uuid-1");
	});

	test("terminates and names an instance that is never listed once the registration grace expires", async () => {
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never registered with Massed");
		expect(record.lastError).not.toContain("out-of-band");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("tolerates a not-found terminate for an instance that never registered", async () => {
		massed.terminateErrors.push(new MassedNotFoundError(404, "not_found", "instance is gone"));
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never registered with Massed");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("treats an instance that vanishes after it was listed as gone", async () => {
		massed.getInstanceResponses.push(
			massedInstance({ osBooted: false, ip: null }),
			null,
		);
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(record.terminatedAt).not.toBeNull();
	});

	test("waits out the registration grace for a not-found answer before the instance was ever listed", async () => {
		massed.getInstanceResponses.push(
			new MassedNotFoundError(404, "not_found", "gone"),
		);
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never registered with Massed");
		expect(record.lastError).not.toContain("out-of-band");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("treats a not-found answer after the instance was listed as gone", async () => {
		massed.getInstanceResponses.push(
			massedInstance({ osBooted: false, active: false, ip: null }),
			new MassedNotFoundError(404, "not_found", "gone"),
		);
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(record.terminatedAt).not.toBeNull();
	});
});

describe("InstanceProvisioner launch preconditions", () => {
	test("refuses a launch whose public origin is served in the open without TLS, before any vendor call", async () => {
		const provisioner = makeProvisioner({ web: { publicOrigin: "http://control.example" } });

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("settings.web.publicOrigin");
		expect(record.lastError).toContain("session cookie");
		expect(massed.launchCalls).toHaveLength(0);
		expect(massed.inventoryCalls).toBe(0);
	});

	// Nothing the instance does reaches back to the control plane, so a control plane served on loopback over plain http launches an instance without a TLS proxy.
	test("launches from a control plane served on loopback over plain http", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({ web: { publicOrigin: "http://localhost:8080" } });

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("refuses a launch with a bare-tag engine image before any vendor call", async () => {
		const provisioner = makeProvisioner();
		constants.host.telaImage = "ghcr.io/micahzoltu/tela:latest";

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("not digest-pinned");
		expect(massed.launchCalls).toHaveLength(0);
		expect(massed.inventoryCalls).toBe(0);
	});

	test("refuses a launch whose stored settings set steps beside a sigma schedule before any vendor call", async () => {
		const provisioner = makeProvisioner({
			tela: {
				...makeSettings().tela,
				steps: 28,
				sigmaKnots: "1.0,0.0",
			},
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("settings.tela.steps");
		expect(massed.launchCalls).toHaveLength(0);
		expect(massed.inventoryCalls).toBe(0);
	});
});

describe("InstanceProvisioner engine launch environment", () => {
	test("passes the LoRA quadruple and the engine settings from the stored link, and injects only host and engine names", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({
			tela: {
				loraUrl: "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
				loraStrength: 1.0,
				sampler: "lcm",
				sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
				steps: null,
				shift: null,
				cfg: null,
			},
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const command = massed.launchCalls[0]?.command ?? "";
		expect(command).toContain(
			"TELA_LORA_DOWNLOAD='Comfy-Org/MiniMax-H3|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|main'",
		);
		expect(command).toContain("TELA_LORA_STRENGTH='1'");
		expect(command).toContain("TELA_SAMPLER='lcm'");
		expect(command).toContain("TELA_SIGMA_KNOTS='1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0'");
		expect(command).toContain("TELA_STEPS=''");
		expect(command).toContain("TELA_SHIFT=''");
		expect(command).toContain("TELA_CFG=''");
		// Which names the launch carries is host/env.sh's HOST_INJECTED_NAMES and host/state.sh's HOST_STATE_ENGINE_NAMES, so this holds only what the command's own closure promises: no injected name sits outside the host and engine namespaces.
		const envPrefix = command.slice(0, command.indexOf(" bash -lc "));
		const envNames = envPrefix.split(" ").map((pair) => pair.split("=")[0] ?? "");
		expect(envNames.length).toBeGreaterThan(0);
		for (const name of envNames) {
			expect(name).toMatch(/^(HOST|TELA)_[A-Z0-9_]+$/);
		}
	});

	test("leaves the LoRA download empty when no link is configured", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const command = massed.launchCalls[0]?.command ?? "";
		expect(command).toContain("TELA_LORA_DOWNLOAD=''");
		expect(command).toContain("TELA_LORA_STRENGTH='1'");
		expect(command).toContain("TELA_SAMPLER='lcm'");
		expect(command).toContain("TELA_SIGMA_KNOTS='1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0'");
		expect(command).toContain("TELA_STEPS=''");
		expect(command).toContain("TELA_SHIFT=''");
		expect(command).toContain("TELA_CFG=''");
	});

	test("passes steps, shift, and cfg with blank sampler and knots when the stored recipe leaves them off", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({
			tela: {
				loraUrl: "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
				loraStrength: 1.0,
				sampler: null,
				sigmaKnots: null,
				steps: 28,
				shift: "12/3",
				cfg: 3.5,
			},
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const command = massed.launchCalls[0]?.command ?? "";
		expect(command).toContain("TELA_SAMPLER=''");
		expect(command).toContain("TELA_SIGMA_KNOTS=''");
		expect(command).toContain("TELA_STEPS='28'");
		expect(command).toContain("TELA_SHIFT='12/3'");
		expect(command).toContain("TELA_CFG='3.5'");
	});
});

describe("InstanceProvisioner product preference", () => {
	test("launches the first preferred product that has capacity", async () => {
		massed.inventoryResult = [pro6000(), pro6000LowStorage()];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(massed.launchCalls[0]?.productName).toBe("gpu_1x_pro_6000_blackwell_low_storage");
		expect(record.productName).toBe("gpu_1x_pro_6000_blackwell_low_storage");
		expect(record.priceCentsPerHour).toBe(219);
	});

	test("falls back to the next preferred product when the first has no capacity", async () => {
		massed.inventoryResult = [pro6000LowStorage({ capacityAvailable: false }), pro6000()];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(massed.launchCalls[0]?.productName).toBe("gpu_1x_pro_6000_blackwell");
		expect(record.productName).toBe("gpu_1x_pro_6000_blackwell");
		expect(record.priceCentsPerHour).toBe(362);
	});

	test("settles the record in error with every product named when none has capacity", async () => {
		massed.inventoryResult = [
			pro6000LowStorage({ capacityAvailable: false }),
			pro6000({ capacityAvailable: false }),
		];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("gpu_1x_pro_6000_blackwell_low_storage (no capacity)");
		expect(record.lastError).toContain("gpu_1x_pro_6000_blackwell (no capacity)");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("logs a capacity refusal with the products tried and their capacity state", async () => {
		const lines: string[] = [];
		massed.inventoryResult = [pro6000LowStorage({ capacityAvailable: false })];
		const provisioner = makeProvisioner(
			{},
			undefined,
			new Logger("info", (line) => lines.push(line), null),
		);

		await provisioner.ensureInstance();

		const refusal = lines.find((line) => line.includes("instance launch refused"));
		if (refusal === undefined) throw new Error("no refusal log line");
		expect(refusal).toContain("\"level\":\"warn\"");
		expect(refusal).toContain(
			"{\"productName\":\"gpu_1x_pro_6000_blackwell_low_storage\",\"offered\":true,\"capacityAvailable\":false",
		);
		expect(refusal).toContain(
			"{\"productName\":\"gpu_1x_pro_6000_blackwell\",\"offered\":false,\"capacityAvailable\":false",
		);
	});
});

describe("InstanceProvisioner SSH login user", () => {
	test("connects as the login user Massed reports for the instance", async () => {
		massed.instance = massedInstance({ username: "Ubuntu" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.sshUser).toBe("Ubuntu");
		expect(ssh.targets.length).toBeGreaterThan(0);
		expect(ssh.targets.every((target) => target.user === "Ubuntu")).toBe(true);
	});

	test("falls back to the configured user when Massed reports none", async () => {
		massed.instance = massedInstance({ username: null });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.sshUser).toBeNull();
		expect(ssh.targets.every((target) => target.user === "root")).toBe(true);
	});

	test("keeps the reported login user when a later response omits it", async () => {
		massed.instance = massedInstance({ username: "Ubuntu" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.instance = massedInstance({ username: null });

		const record = await provisioner.refresh();

		expect(record.sshUser).toBe("Ubuntu");
	});

	test("keeps the reported login user when a later response reports a blank one", async () => {
		massed.instance = massedInstance({ username: "Ubuntu" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.instance = massedInstance({ username: "" });

		const record = await provisioner.refresh();

		expect(record.sshUser).toBe("Ubuntu");
	});

	test("does not carry the login user of a stored instance launched on another image", async () => {
		// A record stored by a build that launched on a different image keeps that image id, which is what tells this launch the login user it names may not exist on this image.
		records.save(
			seededRecord({
				uuid: "uuid-old",
				imageId: 9,
				sshUser: "Ubuntu",
				status: "terminated",
				terminatedAt: "2026-01-01T00:10:00.000Z",
			}),
		);
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const command = massed.launchCalls[0]?.command ?? "";
		expect(command).not.toContain("HOST_LOGIN_USER='Ubuntu'");
		expect(command).toContain("HOST_LOGIN_USER='root'");
	});

	test("carries the last reported login user into the next launch command", async () => {
		massed.instance = massedInstance({ username: "Ubuntu" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();

		await provisioner.terminate("test relaunch");
		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const command = massed.launchCalls[1]?.command ?? "";
		expect(command).toContain("HOST_LOGIN_USER='Ubuntu'");
	});
});

describe("InstanceProvisioner SSH key selection", () => {
	test("attaches the control-plane key and the operator's extra key", async () => {
		massed.sshKeysResult = [
			{ id: "key-1", name: "tela control", publicKey: CONTROL_KEY_LINE },
			{ id: "key-2", name: "laptop", publicKey: "ssh-ed25519 BBBB" },
		];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, extraSshKeyName: "laptop" },
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(massed.launchCalls[0]?.sshKeys).toEqual(["tela control", "laptop"]);
	});

	test("fails naming the control-plane key when the vendor has not registered it", async () => {
		massed.sshKeysResult = [];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain(constants.massed.controlKeyName);
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails before launching when Massed holds a different key under the control-plane name", async () => {
		massed.sshKeysResult = [{ id: "key-1", name: "tela control", publicKey: "ssh-ed25519 AAAAdifferent" }];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain(constants.massed.controlKeyName);
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("tells the operator why the control-plane key registration was refused when a launch refuses", async () => {
		massed.sshKeysResult = [];
		controlKeyRegistration.recordFailure("token lacks ssh key scope");
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("token lacks ssh key scope");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails naming the operator's extra key when the vendor has not registered it", async () => {
		massed.sshKeysResult = [{ id: "key-1", name: "tela control", publicKey: CONTROL_KEY_LINE }];
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, extraSshKeyName: "laptop" },
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("laptop");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("attaches only the operator's key when the stored private key is the operator's", async () => {
		massed.sshKeysResult = [{ id: "key-1", name: "laptop", publicKey: OPERATOR_KEY_LINE }];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, extraSshKeyName: "laptop" },
			ssh: {
				privateKeyPath: "/keys/id_ed25519",
				keyOwner: "operator",
				storedPublicKeyLine: OPERATOR_KEY_LINE,
			},
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(massed.launchCalls[0]?.sshKeys).toEqual(["laptop"]);
	});

	test("fails before launching when Massed holds another key under the operator's named key", async () => {
		massed.sshKeysResult = [{ id: "key-1", name: "laptop", publicKey: "ssh-ed25519 AAAAsomeoneElse" }];
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, extraSshKeyName: "laptop" },
			ssh: {
				privateKeyPath: "/keys/id_ed25519",
				keyOwner: "operator",
				storedPublicKeyLine: OPERATOR_KEY_LINE,
			},
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("laptop");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("refuses with the setting name when the stored key is the operator's and no extra key is named", async () => {
		const provisioner = makeProvisioner({
			ssh: { privateKeyPath: "/keys/id_ed25519", keyOwner: "operator", storedPublicKeyLine: null },
		});

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("massed.extraSshKeyName");
		expect(massed.launchCalls).toHaveLength(0);
	});
});

describe("InstanceProvisioner launch warning policy", () => {
	test("continues degraded when the launch returns a warning", async () => {
		massed.launchResults.push({ uuid: "uuid-1", warning: "quota exceeded" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(record.degraded).toBe(true);
		expect(record.launchWarning).toBe("quota exceeded");
	});
});

describe("InstanceProvisioner failure modes", () => {
	test("402 billing is terminal and not retried", async () => {
		massed.launchErrors.push(new MassedBillingError(402, "billing", "billing not configured"));
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("403 permission is terminal", async () => {
		massed.launchErrors.push(new MassedPermissionError(403, "forbidden", "missing scope"));
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("422 validation is terminal", async () => {
		massed.launchErrors.push(new MassedValidationError(422, "invalid", "bad imageId"));
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("429 is retried with backoff and then succeeds", async () => {
		massed.launchErrors.push(new MassedRateLimitError(429, "rate", "slow down"));
		massed.launchResults.push({ uuid: "uuid-1" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(massed.launchCalls).toHaveLength(2);
	});

	// A launch whose response the vendor lost is retried at the vendor: the record file is the only means by which this deployment finds an instance, so nothing is looked up to adopt it.
	test("retries a launch that timed out and adopts nothing from the vendor account", async () => {
		massed.launchErrors.push(new MassedTimeoutError("launch timed out"));
		massed.launchResults.push({ uuid: "uuid-1" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(record.uuid).toBe("uuid-1");
		expect(massed.launchCalls).toHaveLength(2);
	});

	test("restarts once then terminates and errors when the instance never boots", async () => {
		massed.instance = massedInstance({ osBooted: false, active: true });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("never booted");
		expect(massed.restartCalls).toEqual([["uuid-1"]]);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("names the last poll error in the reason when the instance never boots", async () => {
		massed.getInstance = async () => {
			throw new MassedTransportError("vendor payload unreadable");
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never booted");
		expect(record.lastError).toContain("vendor payload unreadable");
	});

	test("restarts once then terminates and errors when SSH is unreachable", async () => {
		massed.instance = massedInstance();
		ssh.trueThrows = true;
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("SSH unreachable");
		expect(massed.restartCalls).toEqual([["uuid-1"]]);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	// An address ssh would split at its own `@` reaches a host this launch never chose, so the target is refused outright: the launch ends on that refusal with no probe run and no restart, instead of the target reading as an unreachable host the window keeps probing.
	test("ends the launch on a refused ssh target instead of probing it as unreachable", async () => {
		massed.instance = massedInstance({ ip: "evil@203.0.113.10" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		expect(lastError).toContain("SSH target refused");
		expect(lastError).toContain("evil@203.0.113.10");
		expect(lastError).not.toContain("SSH unreachable");
		expect(ssh.execCalls).toEqual([]);
		expect(massed.restartCalls).toEqual([]);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	// The window after the restart ends the launch on a refused destination too, and the refusal is not a payload delivery fault.
	test("ends the launch on a refused ssh target in the window after the restart", async () => {
		massed.instance = massedInstance();
		ssh.trueThrows = true;
		const provisioner = makeProvisioner();
		massed.restart = async (uuids: string[]) => {
			massed.restartCalls.push(uuids);
			ssh.destinationRefusal = new SshDestinationError(
				'ssh destination "root@-oProxyCommand=/bin/true" would be read as an option',
			);
		};

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		expect(lastError).toContain("SSH target refused");
		expect(lastError).toContain("read as an option");
		expect(lastError).not.toContain("host delivery failed");
		expect(massed.restartCalls).toEqual([["uuid-1"]]);
		expect(ssh.pushes).toEqual([]);
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("names the redacted SSH probe reason in lastError when the instance stays unreachable", async () => {
		massed.instance = massedInstance();
		ssh.trueResult = {
			code: 255,
			stdout: "",
			stderr: "Permission denied (publickey): token=ssh-probe-token",
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		expect(lastError).toContain("SSH unreachable");
		expect(lastError).toContain("Permission denied (publickey)");
		expect(lastError).not.toContain("ssh-probe-token");
	});

	test("scrubs the operator's key path, known hosts path, and login user out of the SSH probe reason", async () => {
		massed.instance = massedInstance();
		ssh.trueResult = {
			code: 255,
			stdout: "",
			stderr: [
				'Load key "/var/lib/control/secrets/ssh_key": invalid format.',
				"Failed to add the host to the list of known hosts (/var/lib/control/secrets/known_hosts).",
				"root@203.0.113.10: Permission denied (publickey).",
			].join("\n"),
		};
		const provisioner = makeProvisioner({
			ssh: {
				privateKeyPath: "/var/lib/control/secrets/ssh_key",
				keyOwner: "control-plane",
				storedPublicKeyLine: CONTROL_KEY_LINE,
			},
		});
		constants.ssh.knownHostsPath = "/var/lib/control/secrets/known_hosts";

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		expect(lastError).toContain("SSH unreachable");
		expect(lastError).not.toContain("/var/lib/control");
		expect(lastError).not.toContain("root@");
	});

	test("scrubs a login user that ends exactly at the SSH probe excerpt cap", async () => {
		const loginUser = "tela-operator-nine-01";
		massed.instance = massedInstance({ username: null });
		// The login user's last character is the three-hundredth and the line carries on past it, where a marker appended before the scrub would leave the value followed by a dot and out of the exact-value match.
		ssh.trueResult = {
			code: 255,
			stdout: "",
			stderr: `${"Permission denied (publickey). ".repeat(9)}${loginUser} Permission denied (publickey).`,
		};
		const provisioner = makeProvisioner();
		constants.ssh.user = loginUser;

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		expect(lastError).toContain("SSH unreachable");
		expect(lastError).not.toContain("tela-operator");
	});

	test("caps the SSH probe stderr excerpt and collapses its whitespace", async () => {
		massed.instance = massedInstance();
		ssh.trueResult = {
			code: 255,
			stdout: "",
			stderr: `${"Permission denied (publickey).\n".repeat(12)}TAIL-MARKER`,
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const lastError = record.lastError ?? "";
		const reasonAt = lastError.indexOf("ssh probe exit 255: ");
		expect(reasonAt).toBeGreaterThanOrEqual(0);
		const detail = lastError.slice(reasonAt + "ssh probe exit 255: ".length);
		expect(detail).toContain("Permission denied (publickey). Permission denied");
		expect(detail).not.toContain("\n");
		expect(detail).not.toContain("TAIL-MARKER");
		expect(detail.length).toBe(MAX_STDERR_EXCERPT_CHARS + 3);
	});

	test("logs the host's failing bootstrap step and error when the host reports failure", async () => {
		massed.instance = massedInstance();
		const hostError = "image pull failed: unauthorized";
		ssh.statusQueue.push({
			code: 0,
			stdout: JSON.stringify({
				host: {
					phase: "failed",
					bootstrap_step: "pull-image",
					ready: false,
					error: hostError,
					queue: { guard_ok: false, admit: false },
				},
				models: [],
			}),
			stderr: "",
		});
		const lines: string[] = [];
		const provisioner = makeProvisioner({}, undefined, new Logger("error", (line) => lines.push(line), null));

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe(hostError);
		const failure = lines.find((line) => line.includes("instance bootstrap failed"));
		if (failure === undefined) throw new Error("no bootstrap failure log line");
		expect(failure).toContain('"level":"error"');
		expect(failure).toContain('"step":"pull-image"');
		expect(failure).toContain("unauthorized");
	});

	test("names the failing host health read in lastError when the host never becomes ready", async () => {
		massed.instance = massedInstance();
		// The status probe answers 7 every time, so the reason the record settles with has to carry that exit status: a host that answered but never became ready leaves the reason without one.
		ssh.statusQueue.push({ code: 7, stdout: "", stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("7");
		expect(record.terminatedAt).not.toBeNull();
	});

	test("logs one SSH-unreachable warning per probe window with the reason it failed, not one per attempt", async () => {
		massed.instance = massedInstance();
		ssh.trueResult = {
			code: 255,
			stdout: "",
			stderr: 'Load key "/keys/id_ed25519": error in libcrypto\nroot@203.0.113.10: Permission denied (publickey).',
		};
		const lines: string[] = [];
		const provisioner = makeProvisioner({}, undefined, new Logger("warn", (line) => lines.push(line), null));

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("SSH unreachable");
		const probes = ssh.execCalls.filter((command) => command === "true").length;
		// The settled-in-error line carries the same reason at error level, so this counts the probe window's own warnings.
		const isProbeWarning = (line: string): boolean => {
			if (!line.includes("SSH unreachable")) return false;
			return line.includes("\"level\":\"warn\"");
		};
		const warnings = lines.filter(isProbeWarning);
		expect(probes).toBeGreaterThan(warnings.length);
		expect(warnings).toHaveLength(2);
		for (const warning of warnings) expect(warning).toContain("error in libcrypto");
	});

	test("recovers a crashed container through up.sh before ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({
			code: 0,
			stdout: JSON.stringify({
				host: { phase: "ready", ready: false, error: null },
				models: [{ name: "tela", running: true, health: "down" }],
			}),
			stderr: "",
		});
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(ssh.upCalls).toEqual(["bash '/opt/tela-control/host/up.sh' 'tela'"]);
	});

	test("terminate persists its writes for a provisioner that has never read the row", async () => {
		records.save(seededRecord({ status: "ready" }));
		const provisioner = makeProvisioner();

		await provisioner.terminate("manual");

		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(records.current()?.status).toBe("terminated");
	});

	test("terminate retries after a failure and confirms termination", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.terminateErrors.push(new MassedTransportError("transient terminate failure"));

		await provisioner.terminate("manual");

		expect(massed.terminateCalls).toHaveLength(2);
		expect(records.current()?.status).toBe("terminated");
		expect(provisioner.current()).toBeNull();
	});

	test("terminate tolerates a massed error while confirming termination", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.getInstanceResponses.push(new MassedTransportError("confirm failed"));

		await provisioner.terminate("manual");

		expect(massed.terminateCalls).toHaveLength(2);
		expect(records.current()?.status).toBe("terminated");
	});

	test("terminate surfaces an error and stays tearing-down when the budget is exhausted", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));

		await expect(provisioner.terminate("manual")).rejects.toThrow(/terminate failed/);
		expect(records.current()?.status).toBe("tearing-down");
	});

	test("refresh retries terminate for a record left tearing-down", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));
		await expect(provisioner.terminate("manual")).rejects.toThrow(/terminate failed/);
		expect(records.current()?.status).toBe("tearing-down");
		const callsBeforeRetry = massed.terminateCalls.length;

		await provisioner.refresh();

		expect(massed.terminateCalls).toHaveLength(callsBeforeRetry + 1);
		expect(records.current()?.status).toBe("terminated");
	});

	test("refuses to restart a record whose instance it already terminated", async () => {
		records.save(
			seededRecord({
				status: "error",
				terminatedAt: "2026-01-01T00:06:00.000Z",
				lastError: "instance never registered with Massed",
			}),
		);
		const provisioner = makeProvisioner();

		const failure = refusedProvisionFailure(await provisioner.startRestart());

		expect(failure.kind).toBe("conflict");
		expect(massed.restartCalls).toEqual([]);
	});

	test("restarts while a job is running", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		const job = jobs.enqueue({ ownerUserId: 1, model: "tela", kind: "t2va", params: {} });
		jobs.setStatus(job.id, "running");
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const start = await provisioner.startRestart();

		expect(start.kind).toBe("restarting");
		expect(massed.restartCalls).toEqual([["uuid-1"]]);
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		const ready = await start.settled;
		expect(ready.status).toBe("ready");
	});

	test("restarts an instance that is already booting", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "booting", readyAt: null }));
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const start = await provisioner.startRestart();

		expect(start.kind).toBe("restarting");
		expect(massed.restartCalls).toEqual([["uuid-1"]]);
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		const ready = await start.settled;
		expect(ready.status).toBe("ready");
	});

	test("refuses to restart an instance that is being terminated", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "tearing-down" }));
		const provisioner = makeProvisioner();

		const failure = refusedProvisionFailure(await provisioner.startRestart());

		expect(failure.kind).toBe("conflict");
		expect(massed.restartCalls).toEqual([]);
	});

	test("scrubs a secret-shaped transport failure out of the reason a restart reports", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		const provisioner = makeProvisioner();
		massed.restartErrors.push(
			new MassedTransportError(
				"connect ECONNREFUSED 203.0.113.9:443 for TELA_API_KEY='restart-transport-secret'",
			),
		);

		const failure = refusedProvisionFailure(await provisioner.startRestart());

		expect(failure.kind).toBe("transport");
		expect(failure.message).not.toContain("restart-transport-secret");
	});

	test("classifies a restart of an instance Massed no longer lists as a conflict", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		const provisioner = makeProvisioner();
		massed.restartErrors.push(new MassedNotFoundError(404, "not_found", "instance is gone"));

		const failure = refusedProvisionFailure(await provisioner.startRestart());

		expect(failure.kind).toBe("conflict");
	});

	test("answers a restart with the record booting before the boot poll finishes", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		const provisioner = makeProvisioner();
		let releasePoll: () => void = () => {};
		const pollGate = new Promise<void>((resolve) => {
			releasePoll = resolve;
		});
		let pollEntered: () => void = () => {};
		const pollEnteredPromise = new Promise<void>((resolve) => {
			pollEntered = resolve;
		});
		massed.getInstance = async (uuid) => {
			pollEntered();
			await pollGate;
			return massedInstance({ uuid });
		};

		const start = await provisioner.startRestart();
		await pollEnteredPromise;

		expect(start.kind).toBe("restarting");
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		const booting = provisioner.current();
		expect(booting?.status).toBe("booting");
		expect(booting?.readyAt).toBeNull();

		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		releasePoll();
		const ready = await start.settled;
		expect(ready.status).toBe("ready");
	});

	test("holds the teardown gate across the restart vendor call and refuses an overlapping restart", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		const provisioner = makeProvisioner();
		let releaseRestart: () => void = () => {};
		const restartGate = new Promise<void>((resolve) => {
			releaseRestart = resolve;
		});
		let restartEntered: () => void = () => {};
		const restartEnteredPromise = new Promise<void>((resolve) => {
			restartEntered = resolve;
		});
		massed.restart = async (uuids) => {
			massed.restartCalls.push(uuids);
			restartEntered();
			await restartGate;
		};

		const first = provisioner.startRestart();
		await restartEnteredPromise;

		expect(gate.exclusive()).toBe(true);
		const failure = refusedProvisionFailure(await provisioner.startRestart());
		expect(failure.kind).toBe("conflict");
		expect(massed.restartCalls).toHaveLength(1);

		releaseRestart();
		const start = await first;
		expect(start.kind).toBe("restarting");
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		expect(gate.exclusive()).toBe(false);
		await start.settled;
	});

	test("does not overwrite a teardown that completed while the restart was in flight", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		massed.instance = massedInstance();
		const provisioner = makeProvisioner();
		let releaseRestart: () => void = () => {};
		const restartGate = new Promise<void>((resolve) => {
			releaseRestart = resolve;
		});
		let restartEntered: () => void = () => {};
		const restartEnteredPromise = new Promise<void>((resolve) => {
			restartEntered = resolve;
		});
		massed.restart = async (uuids) => {
			massed.restartCalls.push(uuids);
			restartEntered();
			await restartGate;
		};

		const restarting = provisioner.startRestart();
		await restartEnteredPromise;
		await provisioner.terminate("manual terminate");
		releaseRestart();

		const failure = refusedProvisionFailure(await restarting);
		expect(failure.kind).toBe("conflict");
		const row = records.current();
		expect(row?.status).toBe("terminated");
		expect(row?.terminatedAt).not.toBeNull();
	});

	test("terminate treats MassedNotFoundError as confirmed gone", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.terminateErrors.push(new MassedNotFoundError(404, "not_found", "instance is gone"));

		await provisioner.terminate("manual");

		expect(records.current()?.status).toBe("terminated");
		expect(provisioner.current()).toBeNull();
	});

	test("confirms a not-found instance on the lookup without another terminate round", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.getInstanceResponses.push(null);

		await provisioner.terminate("manual");

		expect(records.current()?.status).toBe("terminated");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("refresh marks a tearing-down record terminated when Massed reports not found", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const first = makeProvisioner();
		const ready = await first.ensureInstance();
		records.save({ ...ready, status: "tearing-down" });
		massed.getInstanceResponses.push(null);

		const restarted = makeProvisioner();
		const record = await restarted.refresh();

		expect(record.status).toBe("terminated");
		expect(records.current()?.status).toBe("terminated");
	});

	test("propagates a non-massed error from launch instead of converting it", async () => {
		massed.launchErrors.push(new TypeError("launch bug"));
		const provisioner = makeProvisioner();

		await expect(provisioner.ensureInstance()).rejects.toThrow("launch bug");
	});

	test("settles the record in error when a boot-chain defect rejects before it escapes", async () => {
		massed.getInstance = async () => {
			throw new TypeError("boot poll bug");
		};
		const provisioner = makeProvisioner();

		await expect(provisioner.ensureInstance()).rejects.toThrow("boot poll bug");

		const stored = records.current();
		expect(stored?.status).toBe("error");
		expect(stored?.lastError).toBe("boot poll bug");
	});

	test("settles the record in error when a launch-chain defect rejects before it escapes", async () => {
		massed.inventory = async () => {
			throw new TypeError("inventory bug");
		};
		const provisioner = makeProvisioner();

		await expect(provisioner.ensureInstance()).rejects.toThrow("inventory bug");

		const record = provisioner.current();
		expect(record?.status).toBe("error");
		expect(record?.lastError).toBe("inventory bug");
	});

	test("propagates a non-massed error from refresh instead of converting it", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.getInstanceResponses.push(new TypeError("refresh bug"));

		await expect(provisioner.refresh()).rejects.toThrow("refresh bug");
	});

	test("stops at the registration grace and logs the wait once for a record Massed never listed", async () => {
		const lines: string[] = [];
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		const provisioner = makeProvisioner({}, undefined, new Logger("debug", (line) => lines.push(line), null));
		constants.provision.bootTimeoutSec = 120;
		const startedAt = clock.now;

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never registered with Massed");
		expect(clock.now - startedAt).toBe(60_000);
		const waiting = lines.filter((line) => line.includes("instance not listed yet; waiting for it to register"));
		expect(waiting).toHaveLength(1);
		expect(waiting[0]).toContain("uuid-1");
	});

	test("fails loudly when a serialized body calls another serialized method", async () => {
		let provisioner: InstanceProvisioner | null = null;
		const outcome: { nested: string | null } = { nested: null };
		massed.inventory = async () => {
			if (provisioner !== null) {
				outcome.nested = await provisioner.refresh().then(
					() => "resolved",
					(error: unknown) => errorMessage(error),
				);
			}
			return [pro6000()];
		};
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(outcome.nested).not.toBe("resolved");
	});

	test("queues a second call that arrives while a serialized body is running", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		const provisioner = makeProvisioner();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: () => void = () => {};
		const enteredPromise = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let calls = 0;
		massed.getInstance = async (uuid) => {
			calls += 1;
			if (calls === 1) {
				entered();
				await gate;
			}
			return massedInstance({ uuid });
		};

		const first = provisioner.refresh();
		await enteredPromise;
		const second = provisioner.refresh();
		release();
		const [firstRecord, secondRecord] = await Promise.all([first, second]);

		expect(firstRecord.ip).toBe("203.0.113.10");
		expect(secondRecord.ip).toBe("203.0.113.10");
		expect(calls).toBe(2);
	});

	test("waits for an in-flight boot recovery before provisioning instead of interleaving over the record", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		const provisioner = makeProvisioner();

		const recovery = provisioner.refresh();
		const submission = provisioner.ensureInstance();
		const [recovered, ensured] = await Promise.all([recovery, submission]);

		expect(recovered.lastError).toContain("instance never registered with Massed");
		expect(ensured.lastError).toContain("instance never registered with Massed");
		expect(massed.terminateCalls).toEqual([["uuid-1"], ["uuid-1"]]);
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("refresh terminates a record Massed never listed and leaves it clearable by a later launch", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		const restarted = makeProvisioner();

		const record = await restarted.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("instance never registered with Massed");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(massed.restartCalls).toEqual([]);
		expect(ssh.connectCalls).toBe(0);
		expect(tunnels.opened).toEqual([]);

		massed.launchResults.push({ uuid: "uuid-2" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const launched = await restarted.ensureInstance();

		expect(launched.status).toBe("ready");
		expect(launched.uuid).toBe("uuid-2");
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("refresh abandons its snapshot when a terminate lands during the registration grace", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		let provisioner: InstanceProvisioner | null = null;
		let terminated = false;
		clock.sleep = async (ms: number) => {
			clock.now += ms;
			if (!terminated && provisioner !== null) {
				terminated = true;
				await provisioner.terminate("manual terminate");
			}
		};
		provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("terminated");
		expect(records.current()?.status).toBe("terminated");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("refresh syncs a booted instance without running the provisioning pipeline", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: null, readyAt: null }),
		);
		massed.instance = massedInstance();
		const restarted = makeProvisioner();

		const record = await restarted.refresh();

		expect(record.status).toBe("booting");
		expect(record.osBooted).toBe(true);
		expect(record.ip).toBe("203.0.113.10");
		expect(massed.terminateCalls).toEqual([]);
		expect(ssh.connectCalls).toBe(0);
		expect(tunnels.opened).toEqual([]);
	});

	test("keeps a listed instance that is still inactive polling through the registration grace", async () => {
		const provisioner = makeProvisioner();
		constants.provision.bootTimeoutSec = 120;
		const startedAt = clock.now;
		massed.getInstance = async (uuid) => {
			if (clock.now - startedAt < 70_000) {
				return massedInstance({ uuid, active: false, osBooted: false, ip: null });
			}
			return massedInstance({ uuid });
		};
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(massed.terminateCalls).toEqual([]);
		expect(massed.restartCalls).toEqual([]);
	});

	test("uses the record's vendor-reported address to classify a vanished instance as gone", async () => {
		records.save(
			seededRecord({ uuid: "uuid-1", status: "booting", osBooted: false, active: false, ip: "203.0.113.10" }),
		);
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(record.lastError).not.toContain("never registered");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([]);
	});

	test("redacts a launch failure message before persisting it as lastError", async () => {
		massed.inventory = async () => {
			throw new MassedTransportError("token=inventory-secret");
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.lastError).toContain("inventory failed");
		expect(record.lastError).not.toContain("inventory-secret");
	});

	test("redacts a terminate failure reason before persisting it", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));

		await expect(provisioner.terminate("manual token=teardown-secret")).rejects.toThrow(/terminate failed/);

		const record = records.current();
		expect(record?.lastError).toContain("terminate failed");
		expect(record?.lastError).not.toContain("teardown-secret");
	});

	test("redacts the launch warning before persisting it", async () => {
		massed.launchResults.push({
			uuid: "uuid-1",
			warning: "quota warning: TELA_API_KEY='launch-secret' bash -lc bootstrap",
		});
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.launchWarning).toContain("quota warning");
		expect(record.launchWarning).not.toContain("launch-secret");
	});

	test("refresh marks an out-of-band termination as error and a termination time the dashboard reads as launchable", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.instance = null;
		const record = await provisioner.refresh();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(record.terminatedAt).not.toBeNull();
		const failure = refusedProvisionFailure(await provisioner.startRestart());
		expect(failure.kind).toBe("conflict");
		expect(massed.restartCalls).toEqual([]);
	});

	test("refresh marks an inactive vendor instance as an out-of-band termination with a termination time", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready" }));
		massed.instance = massedInstance({ active: false });
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(record.terminatedAt).not.toBeNull();
	});
});

describe("InstanceProvisioner supersede guard", () => {
	test("refuses the ready write when another path terminates the record during the health poll", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const readStatus = ssh.exec.bind(ssh);
		ssh.exec = async (command, opts) => {
			const result = await readStatus(command, opts);
			if (command.includes("status")) await provisioner.terminate("manual terminate");
			return result;
		};

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("terminated");
		expect(records.current()?.status).toBe("terminated");
		expect(records.current()?.readyAt).toBeNull();
	});

	test("stops polling for a record a terminate settled during the registration grace", async () => {
		records.save(
			seededRecord({
				uuid: "uuid-1",
				status: "booting",
				osBooted: false,
				active: false,
				ip: null,
				readyAt: null,
			}),
		);
		let reads = 0;
		massed.getInstance = async () => {
			reads += 1;
			return null;
		};
		let provisioner: InstanceProvisioner | null = null;
		let terminated = false;
		clock.sleep = async (ms: number) => {
			clock.now += ms;
			if (terminated || provisioner === null) return;
			terminated = true;
			await provisioner.terminate("manual terminate");
		};
		provisioner = makeProvisioner();
		constants.provision.bootTimeoutSec = 120;

		const record = await provisioner.refresh();

		expect(record.status).toBe("terminated");
		expect(reads).toBeLessThan(5);
	});

	test("restarting a ready record supersedes an in-flight serialized body", async () => {
		records.save(
			seededRecord({
				uuid: "uuid-1",
				status: "ready",
				osBooted: true,
				active: true,
				ip: "203.0.113.10",
				lastError: null,
			}),
		);
		const provisioner = makeProvisioner();
		let releaseRefresh: () => void = () => {};
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		let refreshEntered: () => void = () => {};
		const refreshEnteredPromise = new Promise<void>((resolve) => {
			refreshEntered = resolve;
		});
		let releaseRestartPoll: () => void = () => {};
		const restartPollGate = new Promise<void>((resolve) => {
			releaseRestartPoll = resolve;
		});
		let restartPollEntered: () => void = () => {};
		const restartPollEnteredPromise = new Promise<void>((resolve) => {
			restartPollEntered = resolve;
		});
		let calls = 0;
		massed.getInstance = async (uuid) => {
			calls += 1;
			if (calls === 1) {
				refreshEntered();
				await refreshGate;
				return massedInstance({ uuid, ip: "198.51.100.99", osBooted: false, active: true });
			}
			restartPollEntered();
			await restartPollGate;
			return massedInstance({ uuid });
		};

		const refreshing = provisioner.refresh();
		await refreshEnteredPromise;
		const restarting = provisioner.startRestart();
		await restartPollEnteredPromise;
		releaseRefresh();
		const refreshed = await refreshing;

		expect(refreshed.status).toBe("booting");
		expect(refreshed.ip).toBe("203.0.113.10");
		expect(records.current()?.ip).toBe("203.0.113.10");

		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		releaseRestartPoll();
		const start = await restarting;
		expect(start.kind).toBe("restarting");
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		const restarted = await start.settled;
		expect(restarted.status).toBe("ready");
		expect(restarted.ip).toBe("203.0.113.10");
	});

	test("keeps the vendor state it fetched when the watchdog stamps the idle time mid-poll", async () => {
		records.save(seededRecord({ uuid: "uuid-1", status: "ready", ip: null, idleSince: null }));
		recordHostKeyPin();
		const provisioner = makeProvisioner();
		massed.getInstance = async (uuid) => {
			provisioner.markIdle("2026-01-01T00:10:00.000Z");
			return massedInstance({ uuid });
		};

		const record = await provisioner.refresh();

		expect(record.status).toBe("ready");
		expect(record.idleSince).toBe("2026-01-01T00:10:00.000Z");
		expect(record.ip).toBe("203.0.113.10");
	});

	test("terminates the vendor instance a launch just created when the record was terminated mid-launch", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const vendorLaunch = massed.launch.bind(massed);
		massed.launch = async (spec: LaunchSpec) => {
			const created = await vendorLaunch(spec);
			await provisioner.terminate("manual terminate");
			return created;
		};

		const record = await provisioner.ensureInstance();

		expect(massed.terminateCalls).toContainEqual(["uuid-1"]);
		expect(record.status).toBe("terminated");
		expect(record.terminatedAt).not.toBeNull();
		expect(records.current()?.status).toBe("terminated");
	});

	test("abandons a launch terminated before the vendor instance was created", async () => {
		let inventoryEntered: () => void = () => {};
		const entered = new Promise<void>((resolve) => {
			inventoryEntered = resolve;
		});
		let releaseInventory: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			releaseInventory = resolve;
		});
		const vendorInventory = massed.inventory.bind(massed);
		massed.inventory = async () => {
			inventoryEntered();
			await released;
			return vendorInventory();
		};
		const provisioner = makeProvisioner();

		const launching = provisioner.ensureInstance();
		await entered;
		await provisioner.terminate("manual terminate");
		releaseInventory();
		const record = await launching;

		expect(record.status).toBe("terminated");
		expect(record.terminatedAt).not.toBeNull();
		expect(record.lastError).toBe("manual terminate");
		expect(massed.launchCalls).toEqual([]);
		expect(massed.terminateCalls).toEqual([]);
		expect(provisioner.current()).toBeNull();
		expect(provisioner.settledError()).toBe("manual terminate");
	});
});

describe("InstanceProvisioner boot adoption", () => {
	// The instance record file is how a restarted control plane finds the instance it launched, and the vendor reporting it active is only half the reading: the instance is adopted when its own host confirms it is serving.
	test("adopts the instance a record settled ready names once its host confirms it is serving", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(
			seededRecord({
				status: "ready",
				productName: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
				launchedAt: new Date(clock.now - 3_600_000).toISOString(),
			}),
		);
		// The vendor read and the host probe take time.
		clock.now += 5_000;
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("ready");
		expect(record.uuid).toBe("uuid-1");
		expect(record.ip).toBe("203.0.113.10");
		// The price and the product are the record's own, since the vendor read that establishes the instance answers neither.
		expect(record.priceCentsPerHour).toBe(219);
		expect(record.productName).toBe("gpu_1x_pro_6000_blackwell_low_storage");
		// The idle window starts at the adoption, not at the launch the previous process recorded.
		expect(record.readyAt).toBe(new Date(clock.now).toISOString());
		expect(massed.launchCalls).toHaveLength(0);
		expect(massed.terminateCalls).toEqual([]);
	});

	test("leaves an adopted instance its whole idle window on the first watchdog tick after the restart", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(
			seededRecord({ status: "ready", launchedAt: new Date(clock.now - 3_600_000).toISOString() }),
		);
		const provisioner = makeProvisioner();
		await provisioner.refresh();

		const decision = await watchdogFor(provisioner).runOnce(clock.now);

		expect(decision.action).not.toBe("teardown");
		expect(massed.terminateCalls).toEqual([]);
	});

	// Every other status a record can be left in is another state's to settle, so no host is asked about an instance this boot does not adopt.
	test("does not adopt a record settled in any other status", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "booting", readyAt: null }));
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("booting");
		expect(ssh.stateRecordReads).toBe(0);
		expect(massed.terminateCalls).toEqual([]);
	});

	// A record whose instance the vendor no longer has names an instance the vendor had listed — the boot chain only settled the record ready on an answered instance — so the record is settled gone rather than terminated again at the vendor.
	test("settles a record whose instance Massed no longer has as terminated out of band", async () => {
		massed.instance = null;
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "ready" }));
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe("instance terminated out-of-band");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([]);
		expect(ssh.stateRecordReads).toBe(0);
	});

	test("settles a record whose instance Massed reports inactive as terminated out of band", async () => {
		massed.instance = massedInstance({ active: false });
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "ready" }));
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe("instance terminated out-of-band");
		expect(record.terminatedAt).not.toBeNull();
		expect(ssh.stateRecordReads).toBe(0);
	});

	test("tears the instance down when its host answers a phase other than ready", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "ready" }));
		ssh.stateRecords.push({ code: 0, stdout: stateRecord("bootstrapping", false), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe("the instance's host reported phase bootstrapping");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	test("tears the instance down when its host holds no state record", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "ready" }));
		ssh.stateRecords.push({ code: 0, stdout: "secrets=missing\narchive=missing\nstate=missing\n", stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe("the instance holds no state record");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
	});

	// A missing pin leaves the adoption with no connection to read the host over, and the read verifies the pin rather than recording one, so no connection carrying a credential rests on whatever key answers the instance's address.
	test("refuses an instance with no host-key pin, naming the pin fault", async () => {
		massed.instance = massedInstance();
		rebootWithRecord(seededRecord({ status: "ready" }));
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toBe("no host key pin is recorded for instance uuid-1");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(ssh.stateRecordReads).toBe(0);
	});

	test("refuses an instance whose pinned host key no longer matches, and reads its host over no new key", async () => {
		massed.instance = massedInstance();
		recordHostKeyPin();
		rebootWithRecord(seededRecord({ status: "ready" }));
		ssh.stateRecords.push({ code: 255, stdout: "", stderr: "Host key verification failed." });
		const provisioner = makeProvisioner();

		const record = await provisioner.refresh();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("Host key verification failed.");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(ssh.stateRecordHostKeyPolicies).toEqual([undefined]);
	});
});

describe("InstanceProvisioner lifecycle logs", () => {
	test("logs the launch request and the ready instance with its boot duration", async () => {
		const lines: string[] = [];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 1, stdout: "", stderr: "not ready" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({}, undefined, new Logger("info", (line) => lines.push(line), null));

		await provisioner.ensureInstance();

		const launchLine = lines.find((line) => line.includes("instance launch requested"));
		if (launchLine === undefined) throw new Error("no launch log line");
		expect(launchLine).toContain("\"level\":\"info\"");
		expect(launchLine).toContain("tela-control-test");
		expect(launchLine).toContain("gpu_1x_pro_6000_blackwell");
		const readyLine = lines.find((line) => line.includes("instance ready"));
		if (readyLine === undefined) throw new Error("no ready log line");
		expect(readyLine).toContain("uuid-1");
		expect(readyLine).toContain("203.0.113.10");
		expect(readyLine).toContain("\"bootSeconds\":1");
	});

	test("logs the reason a launch settles a record in error at the default level", async () => {
		const lines: string[] = [];
		massed.sshKeysResult = [];
		const provisioner = makeProvisioner({}, undefined, new Logger("info", (line) => lines.push(line), null));

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		const settledLine = lines.find((line) => line.includes("instance settled in error"));
		if (settledLine === undefined) throw new Error("no settled-in-error log line");
		expect(settledLine).toContain("SSH key");
		expect(settledLine).toContain("tela control");
	});

	test("logs why a running instance is torn down when the deployment holds no engine API key", async () => {
		const lines: string[] = [];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const first = makeProvisioner({}, emptyTelaApiKey(() => FIRST_MINTED_ENGINE_KEY));
		await first.ensureInstance();

		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const restarted = makeProvisioner(
			{},
			emptyTelaApiKey(() => SECOND_MINTED_ENGINE_KEY),
			new Logger("info", (line) => lines.push(line), null),
		);

		const record = await restarted.ensureInstance();

		expect(record.uuid).toBe("uuid-2");
		const teardownLine = lines.find((line) => line.includes("engine API key"));
		if (teardownLine === undefined) throw new Error("no log line naming the engine API key");
		expect(teardownLine).toContain("uuid-1");
	});
});

describe("InstanceProvisioner host delivery", () => {
	test("pushes the payload and the secrets between the SSH probe and the tunnel", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const pushesWhenTheTunnelOpened: number[] = [];
		const openNamed = tunnels.openNamed.bind(tunnels);
		tunnels.openNamed = async (target, name) => {
			pushesWhenTheTunnelOpened.push(ssh.pushes.length);
			return openNamed(target, name);
		};
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(ssh.pushes).toHaveLength(2);
		expect(ssh.pushes[0]?.command).toContain("host-secrets.env");
		expect(ssh.pushes[1]?.command).toContain("host-payload.tar.gz");
		expect(pushesWhenTheTunnelOpened).toEqual([2]);
		// The probe is the one connection allowed to record the instance's host key, and every push only verifies the pin it recorded.
		expect(ssh.probeHostKeyPolicies.length).toBeGreaterThan(0);
		expect(ssh.probeHostKeyPolicies.every((allowed) => allowed === true)).toBe(true);
		expect(ssh.pushes.every((push) => push.acceptNewHostKey === undefined)).toBe(true);
		expect(ssh.targets.every((target) => target.hostKeyAlias === "uuid-1")).toBe(true);
	});

	test("delivers the engine api key the adapters present and the configured Hugging Face token", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({}, storedTelaApiKey(), new Logger("error", () => {}, null), "hf_configured");

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		const document = new TextDecoder().decode(ssh.pushes[0]?.bytes ?? new Uint8Array());
		expect(document).toBe(`HF_TOKEN='hf_configured'\nTELA_API_KEY='${STORED_ENGINE_KEY}'\n`);
	});

	// A deployment that holds no engine key yet mints one at the push and writes it through, so the key the engine is started with and the key every adapter presents afterwards are the same.
	test("mints and stores the engine api key when the deployment holds none", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const files = makeConfigFiles();
		const provisioner = makeProvisioner(
			{},
			createTelaApiKey({ path: ENGINE_KEY_PATH, files, randomKey: () => GENERATED_ENGINE_KEY }),
			new Logger("error", () => {}, null),
			null,
		);

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(files.files.get(ENGINE_KEY_PATH)).toBe(`${GENERATED_ENGINE_KEY}\n`);
		expect(new TextDecoder().decode(ssh.pushes[0]?.bytes ?? new Uint8Array())).toBe(
			`TELA_API_KEY='${GENERATED_ENGINE_KEY}'\n`,
		);
	});

	// An instance that cannot be given its payload can never boot, so the record names the failure and the paid instance is torn down rather than left running.
	test("settles the record in error and terminates the instance when the delivery fails", async () => {
		massed.instance = massedInstance();
		ssh.pushFailures = ["host-secrets.env"];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("host delivery failed");
		expect(record.lastError).toContain("host secrets push exit 255");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(tunnels.opened).toEqual([]);
		expect(ssh.execCalls.some((command) => command.includes("status.sh"))).toBe(false);
	});

	// A launch counts as delivered only when the payload reached the instance, so a payload source that cannot be built fails the launch as a fault of its own: nothing is pushed, the record settles in error, and the instance is torn down.
	// The emptied source is the directory a checkout with an unpopulated host directory leaves, which the fake derives from its members, so its existence is stated here.
	test("settles the record in error and pushes nothing when the payload source cannot be built", async () => {
		massed.instance = massedInstance();
		hostPayloadFiles.files.delete(join(HOST_SOURCE_DIR, "bootstrap.sh"));
		hostPayloadFiles.exists = () => true;
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("host delivery failed");
		expect(record.lastError).toContain(HOST_SOURCE_DIR);
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(ssh.pushes).toEqual([]);
		expect(tunnels.opened).toEqual([]);
	});

	test("delivers again when a restart re-runs the startup command", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		expect(ssh.pushes).toHaveLength(2);

		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const start = await provisioner.startRestart();
		if (start.kind !== "restarting") throw new Error("expected a restarting start");
		const restarted = await start.settled;

		expect(restarted.status).toBe("ready");
		expect(ssh.pushes).toHaveLength(4);
		// A boot that re-runs the startup command keeps the engine key an earlier boot stored, and the fresh document carries that same key.
		expect(new TextDecoder().decode(ssh.pushes[2]?.bytes ?? new Uint8Array())).toContain(
			`TELA_API_KEY='${STORED_ENGINE_KEY}'`,
		);
	});
});

describe("InstanceProvisioner host delivery reconcile", () => {
	function bootedToReady(): InstanceProvisioner {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		return makeProvisioner();
	}

	test("pushes the secrets and the payload again to an instance waiting for them", async () => {
		const provisioner = bootedToReady();
		expect((await provisioner.ensureInstance()).status).toBe("ready");
		expect(ssh.pushes).toHaveLength(2);

		// A Massed restart re-runs the startup command, which waits for what the control plane pushes, so the instance reports awaiting-payload while the record still says ready.
		ssh.stateRecords.push({ code: 0, stdout: stateRecord("awaiting-payload", false), stderr: "" });
		const outcome = await provisioner.reconcileHostDelivery();

		expect(outcome).toEqual({ kind: "delivered" });
		expect(ssh.pushes).toHaveLength(4);
		expect(ssh.pushes[2]?.command).toContain("host-secrets.env");
		expect(ssh.pushes[3]?.command).toContain("host-payload.tar.gz");
		expect(new TextDecoder().decode(ssh.pushes[2]?.bytes ?? new Uint8Array())).toBe(
			`HF_TOKEN='hf-secret'\nTELA_API_KEY='${STORED_ENGINE_KEY}'\n`,
		);
	});

	test("pushes to an instance whose state record is gone", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({ code: 0, stdout: "state=missing\n", stderr: "" });

		expect(await provisioner.reconcileHostDelivery()).toEqual({ kind: "delivered" });
		expect(ssh.pushes).toHaveLength(4);
	});

	test("leaves an instance that holds its payload alone, whether it is ready or still installing", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({ code: 0, stdout: stateRecord("ready", true), stderr: "" });
		ssh.stateRecords.push({ code: 0, stdout: stateRecord("bootstrapping", false), stderr: "" });

		expect((await provisioner.reconcileHostDelivery()).kind).toBe("none");
		expect((await provisioner.reconcileHostDelivery()).kind).toBe("none");
		expect(ssh.pushes).toHaveLength(2);
	});

	test("abandons an instance whose own boot failed, naming the host's reason", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({
			code: 0,
			stdout: stateRecord("failed", false, {
				step: "fetch-models",
				error: "model fetch failed with exit 1",
			}),
			stderr: "",
		});

		const outcome = await provisioner.reconcileHostDelivery();

		expect(outcome).toEqual({
			kind: "abandoned",
			reason: "the instance's boot failed: model fetch failed with exit 1",
		});
		expect(ssh.pushes).toHaveLength(2);
	});

	// The pushes are bounded, so an instance that keeps losing what it was given stops costing money instead of being pushed to forever.
	test("stops pushing after three attempts and reports the instance abandoned", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		for (let push = 0; push < 4; push += 1) {
			ssh.stateRecords.push({ code: 0, stdout: stateRecord("awaiting-payload", false), stderr: "" });
		}

		const outcomes = [
			await provisioner.reconcileHostDelivery(),
			await provisioner.reconcileHostDelivery(),
			await provisioner.reconcileHostDelivery(),
			await provisioner.reconcileHostDelivery(),
		];

		expect(outcomes.map((outcome) => outcome.kind)).toEqual(["delivered", "delivered", "delivered", "abandoned"]);
		const abandoned = outcomes[3];
		if (abandoned === undefined || abandoned.kind !== "abandoned") throw new Error("expected an abandoned outcome");
		expect(abandoned.reason).not.toBe("");
		// Two pushes on the boot and two on each of the three reconciled pushes: the fourth read asks the instance and pushes nothing.
		expect(ssh.pushes).toHaveLength(8);
	});

	test("counts a failed push against the same bound and names ssh's reason", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.pushFailures = ["host-secrets.env"];
		for (let push = 0; push < 3; push += 1) {
			ssh.stateRecords.push({ code: 0, stdout: stateRecord("awaiting-payload", false), stderr: "" });
		}

		const first = await provisioner.reconcileHostDelivery();
		const second = await provisioner.reconcileHostDelivery();
		const third = await provisioner.reconcileHostDelivery();

		expect(first.kind).toBe("none");
		expect(second.kind).toBe("none");
		expect(third.kind).toBe("abandoned");
		if (third.kind !== "abandoned") throw new Error("expected an abandoned outcome");
		expect(third.reason).toContain("host delivery failed");
		expect(third.reason).toContain("255");
	});

	// A Massed restart re-runs the startup command and keeps nothing the control plane pushed, so the instance waits for its payload while the record still says ready: the tick serves it with no operator action.
	test("serves a rebooted instance again from the watchdog tick", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({ code: 0, stdout: stateRecord("awaiting-payload", false), stderr: "" });

		await watchdogFor(provisioner).runOnce(clock.now);

		expect(ssh.pushes).toHaveLength(4);
		expect(new TextDecoder().decode(ssh.pushes[2]?.bytes ?? new Uint8Array())).toContain(
			`TELA_API_KEY='${STORED_ENGINE_KEY}'`,
		);
		// The tick asked the instance what it holds rather than trusting the record.
		expect(ssh.stateRecordReads).toBe(1);
	});

	// An instance that cannot be given its payload back cannot serve, so the tick stops paying for it and the record keeps why.
	test("tears the instance down with the reason when the payload cannot be made to land", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.pushFailures = ["host-secrets.env"];
		for (let push = 0; push < 3; push += 1) {
			ssh.stateRecords.push({ code: 0, stdout: stateRecord("awaiting-payload", false), stderr: "" });
		}

		await watchdogFor(provisioner).runOnce(clock.now);
		await watchdogFor(provisioner).runOnce(clock.now);
		expect(massed.terminateCalls).toEqual([]);
		await watchdogFor(provisioner).runOnce(clock.now);

		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		const record = provisioner.current();
		expect(record?.status).toBe("error");
		expect(record?.lastError).toContain("host delivery failed");
		expect(record?.lastError).toContain("255");
		expect(record?.terminatedAt).not.toBeNull();
	});

	// An instance the control plane never managed to deliver to has no payload to tear down, so the host teardown still finishes and the paid instance is terminated with the delivery failure on the record.
	test("finishes the teardown of an instance whose payload never landed", async () => {
		massed.instance = massedInstance();
		ssh.pushFailures = ["host-secrets.env"];
		const provisioner = makeProvisioner();
		const failed = await provisioner.ensureInstance();
		expect(failed.status).toBe("error");
		expect(failed.lastError).toContain("host delivery failed");

		await watchdogFor(provisioner, ssh).runOnce(clock.now);

		expect(ssh.execCalls.filter((command) => command.includes("host/teardown.sh"))).toEqual([HOST_TEARDOWN_COMMAND]);
		expect(records.current()?.status).toBe("terminated");
		expect(provisioner.current()).toBeNull();
		expect(provisioner.settledError()).toContain("host delivery failed");
	});

	// A control plane that died mid-boot leaves the record booting with nothing driving it, and the instance is paid for while it sits there: the tick tears it down at the vendor and the reason outlives the instance.
	test("tears down a booting record nothing is driving and keeps the failure after the instance is gone", async () => {
		records.save(seededRecord({ status: "booting", readyAt: null }));
		massed.instance = massedInstance();
		const provisioner = makeProvisioner();
		const reason = "the instance was booting with nothing driving it; host teardown could not run: exit 255";

		await watchdogFor(provisioner, unreachableSsh()).runOnce(clock.now);

		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(provisioner.current()?.status).toBe("error");
		expect(provisioner.current()?.lastError).toBe(reason);

		await watchdogFor(provisioner, unreachableSsh()).runOnce(clock.now);

		expect(provisioner.current()).toBeNull();
		expect(provisioner.settledError()).toBe(reason);
		const view = toInstanceView(provisioner.current(), null, provisioner.settledError(), NO_IDLE_WINDOW);
		expect(view.status).toBe("absent");
		expect(view.lastError).toBe(reason);
	});

	// The host's own error text reaches lastError, which every signed-in member reads, so it is redacted like every other record write.
	test("redacts a credential the host's own failure names", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({
			code: 0,
			stdout: stateRecord("failed", false, { error: "engine start failed: TELA_API_KEY='leaked-engine-key'" }),
			stderr: "",
		});

		await watchdogFor(provisioner).runOnce(clock.now);

		const record = provisioner.current();
		expect(record?.lastError).toContain("the instance's boot failed");
		expect(record?.lastError).not.toContain("leaked-engine-key");
	});

	// The payload's own status script does not exist before the payload lands, so a read that fails is no evidence the instance lost anything, and the next tick reads again.
	test("reports nothing to do when the state record cannot be read", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({ code: 255, stdout: "", stderr: 'Load key "/keys/id_ed25519": invalid format.' });

		const outcome = await provisioner.reconcileHostDelivery();

		if (outcome.kind !== "none") throw new Error("expected nothing to do");
		expect(outcome.reason).toContain("host state-record probe exit 255");
		expect(ssh.pushes).toHaveLength(2);
	});

	// A record that is on the instance but cannot be sourced is not an absent record: pushing to it would spend the re-delivery bound and end in the watchdog tearing down an instance that still holds its payload.
	test("reports an unreadable state record and pushes nothing", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({ code: 0, stdout: "state=unreadable\n", stderr: "" });

		const outcome = await provisioner.reconcileHostDelivery();

		if (outcome.kind !== "none") throw new Error("expected nothing to do");
		expect(ssh.pushes).toHaveLength(2);
	});

	// The control plane generates the secrets document and pushes the payload archive, so a ready instance that lost one of the two while its record still reads ready is served again rather than left unable to come back on its own.
	test("pushes the payload again to a ready instance that lost one of the two delivered files", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		ssh.stateRecords.push({
			code: 0,
			stdout: stateRecord("ready", true, { secrets: "missing" }),
			stderr: "",
		});

		const outcome = await provisioner.reconcileHostDelivery();

		expect(outcome).toEqual({ kind: "delivered" });
		expect(ssh.pushes).toHaveLength(4);
		expect(ssh.pushes[2]?.command).toContain("host-secrets.env");
		expect(ssh.pushes[3]?.command).toContain("host-payload.tar.gz");
	});

	// Every instance uuid's pin lives in the known-hosts file, so an instance the control plane holds as ready with no pin for its uuid cannot be reached at all: it is abandoned and the next launch probes it again instead of failing every connection, and the vendor instance is terminated even though nothing could stop its containers.
	test("abandons a ready instance with no pinned host key and tears it down with the reason on the record", async () => {
		const provisioner = bootedToReady();
		await provisioner.ensureInstance();
		removeHostKeyPin();

		await watchdogFor(provisioner, unreachableSsh()).runOnce(clock.now);

		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(ssh.stateRecordReads).toBe(0);
		const record = provisioner.current();
		expect(record?.status).toBe("error");
		expect(record?.lastError).toContain("uuid-1");
		expect(record?.lastError).toContain("255");
		expect(record?.terminatedAt).not.toBeNull();
	});

	// The push path reads the same pin the state-record read does, so a pin that is gone when the push runs is no push a later tick could land: the instance is abandoned for that reason on the first sight of it, instead of spending the re-delivery bound and reporting the instance as the fault.
	test("abandons an instance whose pin the push finds missing without spending the re-delivery bound", async () => {
		records.save(seededRecord({ status: "ready" }));
		hostDeliveryOverride = {
			deliver: async () => {
				throw new SshHostKeyPinError("no host key pin is recorded for instance uuid-1");
			},
			readStateRecord: async () => ({
				phase: "awaiting-payload",
				ready: false,
				step: "awaiting-payload",
				error: null,
				archivePresent: false,
				secretsPresent: false,
			}),
		};
		const provisioner = makeProvisioner();

		const outcome = await provisioner.reconcileHostDelivery();

		expect(outcome).toEqual({
			kind: "abandoned",
			reason: "no host key pin is recorded for instance uuid-1",
		});
	});

	// ssh reports a host key it could not save only as a warning and exits zero, so a push over an instance whose pin was never recorded names the real fault instead of the host-key refusal ssh would answer with.
	test("names the missing pin when the delivery has none to verify", async () => {
		massed.instance = massedInstance();
		ssh.recordPinOnProbe = false;
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("host delivery failed");
		expect(record.lastError).toContain("uuid-1");
		expect(record.terminatedAt).not.toBeNull();
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(ssh.pushes).toHaveLength(0);
	});
});

describe("InstanceProvisioner failure kept after an error-driven teardown", () => {
	function hostFailureStatus(error: string): string {
		return JSON.stringify({
			host: {
				phase: "failed",
				bootstrap_step: "pull-image",
				ready: false,
				error,
				queue: { guard_ok: true, admit: false },
			},
			models: [],
		});
	}

	test("keeps the bootstrap failure on the instance view after the watchdog tears the error record down", async () => {
		massed.instance = massedInstance();
		const bootstrapError = "image pull failed: tela image artifact fetch failed";
		ssh.statusQueue.push({ code: 0, stdout: hostFailureStatus(bootstrapError), stderr: "" });
		const provisioner = makeProvisioner();

		const failed = await provisioner.ensureInstance();
		expect(failed.status).toBe("error");
		expect(failed.lastError).toBe(bootstrapError);

		await watchdogFor(provisioner).runOnce(clock.now);

		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(provisioner.current()).toBeNull();
		const view = toInstanceView(provisioner.current(), null, provisioner.settledError(), NO_IDLE_WINDOW);
		expect(view.status).toBe("absent");
		expect(view.lastError).toBe(bootstrapError);
	});

	test("keeps the failure on the terminated row when a failed teardown is retried", async () => {
		massed.instance = massedInstance();
		const bootstrapError = "image pull failed: tela image artifact fetch failed";
		ssh.statusQueue.push({ code: 0, stdout: hostFailureStatus(bootstrapError), stderr: "" });
		const provisioner = makeProvisioner();
		const watchdog = watchdogFor(provisioner);
		expect((await provisioner.ensureInstance()).status).toBe("error");
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));

		await expect(watchdog.runOnce(clock.now)).rejects.toThrow(/terminate failed/);
		const tearingDown = records.current();
		expect(tearingDown?.status).toBe("tearing-down");
		const failure = tearingDown?.lastError ?? "";
		expect(failure).toContain("terminate failed");

		await watchdog.runOnce(clock.now);

		const terminated = records.current();
		expect(terminated?.status).toBe("terminated");
		expect(terminated?.lastError).toBe(failure);
		expect(provisioner.current()).toBeNull();
		const view = toInstanceView(provisioner.current(), null, provisioner.settledError(), NO_IDLE_WINDOW);
		expect(view.status).toBe("absent");
		expect(view.lastError).toBe(failure);
	});

	test("reports no error on the view after a deliberate teardown of a ready instance", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		expect((await provisioner.ensureInstance()).status).toBe("ready");

		await provisioner.terminate("manual terminate");

		expect(provisioner.current()).toBeNull();
		expect(provisioner.settledError()).toBeNull();
		const view = toInstanceView(provisioner.current(), null, provisioner.settledError(), NO_IDLE_WINDOW);
		expect(view.status).toBe("absent");
		expect(view.lastError).toBeNull();
	});

	test("keeps the reason a termination settled with when it lands during the vendor create", async () => {
		let reachedVendorCreate: () => void = () => {};
		const vendorCreate = new Promise<void>((resolve) => {
			reachedVendorCreate = resolve;
		});
		let releaseVendorCreate: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			releaseVendorCreate = resolve;
		});
		massed.launch = async () => {
			reachedVendorCreate();
			await released;
			return { uuid: "uuid-1" };
		};
		const provisioner = makeProvisioner();

		const launching = provisioner.ensureInstance();
		await vendorCreate;
		await provisioner.terminate("manual terminate");
		releaseVendorCreate();

		const record = await launching;

		expect(record.status).toBe("terminated");
		expect(record.terminatedAt).not.toBeNull();
		expect(record.lastError).toBe("manual terminate");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(records.current()?.status).toBe("terminated");
		expect(records.current()?.lastError).toBe("manual terminate");
		expect(provisioner.settledError()).toBe("manual terminate");
	});
});
