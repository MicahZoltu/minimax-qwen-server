import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import type { MassedHttpDeps } from "../src/massed/http.ts";
import {
	MassedVolumeStore,
	StoragePermissionError,
	VolumeAttachedError,
	VolumeConflictError,
	VolumeError,
	type VolumeStoreOptions,
} from "../src/storage/volumes.ts";
import { MockMassed } from "./mock-massed.ts";

let mock: MockMassed;
let db: Store;
let dir: string;
let dbPath: string;
let clock: number;

const CONTROL_ORIGIN = "https://control.example";
const HF_ORIGIN = "https://hf.example";
const BASE_URL = "https://massed.test";

beforeEach(() => {
	mock = new MockMassed();
	dir = mkdtempSync(join(tmpdir(), "control-storage-"));
	dbPath = join(dir, "control.sqlite");
	db = Store.open(dbPath);
	clock = 0;
});

afterEach(() => {
	try {
		db.close();
	} catch {}
	rmSync(dir, { recursive: true, force: true });
});

function advance(ms: number): Promise<void> {
	clock += ms > 0 ? ms : 1;
	return Promise.resolve();
}

function makeVolumeStore(
	overrides: Partial<VolumeStoreOptions> = {},
	deps: MassedHttpDeps = {},
): MassedVolumeStore {
	return new MassedVolumeStore(
		{ baseUrl: BASE_URL, token: "user-uuid.api-key" },
		{
			store: db,
			persistentMount: "/persistent",
			pollIntervalMs: 5,
			activeTimeoutMs: 20,
			deleteTimeoutMs: 20,
			sleep: advance,
			now: () => clock,
			...overrides,
		},
		{ fetch: mock.fetch, random: () => 1, sleep: async () => {}, maxAttempts: 1, ...deps },
	);
}

function volumeWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "vol-1",
		name: "h3-artifacts",
		status: "active",
		createdAt: "2026-01-01T00:00:00Z",
		mountPath: "/persistent/h3-artifacts",
		canManage: true,
		attachedTo: [],
		hiddenAttachedCount: 0,
		...overrides,
	};
}

async function capture<T>(promise: Promise<T>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof Error) return err;
		throw err;
	}
	throw new Error("expected the promise to reject");
}

describe("VolumeStore list and mapping", () => {
	test("list maps the envelope and persists volumes", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire()] },
		}));
		const volumes = await makeVolumeStore().list();
		expect(volumes).toHaveLength(1);
		const volume = volumes[0];
		expect(volume?.id).toBe("vol-1");
		expect(volume?.name).toBe("h3-artifacts");
		expect(volume?.status).toBe("active");
		expect(volume?.attachedTo).toEqual([]);
		expect(db.getVolumeByName("h3-artifacts")?.id).toBe("vol-1");
	});

	test("list tolerates a bare array envelope and maps attachments to uuids", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: [
				volumeWire({
					attachedTo: [{ uuid: "inst-1", name: "h3-control-1", status: "running" }],
				}),
			],
		}));
		const [volume] = await makeVolumeStore().list();
		expect(volume?.attachedTo).toEqual(["inst-1"]);
	});

	test("list derives mountPath and tolerates missing fields", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [{ id: "vol-9", name: "vol-nine" }] },
		}));
		const [volume] = await makeVolumeStore().list();
		expect(volume?.mountPath).toBe("/persistent/vol-nine");
		expect(volume?.status).toBe("error");
		expect(volume?.attachedTo).toEqual([]);
		expect(volume?.hiddenAttachedCount).toBe(0);
	});

	test("derives mountPath from the live persistent mount provider", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [{ id: "vol-9", name: "vol-nine" }] },
		}));
		let mount = "/persistent";
		const store = makeVolumeStore({ persistentMountProvider: () => mount });
		expect((await store.list())[0]?.mountPath).toBe("/persistent/vol-nine");
		mount = "/mnt/volumes";
		expect((await store.list())[0]?.mountPath).toBe("/mnt/volumes/vol-nine");
	});
});

