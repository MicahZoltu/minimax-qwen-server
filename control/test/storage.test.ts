import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import type { MassedHttpDeps } from "../src/massed/http.ts";
import type { CommandRunner, CommandSpec } from "../src/remote/ssh.ts";
import {
	ArtifactFetchError,
	ArtifactRegistry,
	type ArtifactDownloader,
	createArtifactSources,
} from "../src/storage/artifacts.ts";
import {
	MassedVolumeStore,
	StoragePermissionError,
	VolumeAttachedError,
	VolumeConflictError,
	VolumeError,
	type VolumeStoreOptions,
} from "../src/storage/volumes.ts";
import type { ArtifactSourceName, ArtifactsSettings, ExecResult } from "../src/types.ts";
import { MockMassed } from "./mock-massed.ts";

let mock: MockMassed;
let db: Store;
let dir: string;
let dbPath: string;
let clock: number;

const CONTROL_ORIGIN = "https://control.example";
const HF_ORIGIN = "https://hf.example";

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
	mock.stop();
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
		{ baseUrl: mock.url, token: "user-uuid.api-key" },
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
		{ random: () => 1, sleep: async () => {}, maxAttempts: 1, ...deps },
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
		expect((err as VolumeAttachedError).attachedTo).toEqual(["other-instance"]);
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
		expect((err as VolumeAttachedError).attachedTo).toEqual(["inst-1"]);
	});

	test("maps 403 to StoragePermissionError", async () => {
		mock.fail("DELETE", "/storage-volumes/:id", 403, { message: "forbidden", code: "forbidden" });
		await expect(makeVolumeStore().delete("vol-1")).rejects.toBeInstanceOf(
			StoragePermissionError,
		);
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

class FakeExec implements CommandRunner {
	readonly calls: string[][] = [];

	async run(spec: CommandSpec): Promise<ExecResult> {
		this.calls.push(spec.argv);
		return { code: 0, stdout: "", stderr: "" };
	}
}

class FailingExec implements CommandRunner {
	async run(): Promise<ExecResult> {
		return { code: 1, stdout: "", stderr: "boom" };
	}
}

class FakeDownloader implements ArtifactDownloader {
	readonly calls: Array<{ url: string; dest: string; headers: Record<string, string> }> = [];

	async download(
		url: string,
		dest: string,
		headers: Record<string, string> = {},
	): Promise<void> {
		this.calls.push({ url, dest, headers });
	}
}

function artifactSettings(source: ArtifactSourceName = "massed-persistent"): ArtifactsSettings {
	return { models: { source }, image: { source }, cases: { source } };
}

function makeSources(
	settings: ArtifactsSettings,
	runner: CommandRunner,
	downloader: ArtifactDownloader,
	token: string | null = null,
): ArtifactRegistry {
	return createArtifactSources(settings, {
		persistentMount: "/persistent",
		volumeName: "h3-artifacts",
		controlServerBaseUrl: CONTROL_ORIGIN,
		hfBaseUrl: HF_ORIGIN,
		hfToken: token,
		runner,
		downloader,
	});
}

describe("ArtifactRegistry selection", () => {
	test("selects a source per artifact kind from config", () => {
		const registry = makeSources(
			{
				models: { source: "hf-download" },
				image: { source: "registry" },
				cases: { source: "massed-persistent" },
			},
			new FakeExec(),
			new FakeDownloader(),
		);
		expect(registry.sourceFor("models").name).toBe("hf-download");
		expect(registry.sourceFor("image").name).toBe("registry");
		expect(registry.sourceFor("cases").name).toBe("massed-persistent");
	});

	test("canServe reflects the selected source capability", () => {
		const registry = makeSources(
			{
				models: { source: "registry" },
				image: { source: "registry" },
				cases: { source: "hf-download" },
			},
			new FakeExec(),
			new FakeDownloader(),
		);
		expect(registry.canServe("image")).toBe(true);
		expect(registry.canServe("models")).toBe(false);
		expect(registry.canServe("cases")).toBe(false);
	});
});

describe("massed-persistent artifact source", () => {
	test("fetches a model whole-file and extracts the tarball", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await registry.fetch("models", { archive: "h3.tar" }, "/work/models");
		expect(exec.calls[0]).toEqual([
			"rsync",
			"--whole-file",
			"--archive",
			"/persistent/h3-artifacts/models/h3.tar",
			"/work/models",
		]);
		expect(exec.calls[1]).toEqual([
			"tar",
			"-C",
			"/work/models",
			"-xf",
			"/work/models/h3.tar",
		]);
	});

	test("loads the image tarball with docker load", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await registry.fetch("image", { archive: "sglang.tar" }, "/work/images");
		expect(exec.calls).toEqual([
			["docker", "load", "-i", "/persistent/h3-artifacts/images/sglang.tar"],
		]);
	});

	test("copies cases from the volume", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await registry.fetch("cases", {}, "/work/cases");
		expect(exec.calls[0]).toEqual([
			"rsync",
			"--whole-file",
			"--archive",
			"/persistent/h3-artifacts/cases/",
			"/work/cases/",
		]);
	});

	test("surfaces a failing command as ArtifactFetchError", async () => {
		const registry = makeSources(artifactSettings(), new FailingExec(), new FakeDownloader());
		await expect(registry.fetch("image", { archive: "x.tar" }, "/work/images")).rejects.toBeInstanceOf(
			ArtifactFetchError,
		);
	});

	test("rejects a traversal model archive before running any command", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await expect(
			registry.fetch("models", { archive: "../../etc/passwd" }, "/work/models"),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(exec.calls).toHaveLength(0);
	});

	test("rejects an absolute image archive", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await expect(
			registry.fetch("image", { archive: "/etc/passwd" }, "/work/images"),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(exec.calls).toHaveLength(0);
	});

	test("rejects an id-derived name containing a path separator", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings(), exec, new FakeDownloader());
		await expect(
			registry.fetch("models", { id: "nested/model" }, "/work/models"),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(exec.calls).toHaveLength(0);
	});
});

