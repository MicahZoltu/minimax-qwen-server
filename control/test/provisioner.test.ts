import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { Logger } from "../src/logger.ts";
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
} from "../src/provisioner/instance.ts";
import { createLaunchSecrets, type LaunchSecrets } from "../src/launch-secrets.ts";
import { SshError } from "../src/remote/ssh.ts";
import type { ControlConstants } from "../src/constants.ts";
import type {
	ExecOptions,
	ExecResult,
	GpuSku,
	HostState,
	LaunchSpec,
	MassedClient,
	MassedInstance,
	Settings,
	SseEvent,
	SshKey,
	SshTarget,
	SshTransport,
	Tunnel,
	TunnelHandle,
	TunnelName,
	VmImage,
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
	trueThrows = false;
	statusQueue: ExecResult[] = [];
	lastStatus: ExecResult = { code: 1, stdout: "", stderr: "no status" };

	async connect(target: SshTarget): Promise<void> {
		this.connectCalls += 1;
		this.targets.push(target);
	}

	async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
		this.execCalls.push(command);
		if (command === "true") {
			if (this.trueThrows) throw new SshError("ssh connection refused");
			return { code: 0, stdout: "", stderr: "" };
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
		return { code: 0, stdout: "", stderr: "" };
	}

	async close(): Promise<void> {}
	on(): void {}
}

class FakeTunnel implements Tunnel {
	opened: TunnelName[] = [];
	failures: TunnelName[] = [];
	async openNamed(_target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		if (this.failures.includes(name)) throw new SshError(`tunnel ${name} refused`);
		this.opened.push(name);
		return { localPort: 0, close: async () => {} };
	}
	async closeAll(): Promise<void> {}
}

class FakeMassed implements MassedClient {
	inventoryResult: GpuSku[] = [pro6000()];
	imagesResult: VmImage[] = [{ id: 7, name: "tela-runtime" }];
	sshKeysResult: SshKey[] = [{ id: "key-1", name: "control", publicKey: "ssh-ed25519 AAAA" }];
	instance: MassedInstance | null = null;
	listInstancesError: Error | null = null;
	launchResults: Array<{ uuid: string; warning?: string }> = [];
	launchErrors: Error[] = [];
	terminateErrors: Error[] = [];
	launchCalls: LaunchSpec[] = [];
	restartCalls: string[][] = [];
	terminateCalls: string[][] = [];
	getInstanceResponses: Array<MassedInstance | null | Error> = [];
	private readonly terminated = new Set<string>();

	async inventory(): Promise<GpuSku[]> {
		return this.inventoryResult;
	}
	async images(): Promise<VmImage[]> {
		return this.imagesResult;
	}
	async listInstances(): Promise<MassedInstance[]> {
		if (this.listInstancesError !== null) throw this.listInstancesError;
		return this.instance === null ? [] : [this.instance];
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
	}
	async terminate(uuids: string[]): Promise<void> {
		this.terminateCalls.push(uuids);
		const error = this.terminateErrors.shift();
		if (error !== undefined) throw error;
		for (const uuid of uuids) this.terminated.add(uuid);
	}
	async listSshKeys(): Promise<SshKey[]> {
		return this.sshKeysResult;
	}
	async addSshKey(name: string, publicKey: string): Promise<SshKey> {
		return { id: "new", name, publicKey };
	}
	async deleteSshKey(): Promise<void> {}
	async validateToken(): Promise<{ valid: boolean; scope: "full-access" | "read-only" | "unknown" }> {
		return { valid: true, scope: "full-access" };
	}
}

