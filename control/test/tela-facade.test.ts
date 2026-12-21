import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hashToken } from "../src/auth.ts";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { Logger } from "../src/logger.ts";
import { createWatchdog, storeActivity, TeardownGate } from "../src/provisioner/watchdog.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { COOKIE_NAME } from "../src/router.ts";
import { handleTelaRequest, isTelaPath } from "../src/routes/tela.ts";
import {
	immediateSleep,
	jsonRecord,
	makeConstants,
	makeContext,
	makeInstanceRecord,
	requireArray,
	requireNumber,
	requireRecord,
	requireString,
	type Harness,
} from "./fakes.ts";

const SECRET = "tela-facade-secret";
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const PNG_URI = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
const JPEG_URI = `data:image/jpeg;base64,${Buffer.from([255, 216, 255]).toString("base64")}`;
const INPUTS_ROOT = "/tmp/control-test/inputs";

let store: Store;
let harness: Harness;
let context: AppContext;
let ownerId: number;
let otherId: number;

function telaRequest(path: string, init: RequestInit = {}): Request {
	return new Request(`https://control.example/tela${path}`, init);
}

function authed(path: string, init: RequestInit = {}): Request {
	return withSecret(SECRET, path, init);
}

function withSecret(secret: string, path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("authorization", `Bearer ${secret}`);
	return telaRequest(path, { ...init, headers });
}

function videoBody(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		prompt: "a fox in snow",
		width: 1280,
		height: 704,
		frames: 121,
		steps: 30,
		seed: 7,
		...overrides,
	});
}

function postVideo(body: string = videoBody()): Request {
	return authed("/v1/videos", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	});
}

async function createVideo(request: Request = postVideo()): Promise<string> {
	const res = await handleTelaRequest(request, context);
	const body = await jsonRecord(res);
	return requireString(body.id, "video id");
}

function recordedOutput(jobId: string): string {
	const job = store.getJob(jobId);
	if (job === null) throw new Error("job not found");
	const localPath = `/tmp/control-test/outputs/${jobId}.mp4`;
	const output = store.upsertOutput({
		jobId,
		ownerUserId: job.ownerUserId,
		model: "tela",
		filename: `${jobId}.mp4`,
		mime: "video/mp4",
		sizeBytes: 8,
		state: "available",
		localPath,
		createdAt: "2026-01-01T00:00:00.000Z",
	});
	harness.files.files.set(localPath, new TextEncoder().encode("mp4bytes"));
	context.queue.setStatus(jobId, "completed", {
		outputId: output.id,
		finishedAt: "2026-01-01T00:10:00.000Z",
	});
	return localPath;
}

function expectCors(res: Response): void {
	expect(res.headers.get("access-control-allow-origin")).toBe("*");
	expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
	expect(res.headers.get("access-control-max-age")).not.toBeNull();
}

beforeEach(async () => {
	store = Store.open(":memory:");
	harness = makeContext(store);
	context = harness.context;
	const owner = await context.auth.createUser("alice", "pw-alice");
	ownerId = owner.id;
	store.setTelaSecret(ownerId, hashToken(SECRET));
	otherId = store.createUser({ username: "bob", passwordHash: "h" }).id;
	store.setTelaSecret(otherId, hashToken("bob-secret"));
	harness.provisioner.record = makeInstanceRecord();
	registerRoutes(context.router);
});

afterEach(() => {
	store.close();
});