describe("VolumeStore create", () => {
	test("create validates the name before calling the API", async () => {
		const store = makeVolumeStore();
		await expect(store.create("Bad_Name")).rejects.toBeInstanceOf(VolumeError);
		await expect(store.create("a".repeat(23))).rejects.toBeInstanceOf(VolumeError);
		expect(mock.requests.filter((request) => request.path === "/storage-volumes")).toHaveLength(0);
	});

	test("create posts the name and persists the volume", async () => {
		mock.override("POST", "/storage-volumes", () => ({
			status: 201,
			body: { storageVolume: volumeWire({ status: "creating" }) },
		}));
		const volume = await makeVolumeStore().create("h3-artifacts");
		expect(volume.status).toBe("creating");
		expect(mock.requests.at(-1)?.body).toEqual({ name: "h3-artifacts" });
		expect(db.getVolumeByName("h3-artifacts")?.status).toBe("creating");
	});

	test("create maps 403 to StoragePermissionError", async () => {
		mock.fail("POST", "/storage-volumes", 403, { message: "beta required", code: "forbidden" });
		const store = makeVolumeStore();
		await expect(store.create("h3-artifacts")).rejects.toBeInstanceOf(StoragePermissionError);
	});

	test("create maps 409 to VolumeConflictError, not VolumeAttachedError", async () => {
		mock.fail("POST", "/storage-volumes", 409, { message: "name exists", code: "conflict" });
		const err = await capture(makeVolumeStore().create("h3-artifacts"));
		expect(err).toBeInstanceOf(VolumeConflictError);
		expect(err).not.toBeInstanceOf(VolumeAttachedError);
	});

	test("create tolerates a bare volume response", async () => {
		mock.override("POST", "/storage-volumes", () => ({
			status: 201,
			body: volumeWire({ id: "vol-2", name: "vol-two" }),
		}));
		const volume = await makeVolumeStore().create("vol-two");
		expect(volume.id).toBe("vol-2");
	});
});

describe("VolumeStore resolve and ensureActive", () => {
	test("resolveByName finds a volume by name", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire()] },
		}));
		const store = makeVolumeStore();
		expect((await store.resolveByName("h3-artifacts"))?.id).toBe("vol-1");
		expect(await store.resolveByName("missing")).toBeUndefined();
	});

	test("ensureActive returns an already-active volume", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire({ status: "active" })] },
		}));
		expect((await makeVolumeStore().ensureActive("h3-artifacts")).status).toBe("active");
	});

	test("ensureActive creates a missing volume then polls to active", async () => {
		let listCalls = 0;
		mock.override("GET", "/storage-volumes", () => {
			listCalls += 1;
			if (listCalls === 1) return { body: { storageVolumes: [] } };
			return { body: { storageVolumes: [volumeWire({ status: "active" })] } };
		});
		mock.override("POST", "/storage-volumes", () => ({
			status: 201,
			body: { storageVolume: volumeWire({ status: "creating" }) },
		}));
		const volume = await makeVolumeStore().ensureActive("h3-artifacts");
		expect(volume.status).toBe("active");
		expect(listCalls).toBeGreaterThanOrEqual(2);
	});

	test("ensureActive raises VolumeError with the statusMessage on error", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: {
				storageVolumes: [volumeWire({ status: "error", statusMessage: "quota exceeded" })],
			},
		}));
		await expect(makeVolumeStore().ensureActive("h3-artifacts")).rejects.toThrow("quota exceeded");
	});

	test("ensureActive is fatal for a deleting volume", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire({ status: "deleting" })] },
		}));
		await expect(makeVolumeStore().ensureActive("h3-artifacts")).rejects.toBeInstanceOf(
			VolumeError,
		);
	});

	test("ensureActive times out when the volume never activates", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire({ status: "creating" })] },
		}));
		await expect(makeVolumeStore().ensureActive("h3-artifacts")).rejects.toThrow(
			"did not become active",
		);
	});
});

describe("VolumeStore attachForLaunch", () => {
	test("returns the volume id when unattached", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire({ status: "active" })] },
		}));
		expect(await makeVolumeStore().attachForLaunch("h3-artifacts")).toBe("vol-1");
	});

	test("refuses a volume attached to another instance and carries attachedTo", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: {
				storageVolumes: [
					volumeWire({
						status: "active",
						attachedTo: [{ uuid: "other-instance", name: "x", status: "stopped" }],
					}),
				],
			},
		}));
		const err = await capture(makeVolumeStore().attachForLaunch("h3-artifacts"));
		expect(err).toBeInstanceOf(VolumeAttachedError);
		if (!(err instanceof VolumeAttachedError)) throw err;
		expect(err.attachedTo).toEqual(["other-instance"]);
	});

	test("allows the instance being relaunched", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: {
				storageVolumes: [
					volumeWire({
						status: "active",
						attachedTo: [{ uuid: "inst-1", name: "x", status: "running" }],
					}),
				],
			},
		}));
		expect(await makeVolumeStore().attachForLaunch("h3-artifacts", "inst-1")).toBe("vol-1");
	});

	test("refuses a volume with hidden attachments", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire({ status: "active", hiddenAttachedCount: 1 })] },
		}));
		await expect(makeVolumeStore().attachForLaunch("h3-artifacts")).rejects.toBeInstanceOf(
			VolumeAttachedError,
		);
	});
});

