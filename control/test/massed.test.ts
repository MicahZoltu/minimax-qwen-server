import { beforeEach, describe, expect, test } from "bun:test";
import { controlConstants } from "../src/constants.ts";
import { MassedBillingClient } from "../src/massed/billing.ts";
import { MassedHttpClient, createMassedClient } from "../src/massed/client.ts";
import type { MassedHttpDeps } from "../src/massed/http.ts";
import {
	MassedApiError,
	MassedBillingError,
	MassedConflictError,
	MassedDecodeError,
	MassedNotFoundError,
	MassedPermissionError,
	MassedRateLimitError,
	MassedTimeoutError,
	MassedTransportError,
	MassedUnavailableError,
	MassedValidationError,
	decodeRunningInstance,
	type MassedHttpConfig,
} from "../src/massed/types.ts";
import type { BillingBalance, MassedInstance } from "../src/types.ts";
import { defineFetch, immediateSleep, neverSleep } from "./fakes.ts";
import { MockMassed, defaultInstance } from "./mock-massed.ts";

const BASE_URL = "https://massed.test";

let mock: MockMassed;

beforeEach(() => {
	mock = new MockMassed({ sleep: immediateSleep });
});

function makeClient(deps: Partial<MassedHttpDeps> = {}, config: Partial<MassedHttpConfig> = {}): MassedHttpClient {
	return new MassedHttpClient(
		{ baseUrl: BASE_URL, token: "user-uuid.api-key", ...config },
		{ fetch: mock.fetch, random: () => 1, sleep: async () => {}, ...deps },
	);
}

async function capture(promise: Promise<unknown>): Promise<MassedApiError> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof MassedApiError) return err;
		throw err;
	}
	throw new Error("expected the promise to reject");
}

// A decode the test expects to fail must fail with the decoder's own `MassedDecodeError` rather than with any other throw, so the test can assert the type as well as the message.
function decodeFailure(value: unknown, uuid: string): MassedDecodeError {
	try {
		decodeRunningInstance(value, uuid);
	} catch (error) {
		if (error instanceof MassedDecodeError) return error;
		throw error;
	}
	throw new Error("expected the decode to reject");
}

async function transportMessageOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof MassedTransportError) return err.message;
		throw err;
	}
	throw new Error("expected the promise to reject with a transport error");
}

function massedInstance(overrides: Partial<MassedInstance> = {}): MassedInstance {
	return {
		uuid: "instance-uuid-1",
		name: "tela-control-test",
		ip: null,
		username: "root",
		status: "running",
		osBooted: true,
		active: true,
		image: "tela-runtime",
		product: { name: "gpu_1x_pro_6000_blackwell", priceHr: 3.62, finalPriceHr: 3.62 },
		...overrides,
	};
}