describe("facade envelope", () => {
	test("answers a CORS preflight without a bearer secret", async () => {
		const res = await handleTelaRequest(
			telaRequest("/v1/videos", {
				method: "OPTIONS",
				headers: {
					origin: "https://ui.example",
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization",
				},
			}),
			context,
		);
		expect(res.status).toBe(200);
		expectCors(res);
		expect(res.headers.get("access-control-allow-methods")).toContain("POST");
	});

	test("rejects a missing or unknown bearer secret with the error envelope", async () => {
		for (const request of [telaRequest("/health"), withSecret("wrong-secret", "/health")]) {
			const res = await handleTelaRequest(request, context);
			expect(res.status).toBe(401);
			expectCors(res);
			const error = requireRecord((await jsonRecord(res)).error, "error");
			expect(requireString(error.message, "message").length).toBeGreaterThan(0);
			expect(requireString(error.type, "type").length).toBeGreaterThan(0);
			expect(error.param).toBeNull();
			expect(requireString(error.code, "code").length).toBeGreaterThan(0);
		}
	});

	test("answers 404 with CORS for unknown routes and never redirects", async () => {
		for (const [method, path] of [
			["GET", "/v1/capabilities"],
			["GET", "/v1/videos/unknown/content"],
			["POST", "/v1/images/generations"],
			["GET", "/nope"],
		] as const) {
			const res = await handleTelaRequest(authed(path, { method }), context);
			expect(res.status).toBe(404);
			expect(res.headers.get("location")).toBeNull();
			expectCors(res);
			const error = requireRecord((await jsonRecord(res)).error, "error");
			expect(error.code).toBe("not_found");
		}
	});

	test("keeps the wildcard origin off the session router", async () => {
		const res = await context.router.handle(
			new Request("https://control.example/api/queue", {
				headers: { cookie: `${COOKIE_NAME}=unauthenticated` },
			}),
		);
		expect(res.status).toBe(401);
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	test("claims only the /tela prefix", () => {
		expect(isTelaPath("/tela")).toBe(true);
		expect(isTelaPath("/tela/health")).toBe(true);
		expect(isTelaPath("/telaish/health")).toBe(false);
		expect(isTelaPath("/api/queue")).toBe(false);
	});
});

describe("health", () => {
	test("reports ok with the engine identity fields when the engine is up", async () => {
		const res = await handleTelaRequest(authed("/health"), context);
		expect(res.status).toBe(200);
		expectCors(res);
		const body = await jsonRecord(res);
		expect(body.status).toBe("ok");
		expect(body.ready).toBe(true);
		expect(body.abi_version).toBe(3);
		expect(body.jobs_queued).toBe(0);
		expect(requireRecord(body.residency, "residency")).toEqual({ model: "ref2va" });
	});

	test("reports loading while an instance is coming up and drains when it is not admitting", async () => {
		harness.provisioner.record = makeInstanceRecord({ status: "booting" });
		const booting = await jsonRecord(await handleTelaRequest(authed("/health"), context));
		expect(booting.status).toBe("loading");
		expect(booting.ready).toBe(false);
		expect(harness.engine.calls).toBe(0);

		harness.provisioner.record = makeInstanceRecord({ status: "tearing-down" });
		const draining = await jsonRecord(await handleTelaRequest(authed("/health"), context));
		expect(draining.status).toBe("draining");
		expect(draining.ready).toBe(false);

		harness.provisioner.record = null;
		const absent = await jsonRecord(await handleTelaRequest(authed("/health"), context));
		expect(absent.status).toBe("draining");
	});

	test("counts queued jobs and stays loading when the engine probe fails", async () => {
		harness.engine.healthResult = null;
		await createVideo();
		const body = await jsonRecord(await handleTelaRequest(authed("/health"), context));
		expect(body.status).toBe("loading");
		expect(body.ready).toBe(false);
		expect(body.abi_version).toBe(0);
		expect(body.jobs_queued).toBe(1);
		expect(requireRecord(body.residency, "residency")).toEqual({});
	});
});

describe("video submission", () => {
	test("creates a queued job and stages its data URIs outside the database", async () => {
		const res = await handleTelaRequest(
			postVideo(videoBody({ first_frame: PNG_URI, refs: [JPEG_URI, PNG_URI] })),
			context,
		);
		expect(res.status).toBe(202);
		expectCors(res);
		const body = await jsonRecord(res);
		const id = requireString(body.id, "video id");
		expect(id).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
		expect(body.status).toBe("queued");
		expect(body.progress).toBe(0);
		expect(body.frames).toBe(121);
		expect(requireNumber(body.created_at, "created_at")).toBeGreaterThan(0);
		expect(body.completed_at).toBeNull();
		expect(body.error).toBeNull();

		const job = store.getJob(id);
		expect(job?.ownerUserId).toBe(ownerId);
		expect(JSON.stringify(job?.params)).not.toContain("base64");
		const request = requireRecord(job?.params.request, "params.request");
		expect(request.first_frame).toBe("tela-staged:0");
		expect(request.refs).toEqual(["tela-staged:1", "tela-staged:2"]);
		expect(request.prompt).toBe("a fox in snow");
		expect(request.seed).toBe(7);

		const inputs = requireArray(job?.params.inputs, "params.inputs");
		expect(inputs).toHaveLength(3);
		const first = requireRecord(inputs[0], "inputs[0]");
		const path = requireString(first.path, "inputs[0].path");
		expect(path.startsWith(`${INPUTS_ROOT}/`)).toBe(true);
		expect(path.endsWith("/0.png")).toBe(true);
		expect(first.mime).toBe("image/png");
		expect(first.bytes).toBe(PNG_BYTES.byteLength);
		expect(harness.files.files.get(path)).toEqual(PNG_BYTES);
		expect(requireString(first.sha256, "sha256")).toHaveLength(64);

		expect(harness.dispatcher.pumps).toBe(1);
		expect(harness.watchdog.touches).toEqual([{ userId: ownerId, kind: "submit" }]);
		expect(harness.sse.bufferedCount).toBeGreaterThan(0);
	});

	test("rejects malformed bodies without creating a job or writing inputs", async () => {
		const cases: Array<[string, string | null]> = [
			["not json", null],
			[JSON.stringify(["a"]), null],
			[videoBody({ prompt: "  " }), "prompt"],
			[videoBody({ frames: 0 }), "frames"],
			[videoBody({ width: 12.5 }), "width"],
			[videoBody({ seed: "abc" }), "seed"],
			[videoBody({ first_frame: "not-a-data-uri" }), "first_frame"],
			[videoBody({ refs: "data:image/png;base64,AAAA" }), "refs"],
			[videoBody({ refs: ["data:image/tiff;base64,AAAA"] }), "refs[0]"],
			[videoBody({ first_frame: "data:image/png,AAAA" }), "first_frame"],
			[videoBody({ first_frame: "data:image/png;base64,***" }), "first_frame"],
		];
		for (const [body, param] of cases) {
			const res = await handleTelaRequest(postVideo(body), context);
			expect(res.status).toBe(400);
			expectCors(res);
			const error = requireRecord((await jsonRecord(res)).error, "error");
			expect(error.code).toBe("invalid_request");
			expect(error.param).toBe(param);
		}
		expect(store.listJobs()).toHaveLength(0);
		expect(harness.files.files.size).toBe(0);
	});

	test("refuses a body over the size cap and a full queue", async () => {
		const oversized = authed("/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": String(300 * 1024 * 1024) },
			body: "{}",
		});
		const tooLarge = await handleTelaRequest(oversized, context);
		expect(tooLarge.status).toBe(413);
		expectCors(tooLarge);
		expect(requireRecord((await jsonRecord(tooLarge)).error, "error").code).toBe("request_too_large");

		const full = makeContext(store, { constants: makeConstants({ queue: { maxDepth: 0, defaultTimeoutSec: 3600, maxAttempts: 5 } }) });
		const rejected = await handleTelaRequest(postVideo(), full.context);
		expect(rejected.status).toBe(429);
		expectCors(rejected);
		expect(store.listJobs()).toHaveLength(0);
	});

	test("discards the staging directory when a write fails", async () => {
		harness.files.writeFailure = "disk full";
		const res = await handleTelaRequest(postVideo(videoBody({ first_frame: PNG_URI })), context);
		expect(res.status).toBe(500);
		expectCors(res);
		expect(harness.files.removedTrees).toHaveLength(1);
		expect(requireString(harness.files.removedTrees[0], "removed tree").startsWith(`${INPUTS_ROOT}/`)).toBe(true);
		expect(store.listJobs()).toHaveLength(0);
	});
});

