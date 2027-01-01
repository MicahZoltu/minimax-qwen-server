import { describe, expect, test } from "bun:test";
import { MassedPermissionError, MassedTransportError } from "../src/massed/types.ts";
import { MutableControlKeyRegistrationState } from "../src/provisioner/control-key.ts";
import { launchRefusal } from "../src/provisioner/launch-preconditions.ts";
import { runPrerequisiteProbe } from "../src/provisioner/prerequisites.ts";
import type { GpuSku, MassedClient, MassedInstance, SshKey } from "../src/types.ts";
import { CONTROL_KEY_LINE, OPERATOR_KEY_LINE, makeConstants, makeSettings } from "./fakes.ts";

function sku(overrides: Partial<GpuSku> = {}): GpuSku {
	return {
		name: "gpu_1x_pro_6000_blackwell",
		priceCentsPerHour: 362,
		specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
		regionsWithCapacityAvailable: ["any"],
		capacityAvailable: true,
		...overrides,
	};
}

class ProbeMassed implements MassedClient {
	tokenValid = true;
	tokenError: Error | null = null;
	inventoryResult: GpuSku[] = [sku()];
	keysResult: SshKey[] = [{ id: "k1", name: "tela control", publicKey: CONTROL_KEY_LINE }];

	async inventory(): Promise<GpuSku[]> {
		return this.inventoryResult;
	}
	async listInstances(): Promise<MassedInstance[]> {
		return [];
	}
	async getInstance(): Promise<MassedInstance | null> {
		return null;
	}
	async launch(): Promise<{ uuid: string }> {
		return { uuid: "uuid-1" };
	}
	async restart(): Promise<void> {}
	async terminate(): Promise<void> {}
	async createSshKey(): Promise<void> {}
	async listSshKeys(): Promise<SshKey[]> {
		return this.keysResult;
	}
	async validateToken(): Promise<{ valid: boolean }> {
		if (this.tokenError !== null) throw this.tokenError;
		return { valid: this.tokenValid };
	}
}

