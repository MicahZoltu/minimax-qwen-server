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
	type HostState,
	type InstanceEventSink,
	parseHostState,
	buildLaunchCommand,
} from "../src/provisioner/instance.ts";
import { SshError } from "../src/remote/ssh.ts";
import type {
	ArtifactsSettings,
	ExecOptions,
	ExecResult,
	GpuSku,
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
	Volume,
	VolumeStore,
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

class FakeVolumes implements VolumeStore {
	nextId: string | null = "vol-1";
	error: Error | null = null;
	attachCalls = 0;
	allowInstanceArgs: Array<string | undefined> = [];
	async list(): Promise<Volume[]> {
		return [];
	}
	async create(name: string): Promise<Volume> {
		return volume(name);
	}
	async delete(): Promise<void> {}
	async resolveByName(name: string): Promise<Volume | undefined> {
		return volume(name);
	}
	async ensureActive(name: string): Promise<Volume> {
		return volume(name);
	}
	async attachForLaunch(_name: string, allowInstance?: string): Promise<string> {
		this.attachCalls += 1;
		this.allowInstanceArgs.push(allowInstance);
		if (this.error !== null) throw this.error;
		if (this.nextId === null) throw new Error("no volume id");
		return this.nextId;
	}
}

class FakeSsh implements SshTransport {
	connectCalls = 0;
	execCalls: string[] = [];
	upCalls: string[] = [];
	trueThrows = false;
	statusQueue: ExecResult[] = [];
	lastStatus: ExecResult = { code: 1, stdout: "", stderr: "no status" };

	async connect(_target: SshTarget): Promise<void> {
		this.connectCalls += 1;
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

	async push(): Promise<void> {}
	async copyFrom(): Promise<void> {}
	async close(): Promise<void> {}
	on(): void {}
}

class FakeTunnel implements Tunnel {
	opened: TunnelName[] = [];
	failures: TunnelName[] = [];
	async open(): Promise<TunnelHandle> {
		return { localPort: 0, close: async () => {} };
	}
	async openNamed(_target: SshTarget, name: TunnelName): Promise<TunnelHandle> {
		if (this.failures.includes(name)) throw new SshError(`tunnel ${name} refused`);
		this.opened.push(name);
		return { localPort: 0, close: async () => {} };
	}
	async closeAll(): Promise<void> {}
}

class FakeMassed implements MassedClient {
	inventoryResult: GpuSku[] = [h200()];
	imagesResult: VmImage[] = [{ id: 7, name: "sglang-diffusion" }];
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

function h200(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_h200_nvl",
		priceCentsPerHour: 362,
		specs: { gpu: "H200 NVL", vramGb: 141, vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

function massedInstance(overrides: Partial<MassedInstance> = {}): MassedInstance {
	return {
		uuid: "uuid-1",
		name: "h3-control-test",
		ip: "203.0.113.10",
		username: "root",
		status: "running",
		osBooted: true,
		active: true,
		commandStartup: "",
		image: "sglang-diffusion",
		product: { name: "gpu_1x_h200_nvl", priceHr: 3.62, finalPriceHr: 3.62 },
		...overrides,
	};
}

function volume(name: string): Volume {
	return {
		id: "vol-1",
		name,
		status: "active",
		createdAt: "2026-01-01T00:00:00.000Z",
		mountPath: `/persistent/${name}`,
		canManage: true,
		attachedTo: [],
		hiddenAttachedCount: 0,
	};
}

function readyStatus(): string {
	const state: HostState = {
		phase: "ready",
		ready: true,
		error: null,
		models: [
			{ name: "h3", running: true, health: "ok" },
			{ name: "qwen-image", running: true, health: "ok" },
			{ name: "comfy", running: true, health: "ok" },
		],
	};
	return JSON.stringify({ host: { phase: state.phase, ready: state.ready, error: state.error }, models: state.models });
}

function artifacts(
	modelsSource: ArtifactsSettings["models"]["source"],
	imageSource: ArtifactsSettings["image"]["source"] = modelsSource,
): ArtifactsSettings {
	return {
		models: { source: modelsSource },
		image: { source: imageSource },
	};
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
	const base: Settings = {
		web: {
			host: "0.0.0.0",
			port: 8443,
			sessionHours: 168,
			publicOrigin: "https://control.example:8443",
			trustProxy: false,
		},
		massed: {
			baseUrl: "https://vm.example/api/v1",
			token: null,
			regionName: "any",
			productName: "gpu_1x_h200_nvl",
			imageId: null,
			imageName: "sglang-diffusion",
			volumeName: "h3-artifacts",
			instanceNamePrefix: "h3-control",
			sshKeyName: "control",
			inventoryPollSec: 60,
			launchTimeoutSec: 300,
		},
		provision: { bootTimeoutSec: 2, sshTimeoutSec: 2, teardownTimeoutSec: 5 },
		watchdog: {
			idleMinutes: 20,
			reminderMinutes: [15, 10, 5],
			pollIntervalSec: 30,
			activityDebounceSec: 30,
		},
		storage: {
			localRoot: "/scratch",
			persistentMount: "/persistent",
			artifactsDir: "/tmp/control-test/artifacts",
		},
		artifacts: artifacts("massed-persistent"),
		queue: { concurrency: 1, maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
		security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
		ssh: {
			user: "root",
			port: 22,
			privateKeyPath: "/keys/id_ed25519",
			knownHostsPath: null,
			connectTimeoutSec: 20,
			keepaliveSec: 15,
			tunnels: { comfyui: 8188, h3: 30010, qwen: 30011 },
		},
		host: {
			payloadDir: "/opt/massed",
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
let volumes: FakeVolumes;
let ssh: FakeSsh;
let tunnels: FakeTunnel;
let hub: FakeHub;
let settings: Settings;

function makeProvisioner(overrides: Partial<Settings> = {}): InstanceProvisioner {
	settings = makeSettings(overrides);
	return new InstanceProvisioner({
		store: db,
		massed,
		volumes,
		ssh,
		tunnels,
		settings,
		settingsProvider: null,
		hub,
		logger: new Logger("error", () => {}),
		clock: clock.clock,
		sleep: clock.sleep,
		random: () => 1,
		sessionId: "session-1",
		instanceName: "h3-control-test",
	});
}

beforeEach(() => {
	db = Store.open(":memory:");
	clock = new FakeClock();
	massed = new FakeMassed();
	volumes = new FakeVolumes();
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
			payloadDir: "/opt/massed",
			bootstrapScript: "host/bootstrap.sh",
			env: {
				VOLUME_NAME: "h3-artifacts",
				WORK_DIR: "/scratch",
				MODELS_SOURCE: "massed-persistent",
				IMAGE_SOURCE: "control-server",
				ARTIFACT_BASE_URL: "https://control.example:8443/artifacts",
			},
			launchToken: "launch-token",
		});
		expect(command).toContain("MASSED_CP_URL='https://control.example:8443'");
		expect(command).toContain("HOST_SESSION_ID='session-1'");
		expect(command).toContain("VOLUME_NAME='h3-artifacts'");
		expect(command).toContain("WORK_DIR='/scratch'");
		expect(command).toContain("IMAGE_SOURCE='control-server'");
		expect(command).toContain("ARTIFACT_BASE_URL='https://control.example:8443/artifacts'");
		expect(command).not.toContain("CASES_SOURCE");
		expect(command).toContain("HOST_LAUNCH_TOKEN='launch-token'");
		expect(command).toContain("curl -fsSL");
		expect(command).toContain("Authorization: Bearer $HOST_LAUNCH_TOKEN");
		expect(command).toContain("/host/payload.tar.gz");
		expect(command).toContain("exec bash");
		expect(command).toContain("/opt/massed/host/bootstrap.sh");
		expect(command.includes("\n")).toBe(false);
	});

	test("never requests TLS bypass flags", () => {
		const command = buildLaunchCommand("https://control.example:8443", "session-1", {
			payloadDir: "/opt/massed",
		});
		expect(command).not.toContain("curl -fsSLk");
		expect(command).not.toContain("HOST_INSECURE_TLS");
	});

	test("never embeds an HF token", () => {
		const command = buildLaunchCommand("https://control.example:8443", "session-1", {
			payloadDir: "/opt/massed",
			launchToken: "launch-token",
		});
		expect(command).not.toContain("HF_TOKEN");
	});
});

describe("parseHostState", () => {
	test("reads phase, ready, error, and models", () => {
		const state = parseHostState(
			JSON.stringify({
				host: { phase: "ready", ready: true, error: null },
				models: [{ name: "h3", running: true, health: "ok" }],
			}),
		);
		expect(state.ready).toBe(true);
		expect(state.phase).toBe("ready");
		expect(state.models[0]?.health).toBe("ok");
	});

	test("reads the volume state, populated_at, and progress", () => {
		const state = parseHostState(
			JSON.stringify({
				host: {
					phase: "bootstrapping",
					ready: false,
					error: null,
					volume: {
						name: "h3-artifacts",
						mounted: true,
						populated: false,
						state: "populating",
						populated_at: null,
						synced_at: null,
						progress: { step: "models", index: 1, total: 4 },
					},
				},
				models: [],
			}),
		);
		expect(state.volume?.state).toBe("populating");
		expect(state.volume?.populated).toBe(false);
		expect(state.volume?.populatedAt).toBeNull();
		expect(state.volume?.progress).toEqual({ step: "models", index: 1, total: 4 });
	});

	test("reads a populated volume with populated_at", () => {
		const state = parseHostState(
			JSON.stringify({
				host: {
					phase: "ready",
					ready: true,
					error: null,
					volume: {
						name: "h3-artifacts",
						mounted: true,
						populated: true,
						state: "populated",
						populated_at: "2026-01-01T00:01:00Z",
						synced_at: null,
						progress: null,
					},
				},
				models: [],
			}),
		);
		expect(state.volume?.state).toBe("populated");
		expect(state.volume?.populatedAt).toBe("2026-01-01T00:01:00Z");
		expect(state.volume?.progress).toBeNull();
	});

	test("derives state from populated when state is absent", () => {
		const state = parseHostState(
			JSON.stringify({
				host: {
					phase: "ready",
					ready: true,
					error: null,
					volume: { name: "h3-artifacts", mounted: true, populated: true, synced_at: null },
				},
				models: [],
			}),
		);
		expect(state.volume?.state).toBe("populated");
	});

	test("throws on malformed JSON instead of silently reading an empty state", () => {
		expect(() => parseHostState("<not json>")).toThrow(/not valid JSON/);
	});

	test("ignores wrongly typed host and model fields", () => {
		const state = parseHostState(
			JSON.stringify({ host: { phase: 7, ready: "yes" }, models: [null, { name: 5 }, "x"] }),
		);
		expect(state.phase).toBe("unknown");
		expect(state.ready).toBe(false);
		expect(state.models).toEqual([]);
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

		const spec = massed.launchCalls[0];
		if (spec === undefined) throw new Error("no launch was recorded");
		expect(spec.imageId).toBe(7);
		expect(spec.productName).toBe("gpu_1x_h200_nvl");
		expect(spec.regionName).toBe("any");
		expect(spec.sshKeys).toEqual(["control"]);
		expect(spec.volumeIds).toEqual(["vol-1"]);
		expect(spec.command).toContain("curl -fsSL");
		expect(spec.command).toContain("VOLUME_NAME='h3-artifacts'");
		expect(spec.command).toContain("WORK_DIR='/scratch'");
		expect(spec.command).toContain("MODELS_SOURCE='massed-persistent'");
		expect(spec.command).toContain("ARTIFACT_BASE_URL='https://control.example:8443/artifacts'");
		expect(spec.command).not.toContain("HF_TOKEN");
		expect(spec.instanceName).toBe("h3-control-test");

		const stored = db.getInstance("uuid-1");
		expect(stored?.status).toBe("ready");
		expect(stored?.volumeIds).toEqual(["vol-1"]);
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
		massed.inventoryResult = [h200({ name: "other" })];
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
		massed.inventoryResult = [h200({ capacityAvailable: false })];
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

	test("passes the just-terminated instance to attachForLaunch on relaunch", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		await provisioner.terminate("done");

		massed.instance = massedInstance({ uuid: "uuid-2" });
		massed.launchResults.push({ uuid: "uuid-2" });
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		await provisioner.ensureInstance();

		expect(volumes.allowInstanceArgs).toEqual([undefined, "uuid-1"]);
	});

	test("is idempotent while an instance is ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		await provisioner.ensureInstance();
		await provisioner.ensureInstance();
		expect(massed.launchCalls).toHaveLength(1);
	});

	test("opens the named tunnels before reaching ready", async () => {
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("ready");
		expect(tunnels.opened).toEqual(["h3", "qwen", "comfyui"]);
	});

	test("fails to error when a tunnel cannot be established", async () => {
		massed.instance = massedInstance();
		tunnels.failures = ["qwen"];
		const provisioner = makeProvisioner();

		const record = await provisioner.ensureInstance();

		expect(record.status).toBe("error");
		expect(record.lastError).toContain("tunnel");
		expect(tunnels.opened).toEqual(["h3"]);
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

describe("InstanceProvisioner volume warning policy", () => {
	test("errors when a persistent source is configured and the volume fails to attach", async () => {
		massed.launchResults.push({ uuid: "uuid-1", warning: "volume failed to attach" });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.launchWarning).toBe("volume failed to attach");
		expect(record.lastError).toContain("volume failed to attach");
		expect(ssh.connectCalls).toBe(0);
	});

	test("continues degraded when all sources are non-persistent", async () => {
		massed.launchResults.push({ uuid: "uuid-1", warning: "volume failed to attach" });
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({ artifacts: artifacts("hf-download", "control-server") });
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(record.degraded).toBe(true);
		expect(record.launchWarning).toBe("volume failed to attach");
	});

	test("continues degraded when the volume cannot be resolved for non-persistent sources", async () => {
		volumes.error = new MassedTransportError("403 forbidden");
		massed.instance = massedInstance();
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner({ artifacts: artifacts("hf-download", "control-server") });
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(record.volumeIds).toEqual([]);
	});

	test("errors when a persistent source is configured and the volume cannot be resolved", async () => {
		volumes.error = new MassedTransportError("403 forbidden");
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("error");
		expect(record.lastError).toContain("volume unavailable");
		expect(massed.launchCalls).toHaveLength(0);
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
				models: [{ name: "h3", running: true, health: "down" }],
			}),
			stderr: "",
		});
		ssh.statusQueue.push({ code: 0, stdout: readyStatus(), stderr: "" });
		const provisioner = makeProvisioner();
		const record = await provisioner.ensureInstance();
		expect(record.status).toBe("ready");
		expect(ssh.upCalls).toEqual(["'/opt/massed/host/up.sh' 'h3'"]);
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