describe("video status", () => {
	test("maps job states onto Tela statuses with integer progress", async () => {
		const id = await createVideo();
		context.queue.setStatus(id, "running");
		harness.dispatcher.progressByJob.set(id, 42.4);
		const running = await jsonRecord(await handleTelaRequest(authed(`/v1/videos/${id}`), context));
		expect(running.status).toBe("in_progress");
		expect(running.progress).toBe(42);
		expect(running.error).toBeNull();

		harness.dispatcher.progressByJob.set(id, 140);
		const clamped = await jsonRecord(await handleTelaRequest(authed(`/v1/videos/${id}`), context));
		expect(clamped.progress).toBe(100);

		context.queue.setStatus(id, "failed", { error: "out of memory", finishedAt: "2026-01-01T00:10:00.000Z" });
		const failed = await jsonRecord(await handleTelaRequest(authed(`/v1/videos/${id}`), context));
		expect(failed.status).toBe("failed");
		expect(failed.progress).toBe(0);
		expect(requireRecord(failed.error, "error").message).toBe("out of memory");
		expect(requireNumber(failed.completed_at, "completed_at")).toBeGreaterThan(0);

		context.queue.setStatus(id, "cancelled", { error: null });
		const cancelled = await jsonRecord(await handleTelaRequest(authed(`/v1/videos/${id}`), context));
		expect(cancelled.status).toBe("failed");
		expect(requireRecord(cancelled.error, "error").message).toBe("cancelled");
	});

	test("scopes videos to their owner", async () => {
		const id = await createVideo();
		for (const [method, path] of [
			["GET", `/v1/videos/${id}`],
			["GET", `/v1/videos/${id}/content`],
			["DELETE", `/v1/videos/${id}`],
		] as const) {
			const res = await handleTelaRequest(withSecret("bob-secret", path, { method }), context);
			expect(res.status).toBe(404);
			expectCors(res);
		}
		expect(store.getJob(id)?.status).toBe("queued");
	});

	test("deletes a job by cancelling it", async () => {
		const id = await createVideo();
		const res = await handleTelaRequest(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(res.status).toBe(200);
		expectCors(res);
		expect((await jsonRecord(res)).status).toBe("failed");
		expect(store.getJob(id)?.status).toBe("cancelled");

		const missing = await handleTelaRequest(authed("/v1/videos/nope", { method: "DELETE" }), context);
		expect(missing.status).toBe(404);
	});

	test("discards staged inputs once the job reaches a final state", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		const job = store.getJob(id);
		const inputs = requireArray(job?.params.inputs, "params.inputs");
		const path = requireString(requireRecord(inputs[0], "inputs[0]").path, "path");
		expect(harness.files.files.has(path)).toBe(true);

		await handleTelaRequest(authed(`/v1/videos/${id}`), context);
		expect(harness.files.files.has(path)).toBe(true);

		store.updateJob(id, { status: "failed", error: "boom" });
		await handleTelaRequest(authed(`/v1/videos/${id}`), context);
		expect(harness.files.files.has(path)).toBe(false);
		expect(harness.files.removedTrees).toEqual([path.slice(0, path.lastIndexOf("/"))]);
	});
});