describe("control-server artifact source", () => {
	test("downloads and extracts a model", async () => {
		const exec = new FakeExec();
		const downloader = new FakeDownloader();
		const registry = makeSources(artifactSettings("control-server"), exec, downloader);
		await registry.fetch("models", { archive: "h3.tar" }, "/work/models");
		expect(downloader.calls[0]?.url).toBe(`${CONTROL_ORIGIN}/artifacts/models/h3.tar`);
		expect(downloader.calls[0]?.dest).toBe("/work/models/h3.tar");
		expect(exec.calls[0]).toEqual(["tar", "-C", "/work/models", "-xf", "/work/models/h3.tar"]);
	});

	test("downloads an image and docker loads it", async () => {
		const exec = new FakeExec();
		const downloader = new FakeDownloader();
		const registry = makeSources(artifactSettings("control-server"), exec, downloader);
		await registry.fetch("image", { archive: "sglang.tar" }, "/work/images");
		expect(downloader.calls[0]?.url).toBe(`${CONTROL_ORIGIN}/artifacts/image/sglang.tar`);
		expect(exec.calls[0]).toEqual(["docker", "load", "-i", "/work/images/sglang.tar"]);
	});

	test("rejects a nested archive and does not download", async () => {
		const downloader = new FakeDownloader();
		const registry = makeSources(artifactSettings("control-server"), new FakeExec(), downloader);
		await expect(
			registry.fetch("models", { archive: "sub/h3.tar" }, "/work/models"),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(downloader.calls).toHaveLength(0);
	});
});

describe("registry artifact source", () => {
	test("pulls the image", async () => {
		const exec = new FakeExec();
		const registry = makeSources(artifactSettings("registry"), exec, new FakeDownloader());
		await registry.fetch("image", { imageRef: "ghcr.io/example/runtime:tag" }, "/work/images");
		expect(exec.calls).toEqual([["docker", "pull", "ghcr.io/example/runtime:tag"]]);
	});

	test("refuses to serve a model", async () => {
		const registry = makeSources(artifactSettings("registry"), new FakeExec(), new FakeDownloader());
		await expect(registry.fetch("models", {}, "/work/models")).rejects.toBeInstanceOf(
			ArtifactFetchError,
		);
	});
});

describe("hf-download artifact source", () => {
	test("fetches a model with a bearer token", async () => {
		const downloader = new FakeDownloader();
		const registry = makeSources(
			artifactSettings("hf-download"),
			new FakeExec(),
			downloader,
			"hf-secret-token",
		);
		await registry.fetch(
			"models",
			{ repo: "MiniMaxAI/H3", filename: "model.safetensors" },
			"/work/models",
		);
		expect(downloader.calls[0]?.url).toBe(`${HF_ORIGIN}/MiniMaxAI/H3/resolve/main/model.safetensors`);
		expect(downloader.calls[0]?.headers.authorization).toBe("Bearer hf-secret-token");
		expect(downloader.calls[0]?.dest).toBe("/work/models/model.safetensors");
	});

	test("rejects a traversal filename and does not download", async () => {
		const downloader = new FakeDownloader();
		const registry = makeSources(
			artifactSettings("hf-download"),
			new FakeExec(),
			downloader,
			"hf-secret-token",
		);
		await expect(
			registry.fetch(
				"models",
				{ repo: "MiniMaxAI/H3", filename: "../secrets" },
				"/work/models",
			),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(downloader.calls).toHaveLength(0);
	});

	test("rejects a filename with a backslash separator", async () => {
		const downloader = new FakeDownloader();
		const registry = makeSources(
			artifactSettings("hf-download"),
			new FakeExec(),
			downloader,
			"hf-secret-token",
		);
		await expect(
			registry.fetch(
				"models",
				{ repo: "MiniMaxAI/H3", filename: "..\\secrets" },
				"/work/models",
			),
		).rejects.toBeInstanceOf(ArtifactFetchError);
		expect(downloader.calls).toHaveLength(0);
	});

	test("refuses to serve an image", async () => {
		const registry = makeSources(
			artifactSettings("hf-download"),
			new FakeExec(),
			new FakeDownloader(),
		);
		await expect(registry.fetch("image", {}, "/work/images")).rejects.toBeInstanceOf(
			ArtifactFetchError,
		);
	});
});