describe("startup prerequisite probe", () => {
	test("reports ok when token, product, image, key, and launch checks all resolve", async () => {
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		expect(report.ok).toBe(true);
		expect(report.items.map((item) => item.name)).toEqual(["token", "product", "image", "ssh-key", "launch"]);
	});

	test("reports the built-in launch image without any image setting", async () => {
		const constants = makeConstants();
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
			constants,
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const image = report.items.find((item) => item.name === "image");
		expect(image?.name).toBe("image");
		expect(image?.ok).toBe(true);
		expect(image?.detail).toContain(`imageId ${constants.massed.launchImageId}`);
	});

	test("reports the control-plane key and the operator's extra key", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [
			{ id: "k1", name: "tela control", publicKey: CONTROL_KEY_LINE },
			{ id: "k2", name: "laptop", publicKey: "ssh-ed25519 BBBB" },
		];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings({
				massed: { token: null, extraSshKeyName: "laptop" },
				ssh: {
					privateKeyPath: "/keys/id_ed25519",
					keyOwner: "control-plane",
					storedPublicKeyLine: CONTROL_KEY_LINE,
				},
			}),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(true);
		expect(sshKey?.detail).toContain("tela control");
		expect(sshKey?.detail).toContain("laptop");
	});

	test("reports the control-plane key as registered when the vendor collapsed its whitespace", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [{ id: "k1", name: "  tela  control ", publicKey: CONTROL_KEY_LINE }];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(true);
		expect(sshKey?.detail).toContain("tela control");
	});

	test("names the unregistered extra key", async () => {
		const massed = new ProbeMassed();
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings({
				massed: { token: null, extraSshKeyName: "laptop" },
				ssh: {
					privateKeyPath: "/keys/id_ed25519",
					keyOwner: "control-plane",
					storedPublicKeyLine: CONTROL_KEY_LINE,
				},
			}),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("laptop");
	});

	test("names the control-plane key when Massed does not list it at all", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("tela control");
	});

	test("reports the control-plane key when Massed holds a different key under that name", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [{ id: "k1", name: "tela control", publicKey: "ssh-ed25519 AAAAdifferent" }];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("tela control");
	});

	test("reports the operator's named key when Massed holds another key under that name", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [{ id: "k1", name: "laptop", publicKey: "ssh-ed25519 AAAAsomeoneElse" }];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings({
				massed: { token: null, extraSshKeyName: "laptop" },
				ssh: {
					privateKeyPath: "/keys/id_ed25519",
					keyOwner: "operator",
					storedPublicKeyLine: OPERATOR_KEY_LINE,
				},
			}),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("laptop");
	});

	test("reports a stored operator key that still needs its Massed key name", async () => {
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings({
				ssh: { privateKeyPath: "/keys/id_ed25519", keyOwner: "operator", storedPublicKeyLine: null },
			}),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("massed.extraSshKeyName");
	});

	test("reports a vendor permission failure on the key listing as the reason", async () => {
		const massed = new ProbeMassed();
		massed.listSshKeys = async () => {
			throw new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");
		};
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("token lacks ssh key scope");
	});

	test("reports the failing prerequisites without throwing", async () => {
		const massed = new ProbeMassed();
		massed.tokenValid = false;
		massed.inventoryResult = [sku({ name: "other" })];
		massed.keysResult = [];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		expect(report.ok).toBe(false);
		const failing = report.items.filter((item) => !item.ok).map((item) => item.name);
		expect(failing).toEqual(["token", "product", "ssh-key"]);
	});

	test("names the missing capacity without failing the configuration when every offered product is full", async () => {
		const massed = new ProbeMassed();
		massed.inventoryResult = [sku({ capacityAvailable: false })];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const product = report.items.find((item) => item.name === "product");
		expect(product?.ok).toBe(true);
		expect(product?.detail).toContain("no capacity for any preferred product");
	});

	test("reports the preferred products as not offered when Massed offers none of them", async () => {
		const massed = new ProbeMassed();
		massed.inventoryResult = [sku({ name: "other" })];
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const product = report.items.find((item) => item.name === "product");
		expect(product?.ok).toBe(false);
		expect(product?.detail).toContain("product not offered");
		expect(product?.detail).not.toContain("no capacity");
	});

	test("reports a validated token as ok", async () => {
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const token = report.items.find((item) => item.name === "token");
		expect(token?.name).toBe("token");
		expect(token?.ok).toBe(true);
		expect(token?.detail).not.toBe("");
	});

	test("classifies a massed failure as a failed prerequisite item", async () => {
		const massed = new ProbeMassed();
		massed.tokenError = new MassedTransportError("network down");
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		expect(report.ok).toBe(false);
		const token = report.items.find((item) => item.name === "token");
		expect(token?.ok).toBe(false);
		expect(token?.detail).toContain("network down");
	});

	test("redacts a secret-shaped vendor reason before it reaches a prerequisite row", async () => {
		const massed = new ProbeMassed();
		massed.tokenError = new MassedTransportError("credential refused: Authorization: Bearer probe-row-token");
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const token = report.items.find((item) => item.name === "token");
		expect(token?.ok).toBe(false);
		const detail = token?.detail ?? "";
		expect(detail).toContain("credential refused");
		expect(detail).not.toContain("probe-row-token");
	});

	test("carries the vendor's registration refusal in the row that reports the control-plane key missing", async () => {
		const massed = new ProbeMassed();
		massed.keysResult = [];
		const registration = new MutableControlKeyRegistrationState();
		registration.recordFailure("SSH key name may only contain letters, digits and spaces");
		const report = await runPrerequisiteProbe({
			massed,
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: registration,
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(false);
		expect(sshKey?.detail).toContain("tela control");
		expect(sshKey?.detail).toContain("SSH key name may only contain letters, digits and spaces");
		expect(registration.lastFailure()).toBe("SSH key name may only contain letters, digits and spaces");
	});

	test("clears a recorded refusal once the probe finds the control-plane key registered", async () => {
		const registration = new MutableControlKeyRegistrationState();
		registration.recordFailure("token lacks ssh key scope");
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings: makeSettings(),
			constants: makeConstants(),
			controlKeyRegistration: registration,
			clock: () => 0,
		});
		const sshKey = report.items.find((item) => item.name === "ssh-key");
		expect(sshKey?.name).toBe("ssh-key");
		expect(sshKey?.ok).toBe(true);
		expect(sshKey?.detail).toContain("tela control");
		expect(registration.lastFailure()).toBeNull();
	});

	test("reports the launch refusal the launch path raises without echoing the configured origin", async () => {
		const settings = makeSettings({ web: { publicOrigin: "http://control.example" } });
		const constants = makeConstants();
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings,
			constants,
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const launch = report.items.find((item) => item.name === "launch");
		const refusal = launchRefusal(settings, constants);
		if (refusal === null) throw new Error("expected a launch refusal");
		expect(launch).toEqual({ name: "launch", ok: false, detail: refusal });
		expect(launch?.detail).not.toContain("http://control.example");
	});

	test("reports a non-digest-pinned engine image without echoing the reference", async () => {
		const settings = makeSettings();
		const constants = makeConstants({
			host: { ...makeConstants().host, telaImage: "ghcr.io/micahzoltu/tela:latest" },
		});
		const report = await runPrerequisiteProbe({
			massed: new ProbeMassed(),
			settings,
			constants,
			controlKeyRegistration: new MutableControlKeyRegistrationState(),
			clock: () => 0,
		});
		const launch = report.items.find((item) => item.name === "launch");
		const refusal = launchRefusal(settings, constants);
		if (refusal === null) throw new Error("expected a launch refusal");
		expect(launch).toEqual({ name: "launch", ok: false, detail: refusal });
		expect(launch?.detail).not.toContain("ghcr.io");
	});

	test("propagates a non-massed programming error", async () => {
		const massed = new ProbeMassed();
		massed.tokenError = new TypeError("probe bug");
		await expect(
			runPrerequisiteProbe({
				massed,
				settings: makeSettings(),
				constants: makeConstants(),
				controlKeyRegistration: new MutableControlKeyRegistrationState(),
				clock: () => 0,
			}),
		).rejects.toThrow("probe bug");
	});
});