describe("video content", () => {
	test("answers 409 until the output is collected, then streams the mp4", async () => {
		const id = await createVideo();
		const queued = await handleTelaRequest(authed(`/v1/videos/${id}/content`), context);
		expect(queued.status).toBe(409);
		expectCors(queued);
		expect(requireRecord((await jsonRecord(queued)).error, "error").code).toBe("video_not_ready");

		context.queue.setStatus(id, "running");
		const running = await handleTelaRequest(authed(`/v1/videos/${id}/content`), context);
		expect(running.status).toBe(409);

		recordedOutput(id);
		const res = await handleTelaRequest(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(200);
		expectCors(res);
		expect(res.headers.get("content-type")).toBe("video/mp4");
		expect(res.headers.get("content-length")).toBe("8");
		expect(await res.text()).toBe("mp4bytes");
		expect(harness.watchdog.touches).toContainEqual({ userId: ownerId, kind: "output-view" });
	});

	test("answers 400 with the video_failed code when the job failed", async () => {
		const id = await createVideo();
		store.updateJob(id, { status: "failed", error: "renderer crashed" });
		const res = await handleTelaRequest(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(400);
		expectCors(res);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.code).toBe("video_failed");
		expect(error.message).toBe("renderer crashed");
	});

	test("answers 400 when the collected file is missing", async () => {
		const id = await createVideo();
		const path = recordedOutput(id);
		harness.files.files.delete(path);
		const res = await handleTelaRequest(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(400);
		expect(requireRecord((await jsonRecord(res)).error, "error").code).toBe("video_failed");
	});
});

describe("watchdog activity", () => {
	test("a facade submission keeps the instance inside its idle window", async () => {
		const now = Date.now();
		const provisioner = harness.provisioner;
		provisioner.record = makeInstanceRecord({
			launchedAt: new Date(now - 2 * 3_600_000).toISOString(),
			readyAt: new Date(now - 2 * 3_600_000).toISOString(),
		});
		const watchdog = createWatchdog({
			queue: new DbQueueStore(store),
			activity: storeActivity(store),
			hub: harness.sse,
			provisioner,
			constants: makeConstants(),
			gate: new TeardownGate(),
			ssh: null,
			logger: new Logger("error", () => {}),
			clock: () => now,
			sleep: immediateSleep,
		});
		const facade = makeContext(store, { watchdog });
		expect(watchdog.evaluate(now).action).toBe("teardown");

		const created = await handleTelaRequest(postVideo(), facade.context);
		const id = requireString((await jsonRecord(created)).id, "video id");
		store.updateJob(id, { status: "cancelled" });
		expect(store.recentActivity(1)[0]?.kind).toBe("submit");
		expect(watchdog.evaluate(now + 1_000).action).toBe("none");
	});
});