describe("MassedClient inventory", () => {
	test("maps the live enveloped inventory to GpuSku", async () => {
		const client = makeClient();
		const skus = await client.inventory();
		expect(skus).toHaveLength(1);
		expect(skus[0]?.name).toBe("gpu_1x_pro_6000_blackwell");
		expect(skus[0]?.priceCentsPerHour).toBe(362);
		expect(skus[0]?.specs).toEqual({
			vcpu: 16,
			ramGb: 180,
			localDiskGb: 750,
		});
		expect(skus[0]?.regionsWithCapacityAvailable).toEqual(["any"]);
		expect(skus[0]?.capacityAvailable).toBe(true);
		expect(skus[0]?.serversAvailable).toBe(1);
	});

	test("keeps the server count the vendor reports apart from a yes-or-no capacity verdict", async () => {
		mock.inventory = {
			gpu_1x_pro_6000_blackwell: {
				instance_type: {
					name: "gpu_1x_pro_6000_blackwell",
					price_cents_per_hour: 362,
					specs: { vcpu_count: 16, memory_gib: 180, storage_gb: 750 },
				},
				capacity_available: true,
			},
			gpu_1x_pro_6000_blackwell_low_storage: {
				instance_type: {
					name: "gpu_1x_pro_6000_blackwell_low_storage",
					price_cents_per_hour: 219,
					specs: { vcpu_count: 16, memory_gib: 180, storage_gb: 350 },
				},
				capacity_available: 6,
			},
		};
		mock.always("GET", "/gpu-inventory", { body: mock.inventory });
		const client = makeClient();
		const skus = await client.inventory();
		const verdictOnly = skus.find((sku) => sku.name === "gpu_1x_pro_6000_blackwell");
		const counted = skus.find((sku) => sku.name === "gpu_1x_pro_6000_blackwell_low_storage");
		expect(verdictOnly?.capacityAvailable).toBe(true);
		expect(verdictOnly?.serversAvailable).toBeNull();
		expect(counted?.serversAvailable).toBe(6);
	});

	// A count of servers is a whole number, so a negative or fractional capacity the vendor answers fails the read rather than being summed into a number of servers the dashboard would show.
	test("refuses a capacity that is not a whole number of servers", async () => {
		for (const capacity of [-1, 2.5]) {
			mock.inventory = {
				gpu_1x_pro_6000_blackwell: {
					instance_type: {
						name: "gpu_1x_pro_6000_blackwell",
						price_cents_per_hour: 362,
						specs: { vcpu_count: 16, memory_gib: 180, storage_gb: 750 },
					},
					capacity_available: capacity,
				},
			};
			mock.always("GET", "/gpu-inventory", { body: mock.inventory });
			const client = makeClient({ maxAttempts: 1 });
			const err = await capture(client.inventory());
			expect(err).toBeInstanceOf(MassedApiError);
			expect(err.code).toBe("invalid_response");
			expect(err.message).toContain("capacity_available");
		}
	});

	test("tolerates bare inventory and missing region/capacity fields", async () => {
		mock.inventory = {
			gpu_1x_pro_6000_blackwell: {
				instance_type: {
					name: "gpu_1x_pro_6000_blackwell",
					price_cents_per_hour: 362,
					specs: { vcpu_count: 16, memory_gib: 180, storage_gb: 750 },
				},
				capacity_available: 0,
			},
		};
		mock.always("GET", "/gpu-inventory", { body: mock.inventory });
		const client = makeClient();
		const sku = (await client.inventory())[0];
		expect(sku?.regionsWithCapacityAvailable).toEqual([]);
		expect(sku?.capacityAvailable).toBe(false);
		expect(sku?.serversAvailable).toBe(0);
	});

	test("maps an empty 2xx body to a typed MassedApiError", async () => {
		mock.always("GET", "/ssh-keys", { status: 200 });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.listSshKeys());
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("maps a non-JSON 2xx body to a typed MassedApiError", async () => {
		mock.always("GET", "/ssh-keys", { rawBody: "<html>nope</html>" });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.listSshKeys());
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("rejects a malformed inventory payload with a typed error", async () => {
		mock.always("GET", "/gpu-inventory", {
			body: { gpu_inventory: { gpu_1x_pro_6000_blackwell: "nope" } },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.inventory());
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("redacts a secret-shaped inventory entry key quoted by the decode error", async () => {
		mock.always("GET", "/gpu-inventory", {
			body: { gpu_inventory: { "token=inventory-entry-token": "nope" } },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.inventory());
		expect(err.message).not.toContain("inventory-entry-token");
	});
});

describe("MassedClient instances", () => {
	test("maps an instance read and drops the password", async () => {
		mock.instances = [defaultInstance("a")];
		const client = makeClient();
		const instance = await client.getInstance("a");
		expect(instance?.uuid).toBe("a");
		expect(instance?.product).toEqual({ name: "gpu_1x_pro_6000_blackwell", priceHr: 3.62, finalPriceHr: 3.62 });
		expect(instance?.osBooted).toBe(true);
		expect(instance?.active).toBe(true);
		expect(instance?.image).toBe("tela-runtime");
		expect(Object.hasOwn(instance ?? {}, "password")).toBe(false);
		expect(instance?.ip).toBe("203.0.113.10");
	});

	test("does not retain the login password on the decoded wire", () => {
		const wire = decodeRunningInstance({ runningInstances: [defaultInstance("pw")] }, "pw");
		expect(Object.hasOwn(wire ?? {}, "password")).toBe(false);
	});

	test("rejects a login password that is neither a string, number, nor null", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [{ ...defaultInstance("bad-password"), password: { value: "x" } }] },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("bad-password"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("maps a booting instance with null ip and no product", async () => {
		mock.instances = [
			{
				...defaultInstance("boot"),
				ip: null,
				os_booted: 0,
				active: 0,
				product: null,
			},
		];
		const client = makeClient();
		const instance = await client.getInstance("boot");
		expect(instance?.ip).toBeNull();
		expect(instance?.osBooted).toBe(false);
		expect(instance?.active).toBe(false);
		expect(instance?.product).toEqual({ name: "", priceHr: 0, finalPriceHr: 0 });
	});

	test("maps the login user the image reports and leaves an omitted one unknown", async () => {
		const withUser = { ...defaultInstance("ubuntu"), username: "Ubuntu" };
		const withoutUser: Record<string, unknown> = { ...defaultInstance("anonymous") };
		delete withoutUser.username;
		mock.always("GET", "/instance/:uuid", { body: { runningInstances: [withUser, withoutUser] } });
		const client = makeClient();
		expect((await client.getInstance("ubuntu"))?.username).toBe("Ubuntu");
		expect((await client.getInstance("anonymous"))?.username).toBeNull();
	});

	// The login user becomes part of the one ssh destination token, where a leading `-` is read as an option rather than as part of the host to reach and whitespace or a control character splits the token, and the check applies to the value the destination is composed from, which the login-user resolution trims.
	test("rejects a login user that would begin or split the destination token, and decodes a padded one", () => {
		for (const username of ["-oProxyCommand=/bin/true", "ubuntu user", "ubuntu\n203.0.113.10 ssh-ed25519 AAAA", "ubuntu\u0000"]) {
			const failure = decodeFailure({ runningInstances: [{ ...defaultInstance("bad-user"), username }] }, "bad-user");
			expect(failure).toBeInstanceOf(MassedDecodeError);
		}
		const padded = decodeRunningInstance({ runningInstances: [{ ...defaultInstance("ubuntu"), username: " Ubuntu " }] }, "ubuntu")?.username;
		expect(padded).toBe(" Ubuntu ");
	});

	// The address is the other half of the `user@host` destination token, which ssh splits at its last `@`, so an address carrying one would re-point the login user; an empty address names no host, and it reaches the destination as it arrives rather than trimmed the way the login user is, so padding around it is no more usable.
	test("rejects an instance address that would re-point or split the destination token", () => {
		for (const ip of ["", "x@203.0.113.10", "203.0.113.10 ", " 203.0.113.10", "203.0.113.10\nssh-ed25519 AAAA"]) {
			const failure = decodeFailure({ runningInstances: [{ ...defaultInstance("bad-ip"), ip }] }, "bad-ip");
			expect(failure).toBeInstanceOf(MassedDecodeError);
		}
	});

	// The uuid is the host field of the instance's pin in the known-hosts file, so a value carrying a newline would write a line the pin check cannot match.
	test("rejects an instance uuid that would write no usable known-hosts line", () => {
		for (const uuid of ["instance-uuid-1\n203.0.113.10 ssh-ed25519 AAAA", "instance uuid", "instance-uuid-1\t"]) {
			const failure = decodeFailure({ runningInstances: [defaultInstance(uuid)] }, uuid);
			expect(failure).toBeInstanceOf(MassedDecodeError);
		}
		const uuid = "46a1168c-1126-4d67-a04c-190a763a5fae";
		expect(decodeRunningInstance({ runningInstances: [defaultInstance(uuid)] }, uuid)?.uuid).toBe(uuid);
	});

	test("tolerates a startup command without retaining it on the domain instance", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: {
				runningInstances: [
					{ ...defaultInstance("command"), command_startup: "bash -lc 'TELA_API_KEY=launch-secret'" },
					{ ...defaultInstance("no-command"), command_startup: null },
				],
			},
		});
		const client = makeClient();
		const instances = [await client.getInstance("command"), await client.getInstance("no-command")];
		expect(instances.map((instance) => instance?.uuid)).toEqual(["command", "no-command"]);
		expect(instances.every((instance) => !Object.hasOwn(instance ?? {}, "commandStartup"))).toBe(true);
	});

	test("rejects a startup command that is neither a string nor null", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [{ ...defaultInstance("bad-command"), command_startup: 7 }] },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("bad-command"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("getInstance decodes the runningInstances array the live API answers with", async () => {
		const live = {
			...defaultInstance("46a1168c-1126-4d67-a04c-190a763a5fae"),
			status: "Running",
			username: "Ubuntu",
			os_booted: 1,
			active: 1,
		};
		mock.always("GET", "/instance/:uuid", { body: { runningInstances: [live] } });
		const client = makeClient();
		const instance = await client.getInstance("46a1168c-1126-4d67-a04c-190a763a5fae");
		expect(instance?.uuid).toBe("46a1168c-1126-4d67-a04c-190a763a5fae");
		expect(instance?.ip).toBe("203.0.113.10");
		expect(instance?.username).toBe("Ubuntu");
		expect(instance?.osBooted).toBe(true);
		expect(instance?.active).toBe(true);
	});

	test("getInstance still decodes a runningInstance envelope", async () => {
		mock.always("GET", "/instance/:uuid", { body: { runningInstance: defaultInstance("legacy") } });
		const client = makeClient();
		expect((await client.getInstance("legacy"))?.uuid).toBe("legacy");
	});

	test("getInstance reads an empty runningInstances array as an instance that is not running", async () => {
		mock.always("GET", "/instance/:uuid", { body: { runningInstances: [] } });
		const client = makeClient();
		expect(await client.getInstance("missing")).toBeNull();
	});

	test("getInstance reads a null runningInstance as an instance that is not running", async () => {
		mock.always("GET", "/instance/:uuid", { body: { runningInstance: null } });
		const client = makeClient();
		expect(await client.getInstance("missing")).toBeNull();
	});

	test("getInstance decodes the bare array body the list route accepts", async () => {
		mock.always("GET", "/instance/:uuid", { body: [defaultInstance("bare")] });
		const client = makeClient();
		expect((await client.getInstance("bare"))?.uuid).toBe("bare");
	});

	test("reads a null runningInstances envelope as an instance that is not listed yet", async () => {
		mock.always("GET", "/instance/:uuid", { body: { runningInstances: null } });
		const client = makeClient();
		expect(await client.getInstance("missing")).toBeNull();
	});

	test("getInstance maps 404 to null", async () => {
		mock.fail("GET", "/instance/:uuid", 404, { message: "instance not found", code: "not_found" });
		const client = makeClient({ maxAttempts: 1 });
		expect(await client.getInstance("missing")).toBeNull();
	});

	test("getInstance surfaces non-404 errors", async () => {
		mock.fail("GET", "/instance/:uuid", 503, { message: "upstream", code: "upstream_error" });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("abc"));
		expect(err).toBeInstanceOf(MassedUnavailableError);
	});

	test("rejects a malformed wanted instance with a typed error", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [{ ...defaultInstance("abc"), status: 7 }] },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("abc"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("finds a well-formed wanted instance beside a malformed sibling entry", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [{ uuid: 1 }, defaultInstance("wanted")] },
		});
		const client = makeClient();
		expect((await client.getInstance("wanted"))?.uuid).toBe("wanted");
	});

	test("reads a list whose entries carry no readable uuid as not listing the instance", async () => {
		mock.always("GET", "/instance/:uuid", { body: { runningInstances: [{ uuid: 1 }] } });
		const client = makeClient({ maxAttempts: 1 });
		expect(await client.getInstance("abc")).toBeNull();
	});

	test("accepts a bare instance object carrying a string uuid", async () => {
		mock.always("GET", "/instance/:uuid", { body: defaultInstance("bare-object") });
		const client = makeClient();
		expect((await client.getInstance("bare-object"))?.uuid).toBe("bare-object");
	});

	test("rejects an object carrying neither an envelope nor a string uuid", async () => {
		mock.always("GET", "/instance/:uuid", { body: { detail: "unexpected" } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("wanted"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("rejects a bare object whose uuid is not a string", async () => {
		mock.always("GET", "/instance/:uuid", { body: { uuid: 7 } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("wanted"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("names a malformed bare instance at the instance label", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { ...defaultInstance("broken"), status: 7 },
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.getInstance("broken"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.message).toContain("instance.status");
	});

	test("selects the requested instance from a list holding more than one", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [defaultInstance("a"), defaultInstance("b")] },
		});
		const client = makeClient({ maxAttempts: 1 });
		expect((await client.getInstance("a"))?.uuid).toBe("a");
		expect((await client.getInstance("b"))?.uuid).toBe("b");
		expect(await client.getInstance("missing")).toBeNull();
	});

	test("returns null when the only listed instance carries another uuid", async () => {
		mock.always("GET", "/instance/:uuid", {
			body: { runningInstances: [defaultInstance("other")] },
		});
		const client = makeClient({ maxAttempts: 1 });
		expect(await client.getInstance("wanted")).toBeNull();
	});
});

describe("MassedClient launch, restart, terminate", () => {
	test("launch returns the uuid and no warning by default", async () => {
		const client = makeClient();
		const result = await client.launch({
			imageId: 7,
			productName: "gpu_1x_pro_6000_blackwell",
			regionName: "any",
			instanceName: "tela-control-1",
			command: "bash -lc bootstrap",
			sshKeys: ["control"],
		});
		expect(result).toEqual({ uuid: "instance-uuid-1" });
		expect(mock.requests.at(-1)?.body).toEqual({
			imageId: 7,
			productName: "gpu_1x_pro_6000_blackwell",
			regionName: "any",
			instanceName: "tela-control-1",
			command: "bash -lc bootstrap",
			sshKeys: ["control"],
		});
	});

	test("launch surfaces a warning", async () => {
		mock.launch.body = { response: "instance-uuid-1", warning: "quota exceeded" };
		const client = makeClient();
		const result = await client.launch({
			imageId: 7,
			productName: "gpu_1x_pro_6000_blackwell",
			regionName: "any",
		});
		expect(result).toEqual({ uuid: "instance-uuid-1", warning: "quota exceeded" });
	});

	test("redacts a vendor launch warning that echoes the startup command", async () => {
		mock.launch.body = {
			response: "instance-uuid-1",
			warning: "rejected TELA_API_KEY='launch-secret' bash -lc bootstrap",
		};
		const client = makeClient();
		const result = await client.launch({
			imageId: 7,
			productName: "gpu_1x_pro_6000_blackwell",
			regionName: "any",
		});
		expect(result.warning).not.toContain("launch-secret");
	});

	test("does not retry a launch on a retryable status", async () => {
		let calls = 0;
		mock.override("POST", "/instance/launch", () => {
			calls += 1;
			if (calls === 1) return { status: 503, body: { message: "upstream", code: "upstream_error" } };
			return { status: 202, body: { response: "instance-uuid-1" } };
		});
		const client = makeClient();
		await expect(
			client.launch({ imageId: 7, productName: "p", regionName: "any" }),
		).rejects.toBeInstanceOf(MassedUnavailableError);
		expect(calls).toBe(1);
	});

	test("uses the configured launch timeout instead of the default", async () => {
		mock.always("POST", "/instance/launch", {
			delayMs: 60,
			status: 202,
			body: { response: "instance-uuid-1" },
		});
		const client = makeClient({ timeoutMs: 20 }, { launchTimeoutMs: 5_000 });
		const result = await client.launch({ imageId: 7, productName: "p", regionName: "any" });
		expect(result).toEqual({ uuid: "instance-uuid-1" });
	});

	test("restart posts the uuid set", async () => {
		const client = makeClient();
		await client.restart(["a", "b"]);
		const last = mock.requests.at(-1);
		expect(last?.method).toBe("POST");
		expect(last?.path).toBe("/instance/restart");
		expect(last?.body).toEqual({ instanceUuids: ["a", "b"] });
	});

	test("terminate posts the uuid set", async () => {
		const client = makeClient();
		await client.terminate(["a"]);
		const last = mock.requests.at(-1);
		expect(last?.path).toBe("/instance/terminate");
		expect(last?.body).toEqual({ instanceUuids: ["a"] });
	});

	// The uuid the launch answer names becomes the host field of the instance's host-key pin and the record a restart finds the instance by, so a value carrying whitespace, a control character, or a leading "-" is refused rather than recorded as a pin nothing can match.
	test("refuses a launch uuid no host-key pin could name", async () => {
		for (const response of ["instance uuid-1", "instance-uuid-1\n", "-instance-uuid-1", ""]) {
			mock.always("POST", "/instance/launch", { status: 202, body: { response } });
			const client = makeClient({ maxAttempts: 1 });
			const err = await capture(client.launch({ imageId: 7, productName: "p", regionName: "any" }));
			expect(err.code).toBe("invalid_response");
			expect(err.message).toContain("launch response.response");
		}
	});

	test("rejects a malformed launch response with a typed error", async () => {
		mock.always("POST", "/instance/launch", { status: 202, body: { response: 123 } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.launch({ imageId: 7, productName: "p", regionName: "any" }));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});
});

describe("MassedClient ssh keys", () => {
	test("lists registered keys", async () => {
		const client = makeClient();
		expect(await client.listSshKeys()).toEqual([
			{ id: "key-1", name: "account-key", publicKey: "ssh-ed25519 AAAA" },
		]);
	});

	test("leaves a key whose listing omits the public line unknown rather than empty", async () => {
		mock.always("GET", "/ssh-keys", { body: { sshKeys: [{ id: "key-1", name: "control" }] } });
		const client = makeClient();
		expect(await client.listSshKeys()).toEqual([{ id: "key-1", name: "control", publicKey: null }]);
	});

	test("does not retry a key registration on a retryable status", async () => {
		let calls = 0;
		mock.override("POST", "/ssh-keys", () => {
			calls += 1;
			if (calls === 1) return { status: 503, body: { message: "upstream", code: "upstream_error" } };
			return { status: 201, body: { sshKey: { id: "key-1", name: "tela-control" } } };
		});
		const client = makeClient();
		await expect(client.createSshKey("tela-control", "ssh-ed25519 AAAA")).rejects.toBeInstanceOf(
			MassedUnavailableError,
		);
		expect(calls).toBe(1);
	});

	test("rejects a malformed ssh key list with a typed error", async () => {
		mock.always("GET", "/ssh-keys", { body: { sshKeys: [{ id: 1, name: "control" }] } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.listSshKeys());
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});

	test("registers a key under a name and public line the listing then reports", async () => {
		const keyName = controlConstants.massed.controlKeyName;
		const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkey control-plane";
		const client = makeClient();
		await client.createSshKey(keyName, publicKey);
		const posted = mock.requests.at(-1);
		expect(posted?.method).toBe("POST");
		expect(posted?.path).toBe("/ssh-keys");
		expect(posted?.body).toEqual({ name: keyName, publicKey });
		const registered = await client.listSshKeys();
		expect(registered.some((key) => key.name === keyName)).toBe(true);
	});

	test("maps a rejected registration to the permission error it is", async () => {
		mock.fail("POST", "/ssh-keys", 403, { message: "token lacks ssh key scope", code: "forbidden" });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.createSshKey("tela-control", "ssh-ed25519 AAAA"));
		expect(err).toBeInstanceOf(MassedPermissionError);
		expect(err.status).toBe(403);
	});

	test("rejects a malformed registration answer with a typed error", async () => {
		mock.always("POST", "/ssh-keys", { status: 201, body: { sshKey: { id: 1, name: "tela-control" } } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.createSshKey("tela-control", "ssh-ed25519 AAAA"));
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});
});

describe("MassedClient token validation", () => {
	test("reads the live {message: 'Valid Token'} as valid", async () => {
		const client = makeClient();
		expect(await client.validateToken()).toEqual({ valid: true });
	});

	test("treats an invalid token message as invalid", async () => {
		mock.tokenValidation.body = { message: "Invalid Token" };
		const client = makeClient();
		expect(await client.validateToken()).toEqual({ valid: false });
	});

	test("does not treat 'Token validation failed' as valid", async () => {
		mock.tokenValidation.body = { message: "Token validation failed" };
		const client = makeClient();
		expect(await client.validateToken()).toEqual({ valid: false });
	});

	test("honours an explicit valid boolean", async () => {
		mock.tokenValidation.body = { valid: true };
		const client = makeClient();
		expect(await client.validateToken()).toEqual({ valid: true });
	});

	test("rejects a malformed token validation payload with a typed error", async () => {
		mock.always("POST", "/account/token/validation", { body: { tokenValidation: 5 } });
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.validateToken());
		expect(err).toBeInstanceOf(MassedApiError);
		expect(err.code).toBe("invalid_response");
	});
});

describe("MassedClient transport", () => {
	test("sends the bearer token and JSON accept header", async () => {
		const client = makeClient();
		await client.inventory();
		const last = mock.requests.at(-1);
		expect(last?.authorization).toBe("Bearer user-uuid.api-key");
		expect(last?.headers.get("accept")).toBe("application/json");
	});

	test("omits the authorization header when no token is configured", async () => {
		const client = new MassedHttpClient(
			{ baseUrl: BASE_URL, token: null },
			{ fetch: mock.fetch, random: () => 1, sleep: async () => {} },
		);
		await client.inventory();
		expect(mock.requests.at(-1)?.authorization).toBeNull();
	});

	test("createMassedClient returns a working client", async () => {
		const client = createMassedClient(
			{ baseUrl: BASE_URL, token: "user-uuid.api-key" },
			undefined,
			{ fetch: mock.fetch, random: () => 1, sleep: async () => {} },
		);
		expect(await client.listSshKeys()).toHaveLength(1);
	});
});

describe("MassedClient error mapping", () => {
	const cases: Array<[number, new (...args: never[]) => MassedApiError]> = [
		[402, MassedBillingError],
		[403, MassedPermissionError],
		[404, MassedNotFoundError],
		[409, MassedConflictError],
		[422, MassedValidationError],
		[429, MassedRateLimitError],
		[503, MassedUnavailableError],
	];

	for (const [status, expected] of cases) {
		test(`maps ${status} to ${expected.name} with code and message`, async () => {
			mock.fail("GET", "/ssh-keys", status, { message: `status ${status}`, code: `code_${status}` });
			const client = makeClient({ maxAttempts: 1 });
			const err = await capture(client.listSshKeys());
			expect(err).toBeInstanceOf(expected);
			expect(err.status).toBe(status);
			expect(err.code).toBe(`code_${status}`);
			expect(err.message).toBe(`status ${status}`);
			expect(err.retryable).toBe(status === 429 || status >= 500);
		});
	}

	test("redacts a vendor message that echoes the launch command", async () => {
		mock.fail("GET", "/ssh-keys", 422, {
			message: "rejected command: TELA_API_KEY='launch-secret' bash -lc 'set -euo pipefail'",
			code: "validation_error",
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.listSshKeys());
		expect(err.message).not.toContain("launch-secret");
	});

	test("surfaces nested, array, and raw vendor error bodies in the message", async () => {
		const bodies = [
			{ status: 422, body: { error: { message: "nested detail" } }, expected: "nested detail" },
			{ status: 422, body: { errors: [{ message: "array detail" }] }, expected: "array detail" },
			{ status: 502, rawBody: "upstream plain text failure", expected: "upstream plain text failure" },
			{ status: 502, rawBody: "<html>\n  <body>proxy error</body>\n</html>", expected: "proxy error" },
		];
		for (const entry of bodies) {
			mock.reset();
			mock.always("GET", "/ssh-keys", {
				status: entry.status,
				...(entry.rawBody === undefined ? { body: entry.body } : { rawBody: entry.rawBody }),
			});
			const client = makeClient({ maxAttempts: 1 });
			const err = await capture(client.listSshKeys());
			expect(err.message).toContain(String(entry.status));
			expect(err.message).toContain(entry.expected);
		}
	});

	test("caps and redacts the fallback error body excerpt", async () => {
		mock.always("GET", "/ssh-keys", {
			status: 422,
			rawBody: `token=secret-body-token ${"x".repeat(2000)}`,
		});
		const client = makeClient({ maxAttempts: 1 });
		const err = await capture(client.listSshKeys());
		expect(err.message).toContain("422");
		expect(err.message).not.toContain("secret-body-token");
		expect(err.message.length).toBeLessThan(450);
	});
});

describe("MassedClient retry and backoff", () => {
	test("retries a 429 with exponential backoff and succeeds", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		mock.override("GET", "/ssh-keys", () => {
			calls += 1;
			if (calls <= 2) return { status: 429, body: { message: "slow down", code: "rate_limited" } };
			return { status: 200, body: { sshKeys: mock.sshKeys } };
		});
		const client = makeClient({ sleep: async (ms) => void sleeps.push(ms) });
		expect(await client.listSshKeys()).toHaveLength(1);
		expect(calls).toBe(3);
		expect(sleeps).toEqual([1000, 2000]);
	});

	test("honours Retry-After on a 429", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		mock.override("GET", "/ssh-keys", () => {
			calls += 1;
			if (calls === 1) {
				return { status: 429, body: { message: "slow down" }, headers: { "retry-after": "3" } };
			}
			return { status: 200, body: { sshKeys: mock.sshKeys } };
		});
		const client = makeClient({ sleep: async (ms) => void sleeps.push(ms) });
		expect(await client.listSshKeys()).toHaveLength(1);
		expect(sleeps).toEqual([3000]);
	});

	test("retries a 503 then succeeds", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		mock.override("GET", "/ssh-keys", () => {
			calls += 1;
			if (calls === 1) return { status: 503, body: { message: "upstream", code: "upstream_error" } };
			return { status: 200, body: { sshKeys: mock.sshKeys } };
		});
		const client = makeClient({ sleep: async (ms) => void sleeps.push(ms) });
		expect(await client.listSshKeys()).toHaveLength(1);
		expect(sleeps).toEqual([1000]);
	});

	test("does not retry a terminal 422", async () => {
		const sleeps: number[] = [];
		let calls = 0;
		mock.override("GET", "/ssh-keys", () => {
			calls += 1;
			return { status: 422, body: { message: "bad", code: "validation_error" } };
		});
		const client = makeClient({ sleep: async (ms) => void sleeps.push(ms) });
		await expect(client.listSshKeys()).rejects.toBeInstanceOf(MassedValidationError);
		expect(calls).toBe(1);
		expect(sleeps).toEqual([]);
	});

	test("stops retrying after the attempt cap", async () => {
		const sleeps: number[] = [];
		mock.override("GET", "/ssh-keys", () => ({ status: 429, body: { message: "slow down" } }));
		const client = makeClient({ maxAttempts: 3, sleep: async (ms) => void sleeps.push(ms) });
		await expect(client.listSshKeys()).rejects.toBeInstanceOf(MassedRateLimitError);
		expect(sleeps).toEqual([1000, 2000]);
	});
});

describe("MassedClient transport failures", () => {
	test("maps a connection failure to MassedTransportError and retries", async () => {
		mock.always("GET", "/gpu-inventory", { networkError: "connection refused" });
		const sleeps: number[] = [];
		const client = makeClient({ maxAttempts: 2, sleep: async (ms) => void sleeps.push(ms) });
		await expect(client.inventory()).rejects.toBeInstanceOf(MassedTransportError);
		expect(sleeps).toEqual([1000]);
	});

	test("maps a timeout to MassedTimeoutError", async () => {
		mock = new MockMassed({ sleep: neverSleep });
		mock.always("GET", "/gpu-inventory", { delayMs: 250, body: mock.inventory });
		const client = makeClient({ maxAttempts: 1, timeoutMs: 25, sleep: async () => {} });
		await expect(client.inventory()).rejects.toBeInstanceOf(MassedTimeoutError);
	});

	test("scrubs a secret-shaped platform message out of the transport error it builds", async () => {
		mock.always("GET", "/gpu-inventory", {
			networkError: "connect ECONNREFUSED 203.0.113.9:443 for TELA_API_KEY='transport-failure-secret'",
		});
		const client = makeClient({ maxAttempts: 1 });

		const message = await transportMessageOf(client.inventory());

		expect(message).toContain("ECONNREFUSED 203.0.113.9:443");
		expect(message).not.toContain("transport-failure-secret");
	});

	test("scrubs a credential out of the address the timeout message names", async () => {
		mock = new MockMassed({ sleep: neverSleep });
		mock.always("GET", "/gpu-inventory", { delayMs: 250, body: mock.inventory });
		// The vendor address is operator-supplied settings, so a credential pasted into its query string must not ride out in the timeout message.
		const client = makeClient(
			{ maxAttempts: 1, timeoutMs: 25, sleep: async () => {} },
			{ baseUrl: "https://massed.test/gpu-inventory?api_key=timeout-secret" },
		);

		const message = await transportMessageOf(client.inventory());

		expect(message).toContain("massed.test");
		expect(message).not.toContain("timeout-secret");
	});

	// A vendor that answers headers and then stalls must not hold the request open past the deadline it was given, so the same deadline stays armed across the body read instead of being cleared when the headers arrived.
	test("keeps the deadline armed while the response body is read", async () => {
		let fetchSignal: AbortSignal | undefined;
		const fetchImpl = defineFetch(async (_input, init) => {
			fetchSignal = init?.signal ?? undefined;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"gpu_inventory":'));
						// A real fetch rejects the body read once its signal aborts, which is what the deadline produces.
						init?.signal?.addEventListener("abort", () =>
							controller.error(new DOMException("The operation was aborted.", "AbortError")),
						);
					},
				}),
				{ status: 200 },
			);
		});
		const client = new MassedHttpClient(
			{ baseUrl: BASE_URL, token: "user-uuid.api-key" },
			{ fetch: fetchImpl, random: () => 1, sleep: async () => {}, timeoutMs: 10, maxAttempts: 1 },
		);

		await expect(client.inventory()).rejects.toBeInstanceOf(MassedTimeoutError);
		expect(fetchSignal?.aborted).toBe(true);
	});

	test("does not retry launch on timeout", async () => {
		mock = new MockMassed({ sleep: neverSleep });
		mock.always("POST", "/instance/launch", {
			delayMs: 250,
			status: 202,
			body: { response: "instance-uuid-1" },
		});
		const client = makeClient({ timeoutMs: 25 });
		await expect(
			client.launch({ imageId: 7, productName: "p", regionName: "any" }),
		).rejects.toBeInstanceOf(MassedTimeoutError);
		expect(mock.requests).toHaveLength(1);
	});
});

function unavailableReasonOf(result: BillingBalance): string {
	if (result.status !== "unavailable") {
		throw new Error(`expected an unavailable balance, got ${result.status}`);
	}
	return result.reason;
}

function makeBilling(deps: Partial<MassedHttpDeps> = {}): MassedBillingClient {
	return new MassedBillingClient(
		{ baseUrl: BASE_URL, token: "user-uuid.api-key" },
		{ fetch: mock.fetch, random: () => 1, sleep: async () => {}, ...deps },
	);
}

describe("BillingClient", () => {
	test("reads the balance cents out of the vendor's own billing payload", async () => {
		const billing = makeBilling();
		expect(await billing.balance()).toEqual({ status: "available", cents: 2748 });
	});

	test("does not retry the account billing read on a retryable status", async () => {
		let calls = 0;
		mock.override("GET", "/account/billing", () => {
			calls += 1;
			return { status: 503, body: { message: "upstream", code: "upstream_error" } };
		});
		const billing = makeBilling();
		const reason = unavailableReasonOf(await billing.balance());
		expect(reason).toContain("upstream");
		expect(calls).toBe(1);
	});

	test("reports unavailable with the vendor reason when the payload carries no balance", async () => {
		mock.billing.body = { balanceCents: null, balanceError: "billing provider unreachable" };
		const billing = makeBilling();
		expect(unavailableReasonOf(await billing.balance())).toContain("billing provider unreachable");
	});

	test("scrubs a secret-shaped value out of the vendor reason before it reaches a response", async () => {
		mock.billing.body = {
			balanceCents: null,
			balanceError: "billing read failed for Authorization: Bearer sk-live-9f2c and api_key=abc123",
		};
		const billing = makeBilling();
		const reason = unavailableReasonOf(await billing.balance());
		expect(reason).toContain("billing read failed for");
		expect(reason).not.toContain("sk-live-9f2c");
		expect(reason).not.toContain("abc123");
	});

	test("reports unavailable rather than zero when the payload carries neither a balance nor a reason", async () => {
		mock.billing.body = { balanceCents: null, balanceError: null };
		const billing = makeBilling();
		expect(unavailableReasonOf(await billing.balance())).not.toBe("");
	});

	test("reports unavailable rather than reading an amount out of the decimal balance string", async () => {
		mock.billing.body = { balance: "27.48", balanceError: null };
		const billing = makeBilling();
		expect(unavailableReasonOf(await billing.balance())).not.toBe("");
	});

	test("names the missing View billing permission when Massed answers 403", async () => {
		mock.billing = { status: 403, body: { message: "Forbidden", code: "forbidden" } };
		const billing = makeBilling({ maxAttempts: 1 });
		const reason = unavailableReasonOf(await billing.balance());
		expect(reason).toContain("View billing");
		expect(reason).toContain("Forbidden");
	});

	test("reports the transport failure when the read cannot reach Massed", async () => {
		mock.always("GET", "/account/billing", { networkError: "connection refused" });
		const billing = makeBilling({ maxAttempts: 1 });
		expect(unavailableReasonOf(await billing.balance())).toContain("connection refused");
	});

	test("scrubs a secret-shaped value out of a transport failure before it becomes the balance row reason", async () => {
		mock.always("GET", "/account/billing", {
			networkError: "connect ECONNREFUSED 203.0.113.9:443 for TELA_API_KEY='balance-transport-secret'",
		});
		const billing = makeBilling({ maxAttempts: 1 });

		const reason = unavailableReasonOf(await billing.balance());

		expect(reason).toContain("ECONNREFUSED 203.0.113.9:443");
		expect(reason).not.toContain("balance-transport-secret");
	});

	test("reports a malformed billing payload as unavailable instead of zero", async () => {
		mock.billing.body = { balanceCents: "twenty five", balanceError: null };
		const billing = makeBilling({ maxAttempts: 1 });
		expect(unavailableReasonOf(await billing.balance())).toContain("balanceCents");
	});
});