function pro6000(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { gpu: "RTX PRO 6000 Blackwell", vramGb: 96, vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

function pro6000LowStorage(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell_low_storage",
		priceCentsPerHour: 219,
		specs: { gpu: "RTX PRO 6000 Blackwell", vramGb: 96, vcpu: 16, ramGb: 180, localDiskGb: 350 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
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
		commandStartup: "",
		image: "tela-runtime",
		product: { name: "gpu_1x_pro_6000_blackwell", priceHr: 3.62, finalPriceHr: 3.62 },
		...overrides,
	};
}

function readyStatus(): string {
	const state: HostState = {
		phase: "ready",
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
			imageId: null,
			imageName: "tela-runtime",
			sshKeyName: "control",
		},
		ssh: { privateKeyPath: "/keys/id_ed25519" },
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
			instanceNamePrefix: "tela-control",
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 2, sshTimeoutSec: 2, teardownTimeoutSec: 5 },
		watchdog: { idleMinutes: 20, reminderMinutes: [15, 10, 5], pollIntervalSec: 30 },
		queue: { maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
		ssh: {
			user: "root",
			port: 22,
			knownHostsPath: null,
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
		},
	};
	return { ...base, ...overrides };
}

let db: Store;
let clock: FakeClock;
let massed: FakeMassed;
let ssh: FakeSsh;
let tunnels: FakeTunnel;
let hub: FakeHub;
let settings: Settings;
let constants: ControlConstants;

function makeProvisioner(
	overrides: Partial<Settings> = {},
	launchSecrets?: LaunchSecrets,
	logger: Logger = new Logger("error", () => {}),
): InstanceProvisioner {
	settings = makeSettings(overrides);
	constants = makeConstants();
	return new InstanceProvisioner({
		store: db,
		massed,
		ssh,
		tunnels,
		settings,
		constants,
		settingsProvider: null,
		hub,
		logger,
		clock: clock.clock,
		sleep: clock.sleep,
		random: () => 1,
		sessionId: "session-1",
		instanceName: "tela-control-test",
		launchSecrets,
	});
}

beforeEach(() => {
	db = Store.open(":memory:");
	clock = new FakeClock();
	massed = new FakeMassed();
	ssh = new FakeSsh();
	tunnels = new FakeTunnel();
	hub = new FakeHub();
});

afterEach(() => {
	db.close();
});

describe("buildLaunchCommand", () => {
	test("produces the single-line curl|bash bootstrap command", () => {
		const command = buildLaunchCommand("https://control.example:8443/", "session-1", {
			payloadDir: "/opt/tela-control",
			bootstrapScript: "host/bootstrap.sh",
			env: {
				ARTIFACT_BASE_URL: "https://control.example:8443/artifacts",
				HOST_LOGIN_USER: "Ubuntu",
			},
			launchToken: "launch-token",
		});
		expect(command).toContain("CONTROL_URL='https://control.example:8443'");
		expect(command).toContain("HOST_SESSION_ID='session-1'");
		expect(command).not.toContain("WORK_DIR");
		expect(command).not.toContain("MODELS_SOURCE");
		expect(command).not.toContain("IMAGE_SOURCE");
		expect(command).toContain("ARTIFACT_BASE_URL='https://control.example:8443/artifacts'");
		expect(command).not.toContain("CASES_SOURCE");
		expect(command).toContain("HOST_LAUNCH_TOKEN='launch-token'");
		expect(command).toContain("HOST_LOGIN_USER='Ubuntu'");
		expect(command).toContain("curl -fsSL");
		expect(command).toContain("Authorization: Bearer $HOST_LAUNCH_TOKEN");
		expect(command).toContain("/host/payload.tar.gz");
		expect(command).toContain("exec bash");
		expect(command).toContain("/opt/tela-control/host/bootstrap.sh");
		expect(command.includes("\n")).toBe(false);
	});

	test("never requests TLS bypass flags", () => {
		const command = buildLaunchCommand("https://control.example:8443", "session-1", {
			payloadDir: "/opt/tela-control",
			bootstrapScript: "host/bootstrap.sh",
		});
		expect(command).not.toContain("curl -fsSLk");
		expect(command).not.toContain("HOST_INSECURE_TLS");
	});

	test("never embeds an HF token", () => {
		const command = buildLaunchCommand("https://control.example:8443", "session-1", {
			payloadDir: "/opt/tela-control",
			bootstrapScript: "host/bootstrap.sh",
			launchToken: "launch-token",
		});
		expect(command).not.toContain("HF_TOKEN");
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
		expect(spec.imageId).toBe(7);
		expect(spec.productName).toBe("gpu_1x_pro_6000_blackwell");
		expect(spec.regionName).toBe("any");
		expect(spec.sshKeys).toEqual(["control"]);
		expect(spec.command).toContain("curl -fsSL");
		expect(spec.command).not.toContain("WORK_DIR");
		expect(spec.command).not.toContain("MODELS_SOURCE");
		expect(spec.command).toContain("ARTIFACT_BASE_URL='https://control.example:8443/artifacts'");
		expect(spec.command).not.toContain("HF_TOKEN");
		expect(spec.instanceName).toBe("tela-control-test");

		const stored = db.getInstance("uuid-1");
		expect(stored?.status).toBe("ready");
	});

	test("resolves the image by id without listing images", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, imageId: 9, imageName: null },
		});
		await provisioner.ensureInstance();
		expect(massed.launchCalls[0]?.imageId).toBe(9);
	});

	test("fails when the product is not offered", async () => {
		massed.inventoryResult = [pro6000({ name: "other" })];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("product not offered");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails when the image name does not resolve", async () => {
		massed.imagesResult = [{ id: 1, name: "other" }];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("image not found");
	});

	test("stays launching when capacity is unavailable", async () => {
		massed.inventoryResult = [pro6000({ capacityAvailable: false })];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("launching");
		expect(record.lastError).toContain("no capacity");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails when no SSH key is registered", async () => {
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

	test("is idempotent while an instance is ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		await provisioner.ensureInstance();
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("replaces an active instance when the tela api key is not in memory", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const first = makeProvisioner(
			{},
			createLaunchSecrets({ clock: clock.clock, randomToken: () => "first-secret" }),
		);
		await first.ensureInstance();

		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const restarted = makeProvisioner(
			{},
			createLaunchSecrets({ clock: clock.clock, randomToken: () => "second-secret" }),
		);
		const record = await restarted.ensureInstance();

		expect(record.uuid).toBe("uuid-2");
		expect(record.status).toBe("ready");
		expect(massed.terminateCalls).toEqual([["uuid-1"]]);
		expect(massed.launchCalls).toHaveLength(2);
		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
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

	test("marks an instance that is never listed as gone once the registration grace expires", async () => {
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
		expect(massed.terminateCalls).toHaveLength(0);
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
	});

	test("treats a not-found instance during boot as gone", async () => {
		massed.getInstanceResponses.push(
			new MassedNotFoundError(404, "not_found", "gone"),
		);
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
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

	test("stays launching with every product named when none has capacity", async () => {
		massed.inventoryResult = [
			pro6000LowStorage({ capacityAvailable: false }),
			pro6000({ capacityAvailable: false }),
		];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("launching");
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
			new Logger("info", (line) => lines.push(line)),
		);

		await provisioner.ensureInstance();

		const refusal = lines.find((line) => line.includes("instance launch refused"));
		if (refusal === undefined) throw new Error("no refusal log line");
		expect(refusal).toContain("\"level\":\"warn\"");
		expect(refusal).toContain(
			"{\"productName\":\"gpu_1x_pro_6000_blackwell_low_storage\",\"offered\":true,\"capacityAvailable\":false}",
		);
		expect(refusal).toContain(
			"{\"productName\":\"gpu_1x_pro_6000_blackwell\",\"offered\":false,\"capacityAvailable\":false}",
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
	test("fails with a prerequisite error when no key name is configured", async () => {
		const provisioner = makeProvisioner({
			massed: { ...makeSettings().massed, sshKeyName: null },
		});
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("no SSH key name configured");
		expect(massed.launchCalls).toHaveLength(0);
	});

	test("fails when the configured key name is not registered", async () => {
		massed.sshKeysResult = [{ id: "key-1", name: "other", publicKey: "ssh-ed25519 AAAA" }];
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("not registered");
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

	test("returns null from adoption when the listing fails with a massed error", async () => {
		massed.launchErrors.push(new MassedTimeoutError("launch timed out"));
		massed.listInstancesError = new MassedTransportError("list failed");
		massed.launchResults.push({ uuid: "uuid-1" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(massed.launchCalls).toHaveLength(2);
	});

	test("propagates a non-massed adoption listing error instead of masking it", async () => {
		massed.launchErrors.push(new MassedTimeoutError("launch timed out"));
		massed.listInstancesError = new TypeError("adoption bug");
		const provisioner = makeProvisioner();

		await expect(provisioner.ensureInstance()).rejects.toThrow("adoption bug");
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

	test("terminate retries after a failure and confirms termination", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.terminateErrors.push(new MassedTransportError("transient terminate failure"));

		await provisioner.terminate("manual");

		expect(massed.terminateCalls).toHaveLength(2);
		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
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
		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
	});

	test("terminate surfaces an error and stays tearing-down when the budget is exhausted", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));

		await expect(provisioner.terminate("manual")).rejects.toThrow(/terminate failed/);
		expect(db.getInstance("uuid-1")?.status).toBe("tearing-down");
	});

	test("refresh retries terminate for a record left tearing-down", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		for (let i = 0; i < 5; i += 1) massed.terminateErrors.push(new MassedTransportError("still failing"));
		await expect(provisioner.terminate("manual")).rejects.toThrow(/terminate failed/);
		expect(db.getInstance("uuid-1")?.status).toBe("tearing-down");
		const callsBeforeRetry = massed.terminateCalls.length;

		await provisioner.refresh();

		expect(massed.terminateCalls).toHaveLength(callsBeforeRetry + 1);
		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
	});

	test("terminate treats MassedNotFoundError as confirmed gone", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.terminateErrors.push(new MassedNotFoundError(404, "not_found", "instance is gone"));

		await provisioner.terminate("manual");

		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
		expect(provisioner.current()).toBeNull();
	});

	test("refresh marks a tearing-down record terminated when Massed reports not found", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const first = makeProvisioner();
		const ready = await first.ensureInstance();
		db.upsertInstance({ ...ready, status: "tearing-down" });
		massed.getInstanceResponses.push(new MassedNotFoundError(404, "not_found", "instance is gone"));

		const restarted = makeProvisioner();
		const record = await restarted.refresh();

		expect(record.status).toBe("terminated");
		expect(db.getInstance("uuid-1")?.status).toBe("terminated");
	});

	test("propagates a non-massed error from launch instead of converting it", async () => {
		massed.launchErrors.push(new TypeError("launch bug"));
		const provisioner = makeProvisioner();

		await expect(provisioner.ensureInstance()).rejects.toThrow("launch bug");
	});

	test("propagates a non-massed error from refresh instead of converting it", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.getInstanceResponses.push(new TypeError("refresh bug"));

		await expect(provisioner.refresh()).rejects.toThrow("refresh bug");
	});

	test("refresh marks an out-of-band termination as error", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		massed.instance = null;
		const record = await provisioner.refresh();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("out-of-band");
	});
});

describe("InstanceProvisioner lifecycle logs", () => {
	test("logs the launch request and the ready instance with its boot duration", async () => {
		const lines: string[] = [];
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 1, stdout: "", stderr: "not ready" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({}, undefined, new Logger("info", (line) => lines.push(line)));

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
});