describe("VolumeStore delete", () => {
	test("removes the volume and clears the cache once it is gone", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire()] },
		}));
		const store = makeVolumeStore();
		await store.list();
		expect(db.getVolume("vol-1")).not.toBeNull();
		mock.override("GET", "/storage-volumes", () => ({ body: { storageVolumes: [] } }));
		await store.delete("vol-1");
		expect(db.getVolume("vol-1")).toBeNull();
		expect(
			mock.requests.some(
				(request) => request.method === "DELETE" && request.path === "/storage-volumes/vol-1",
			),
		).toBe(true);
	});

	test("maps 409 to VolumeAttachedError with attachedTo", async () => {
		mock.override("GET", "/storage-volumes", () => ({
			body: {
				storageVolumes: [
					volumeWire({
						status: "active",
						attachedTo: [{ uuid: "inst-1", name: "x", status: "running" }],
					}),
				],
			},
		}));
		mock.override("DELETE", "/storage-volumes/:id", () => ({
			status: 409,
			body: { message: "attached", code: "conflict" },
		}));
		const err = await capture(makeVolumeStore().delete("vol-1"));
		expect(err).toBeInstanceOf(VolumeAttachedError);
		if (!(err instanceof VolumeAttachedError)) throw err;
		expect(err.attachedTo).toEqual(["inst-1"]);
	});

	test("maps 403 to StoragePermissionError", async () => {
		mock.fail("DELETE", "/storage-volumes/:id", 403, { message: "forbidden", code: "forbidden" });
		await expect(makeVolumeStore().delete("vol-1")).rejects.toBeInstanceOf(
			StoragePermissionError,
		);
	});

	test("maps 409 to VolumeAttachedError with an empty list when the follow-up listing fails", async () => {
		mock.fail("DELETE", "/storage-volumes/:id", 409, { message: "attached", code: "conflict" });
		mock.fail("GET", "/storage-volumes", 503, { message: "upstream", code: "upstream_error" });
		const err = await capture(makeVolumeStore().delete("vol-1"));
		expect(err).toBeInstanceOf(VolumeAttachedError);
		if (!(err instanceof VolumeAttachedError)) throw err;
		expect(err.attachedTo).toEqual([]);
	});

	test("retries a transient 503 then succeeds", async () => {
		let calls = 0;
		mock.override("DELETE", "/storage-volumes/:id", () => {
			calls += 1;
			if (calls === 1) {
				return { status: 503, body: { message: "upstream", code: "upstream_error" } };
			}
			return { status: 200, body: { result: {} } };
		});
		mock.override("GET", "/storage-volumes", () => ({ body: { storageVolumes: [] } }));
		const store = makeVolumeStore({}, { maxAttempts: 3, sleep: async () => {} });
		await store.delete("vol-1");
		expect(calls).toBe(2);
	});

	test("surfaces a persistent 503 as VolumeError", async () => {
		mock.fail("DELETE", "/storage-volumes/:id", 503, { message: "upstream", code: "upstream_error" });
		const store = makeVolumeStore({}, { maxAttempts: 2, sleep: async () => {} });
		await expect(store.delete("vol-1")).rejects.toBeInstanceOf(VolumeError);
	});

	test("times out when the volume never disappears", async () => {
		mock.override("DELETE", "/storage-volumes/:id", () => ({ status: 200, body: { result: {} } }));
		mock.override("GET", "/storage-volumes", () => ({
			body: { storageVolumes: [volumeWire()] },
		}));
		await expect(makeVolumeStore().delete("vol-1")).rejects.toThrow("not deleted");
	});

	test("treats a 404 on delete as already gone", async () => {
		mock.fail("DELETE", "/storage-volumes/:id", 404, { message: "missing", code: "not_found" });
		await makeVolumeStore().delete("vol-1");
	});
});

describe("VolumeStore persistence", () => {
	test("volume state survives a store restart", async () => {
		mock.override("POST", "/storage-volumes", () => ({
			status: 201,
			body: { storageVolume: volumeWire() },
		}));
		await makeVolumeStore().create("h3-artifacts");
		db.close();
		db = Store.open(dbPath);
		expect(db.getVolumeByName("h3-artifacts")?.id).toBe("vol-1");
	});
});
