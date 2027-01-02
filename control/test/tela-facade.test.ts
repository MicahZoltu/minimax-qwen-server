import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hashToken } from "../src/auth.ts";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { Logger } from "../src/logger.ts";
import { engineExcerptDeadline } from "../src/models/support.ts";
import { TelaAdapter } from "../src/models/tela.ts";
import { createWatchdog, storeActivity, TeardownGate } from "../src/provisioner/watchdog.ts";
import { DbQueueStore } from "../src/queue/store.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { createTelaFacade, isTelaPath, type TelaFacade } from "../src/routes/tela.ts";
import {
	MAX_MEDIA_BYTES,
	MAX_RETAINED_OUTPUT_BYTES,
	MAX_STAGED_INPUT_BYTES,
	MAX_TELA_BODY_BYTES,
	MAX_TELA_REQUEST_PARAMS_BYTES,
	TELA_SUBMISSION_LIMIT,
	TELA_SUBMISSION_WINDOW_MS,
} from "../src/constants.ts";
import { MAX_STAGED_INPUTS } from "../src/tela-request.ts";
import {
	enqueueJob,
	grantSession,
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
import { MockTela } from "./mock-tela.ts";

const SECRET = "tela-facade-secret";
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const PNG_URI = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
const JPEG_URI = `data:image/jpeg;base64,${Buffer.from([255, 216, 255]).toString("base64")}`;
const WAV_BYTES = new TextEncoder().encode("RIFF....WAVE");
const WAV_URI = `data:audio/wav;base64,${Buffer.from(WAV_BYTES).toString("base64")}`;
const INPUTS_ROOT = "/tmp/control-test/inputs";

let store: Store;
let harness: Harness;
let context: AppContext;
let facade: TelaFacade;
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

// A request body that stays open until the test releases it, so a body read can be held in flight without a timer.
function slowVideoRequest(secret: string = SECRET): { request: Request; finish: (body: string) => void } {
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(candidate) {
			controller = candidate;
		},
	});
	const request = withSecret(secret, "/v1/videos", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: stream,
	});
	return {
		request,
		finish(body: string) {
			if (controller === null) throw new Error("the body stream was never opened");
			controller.enqueue(new TextEncoder().encode(body));
			controller.close();
		},
	};
}

// A request whose body reports whether it was cancelled, so a refusal can be shown to stop the stream rather than drain it.
function cancelProbe(
	secret: string,
	path: string,
	init: RequestInit = {},
): { request: Request; cancelled: () => boolean } {
	let cancelled = false;
	const request = withSecret(secret, path, {
		...init,
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(16));
			},
			cancel() {
				cancelled = true;
			},
		}),
	});
	return { request, cancelled: () => cancelled };
}

function postVideo(body: string = videoBody()): Request {
	return authed("/v1/videos", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	});
}

function carolRequest(): Request {
	return withSecret("carol-secret", "/v1/videos", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: videoBody(),
	});
}

// The session queue route enqueues the same job type as the façade, so this is the request a member sends from the Queue tab.
function queueRequest(request: Record<string, unknown> = { prompt: "a fox in snow" }): Request {
	const headers = new Headers();
	headers.set("cookie", `${COOKIE_NAME}=owner-session`);
	headers.set(CSRF_HEADER, "1");
	headers.set("content-type", "application/json");
	return new Request("https://control.example/api/queue", {
		method: "POST",
		headers,
		body: JSON.stringify({ model: "tela", kind: "video", params: { request } }),
	});
}

async function createVideo(request: Request = postVideo()): Promise<string> {
	const res = await facade.handle(request, context);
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
	context.queue.settle(jobId, "completed", {
		outputId: output.id,
		finishedAt: "2026-01-01T00:10:00.000Z",
	});
	return localPath;
}

function sessionRequest(path: string): Request {
	const headers = new Headers();
	headers.set("cookie", `${COOKIE_NAME}=owner-session`);
	return new Request(`https://control.example${path}`, { headers });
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
	harness.accounts.setTelaSecret(ownerId, hashToken(SECRET));
	otherId = harness.accounts.createUser({ username: "bob", passwordHash: "h" }).id;
	harness.accounts.setTelaSecret(otherId, hashToken("bob-secret"));
	harness.provisioner.record = makeInstanceRecord();
	facade = createTelaFacade();
	registerRoutes(context.router);
});

afterEach(() => {
	store.close();
});

describe("façade envelope", () => {
	test("answers a CORS preflight without a bearer secret", async () => {
		const res = await facade.handle(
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
			const res = await facade.handle(request, context);
			expect(res.status).toBe(401);
			expectCors(res);
			const error = requireRecord((await jsonRecord(res)).error, "error");
			expect(requireString(error.message, "message").length).toBeGreaterThan(0);
			expect(requireString(error.type, "type").length).toBeGreaterThan(0);
			expect(error.param).toBeNull();
			expect(requireString(error.code, "code").length).toBeGreaterThan(0);
		}
	});

	test("refuses a bearer whose account is flagged must-change-password", async () => {
		harness.accounts.updateUser(ownerId, { mustChangePassword: true });

		const health = await facade.handle(authed("/health"), context);
		expect(health.status).toBe(403);
		expectCors(health);
		expect(requireRecord((await jsonRecord(health)).error, "error").code).toBe("password_change_required");

		const submit = await facade.handle(postVideo(), context);
		expect(submit.status).toBe(403);
		expect(store.listJobs()).toHaveLength(0);
		expect(harness.files.files.size).toBe(0);
	});

	test("cancels the body of a request it refuses before reading it", async () => {
		const refused = cancelProbe("wrong-secret", "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect((await facade.handle(refused.request, context)).status).toBe(401);
		expect(refused.cancelled()).toBe(true);
		const unknown = cancelProbe(SECRET, "/nope", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect((await facade.handle(unknown.request, context)).status).toBe(404);
		expect(unknown.cancelled()).toBe(true);
		// The path resolves outside the /tela prefix before any route lookup, which is the façade's other not-found exit.
		const outside = cancelProbe(SECRET, "/../nope", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect((await facade.handle(outside.request, context)).status).toBe(404);
		expect(outside.cancelled()).toBe(true);
		harness.accounts.updateUser(ownerId, { mustChangePassword: true });
		const gated = cancelProbe(SECRET, "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect((await facade.handle(gated.request, context)).status).toBe(403);
		expect(gated.cancelled()).toBe(true);
	});

	test("cancels the body of a request the thrown-handler 500 answers", async () => {
		// A queue depth read that throws stands in for a handler failing after routing, which is the state the façade's catch answers over with the body still open.
		context.queue.depth = () => {
			throw new Error("queue store unavailable");
		};
		const thrown = cancelProbe(SECRET, "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const res = await facade.handle(thrown.request, context);
		expect(res.status).toBe(500);
		expectCors(res);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.type).toBe("server_error");
		expect(error.code).toBe("internal_error");
		expect(thrown.cancelled()).toBe(true);
	});

	test("cancels the body a preflight and a route that reads none never read", async () => {
		const preflight = cancelProbe(SECRET, "/v1/videos", { method: "OPTIONS" });
		expect((await facade.handle(preflight.request, context)).status).toBe(200);
		expect(preflight.cancelled()).toBe(true);
		// The health route answers from control-plane state, so its response is the one that would otherwise leave the body the client sent open.
		const health = cancelProbe(SECRET, "/health");
		const res = await facade.handle(health.request, context);
		expect(res.status).toBe(200);
		expect(health.cancelled()).toBe(true);
	});

	test("answers 404 with CORS for unknown routes and never redirects", async () => {
		for (const [method, path] of [
			["GET", "/v1/capabilities"],
			["GET", "/v1/videos/unknown/content"],
			["GET", "/v1/videos/%zz"],
			["POST", "/v1/images/generations"],
			["GET", "/nope"],
		] as const) {
			const res = await facade.handle(authed(path, { method }), context);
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
		const res = await facade.handle(authed("/health"), context);
		expect(res.status).toBe(200);
		expectCors(res);
		const body = await jsonRecord(res);
		expect(body.status).toBe("ok");
		expect(body.ready).toBe(true);
		expect(body.abi_version).toBe(3);
		expect(body.jobs_queued).toBe(0);
		expect(requireRecord(body.residency, "residency")).toEqual({ model: "ref2va" });
	});

	test("reports ok in every instance state, because the queue takes the submission in each", async () => {
		for (const status of ["absent", "launching", "booting", "tearing-down", "terminated", "error"] as const) {
			harness.provisioner.record = status === "absent" ? null : makeInstanceRecord({ status });
			const body = await jsonRecord(await facade.handle(authed("/health"), context));
			expect(body.status).toBe("ok");
			expect(body.ready).toBe(true);
			expect(body.abi_version).toBe(0);
			expect(requireRecord(body.residency, "residency")).toEqual({});
			expect(Number.isFinite(requireNumber(body.jobs_queued, "jobs_queued"))).toBe(true);
		}
		// The engine probe is a round trip to the instance, so no state without a ready instance pays for one.
		expect(harness.engine.calls).toBe(0);
	});

	test("counts queued jobs and stays ok when the engine probe fails", async () => {
		harness.engine.healthResult = null;
		await createVideo();
		const body = await jsonRecord(await facade.handle(authed("/health"), context));
		expect(body.status).toBe("ok");
		expect(body.ready).toBe(true);
		expect(body.abi_version).toBe(0);
		expect(body.jobs_queued).toBe(1);
		// The count is the caller's own queued work, so another bearer holder learns nothing about this job.
		const other = await jsonRecord(await facade.handle(withSecret("bob-secret", "/health"), context));
		expect(other.jobs_queued).toBe(0);
		expect(requireRecord(body.residency, "residency")).toEqual({});
	});

	test("reports draining while the queue is at its depth cap, the one state that refuses a submission", async () => {
		const full = makeContext(store, { accounts: harness.accounts, constants: makeConstants({ queue: { maxDepth: 1, defaultTimeoutSec: 3600, maxAttempts: 5 } }) });
		enqueueJob(store, otherId);
		const res = await facade.handle(authed("/health"), full.context);
		expect(res.status).toBe(200);
		const body = await jsonRecord(res);
		expect(body.status).toBe("draining");
		expect(body.ready).toBe(false);
		expect(body.jobs_queued).toBe(0);
		expect(Number.isInteger(requireNumber(body.abi_version, "abi_version"))).toBe(true);
		// The same cap is what refuses the submission, so the word and the refusal cannot disagree.
		const rejected = await facade.handle(postVideo(), full.context);
		expect(rejected.status).toBe(429);
		expect(requireRecord((await jsonRecord(rejected)).error, "error").code).toBe("queue_full");
	});
});

describe("video submission", () => {
	test("creates a queued job and stages its data URIs outside the database", async () => {
		const res = await facade.handle(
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
		expect(JSON.stringify(job?.params)).not.toContain(INPUTS_ROOT);
		const request = requireRecord(job?.params.request, "params.request");
		expect(request.first_frame).toBeUndefined();
		expect(request.refs).toBeUndefined();
		expect(request.prompt).toBe("a fox in snow");
		expect(request.seed).toBe(7);

		const inputs = requireArray(job?.params.inputs, "params.inputs");
		expect(inputs).toHaveLength(3);
		const first = requireRecord(inputs[0], "inputs[0]");
		const ref = requireString(first.ref, "inputs[0].ref");
		expect(ref).toMatch(/^[0-9A-Z]+$/);
		expect(first.ownerUserId).toBe(ownerId);
		expect(first.mime).toBe("image/png");
		expect(first.target).toBe("first_frame");
		expect(harness.files.files.get(`${INPUTS_ROOT}/${ref}`)).toEqual(PNG_BYTES);
		expect(requireRecord(inputs[1], "inputs[1]").target).toBe("refs");
		expect(requireRecord(inputs[2], "inputs[2]").target).toBe("refs");
		expect(requireString(requireRecord(inputs[1], "inputs[1]").ref, "inputs[1].ref")).not.toBe(ref);

		expect(harness.dispatcher.pumps).toBe(1);
		expect(harness.watchdog.touches).toEqual([{ userId: ownerId, kind: "submit" }]);
		expect(harness.sse.bufferedCount).toBeGreaterThan(0);
	});

	test("stages an audio/wav refs data URI and sends it back to the engine in the same position", async () => {
		const refs = ["https://example/lead.png", WAV_URI, "https://example/tail.png"];
		const body = videoBody({ refs });

		const res = await facade.handle(postVideo(body), context);

		expect(res.status).toBe(202);
		expectCors(res);
		const id = requireString((await jsonRecord(res)).id, "video id");
		const job = store.getJob(id);
		expect(job?.status).toBe("queued");
		const inputs = requireArray(job?.params.inputs, "params.inputs");
		expect(inputs).toHaveLength(1);
		const input = requireRecord(inputs[0], "inputs[0]");
		expect(input.target).toBe("refs");
		expect(input.position).toBe(1);
		expect(input.mime).toBe("audio/wav");
		const ref = requireString(input.ref, "ref");
		expect(harness.files.files.get(`${INPUTS_ROOT}/${ref}`)).toEqual(WAV_BYTES);

		if (job === null) throw new Error("job not found");
		const mock = new MockTela({ apiKey: "tela-engine-key" });
		const adapter = new TelaAdapter({
			recorder: { record: (recorded) => ({ id: 1, ...recorded }) },
			baseUrl: () => "http://tela.test",
			apiKey: () => "tela-engine-key",
			fetch: mock.fetch,
			sleep: async () => {},
			inputsDir: INPUTS_ROOT,
			stagedFiles: harness.files,
			writeOutput: async (dir, filename) => ({ kind: "written", path: `${dir}/${filename}` }),
			logger: new Logger("error", () => {}, null),
			excerptReadDeadline: () => engineExcerptDeadline(() => 0),
		});
		await adapter.submit(job, {
			outputsDir: "/tmp/control-test/outputs",
			fetch: mock.fetch,
			now: () => "2026-01-01T00:00:00.000Z",
			signal: new AbortController().signal,
		});

		const post = mock.requests.find((entry) => entry.method === "POST" && entry.path === "/v1/videos");
		expect(post).toBeDefined();
		const sent = requireRecord(post?.body, "engine request body");
		expect(sent.refs).toEqual(refs);
		expect(sent).toEqual(requireRecord(JSON.parse(body), "submitted request"));
	});

	test("queues an over-range prompt and width with the values unchanged", async () => {
		const prompt = "x".repeat(40_000);
		const res = await facade.handle(postVideo(videoBody({ prompt, width: 8192 })), context);
		expect(res.status).toBe(202);
		const id = requireString((await jsonRecord(res)).id, "video id");
		const request = requireRecord(store.getJob(id)?.params.request, "params.request");
		expect(request.prompt).toBe(prompt);
		expect(request.width).toBe(8192);
	});

	test("rejects malformed bodies without creating a job or writing inputs", async () => {
		const cases: Array<[string, string | null]> = [
			["not json", null],
			[JSON.stringify(["a"]), null],
			[videoBody({ note: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES) }), null],
		];
		for (const [body, param] of cases) {
			const res = await facade.handle(postVideo(body), context);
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
			headers: { "content-type": "application/json", "content-length": String(MAX_TELA_BODY_BYTES + 1) },
			body: "{}",
		});
		const tooLarge = await facade.handle(oversized, context);
		expect(tooLarge.status).toBe(413);
		expectCors(tooLarge);
		expect(requireRecord((await jsonRecord(tooLarge)).error, "error").code).toBe("request_too_large");

		const full = makeContext(store, { accounts: harness.accounts, constants: makeConstants({ queue: { maxDepth: 0, defaultTimeoutSec: 3600, maxAttempts: 5 } }) });
		const rejected = await facade.handle(postVideo(), full.context);
		expect(rejected.status).toBe(429);
		expectCors(rejected);
		expect(store.listJobs()).toHaveLength(0);
	});

	test("rejects a request that names more staged inputs than the cap allows and stages nothing", async () => {
		const refs = Array.from({ length: MAX_STAGED_INPUTS + 1 }, () => JPEG_URI);

		const res = await facade.handle(postVideo(videoBody({ refs })), context);

		expect(res.status).toBe(400);
		expectCors(res);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.code).toBe("invalid_request");
		expect(error.param).toBe(`refs[${MAX_STAGED_INPUTS}]`);
		expect(store.listJobs()).toHaveLength(0);
		expect(harness.files.files.size).toBe(0);
	});

	test("caps one user's submissions over a sliding window and leaves another user's alone", async () => {
		let now = 1_800_000_000_000;
		const clocked = makeContext(store, { accounts: harness.accounts, now: () => now });
		const windowed = createTelaFacade();
		for (let count = 0; count < TELA_SUBMISSION_LIMIT; count += 1) {
			const accepted = await windowed.handle(postVideo(), clocked.context);
			expect(accepted.status).toBe(202);
		}

		const limited = await windowed.handle(postVideo(), clocked.context);
		expect(limited.status).toBe(429);
		expectCors(limited);
		expect(requireRecord((await jsonRecord(limited)).error, "error").code).toBe("too_many_requests");
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(TELA_SUBMISSION_LIMIT);

		// The window is consulted before the body is read, so an exhausted link cannot keep the body-read path busy: this body never finishes, and the request is refused anyway.
		const stalled = slowVideoRequest();
		const refused = await windowed.handle(stalled.request, clocked.context);
		expect(refused.status).toBe(429);
		expect(requireRecord((await jsonRecord(refused)).error, "error").code).toBe("too_many_requests");

		const other = await windowed.handle(
			withSecret("bob-secret", "/v1/videos", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: videoBody(),
			}),
			clocked.context,
		);
		expect(other.status).toBe(202);

		now += TELA_SUBMISSION_WINDOW_MS;
		const afterWindow = await windowed.handle(postVideo(), clocked.context);
		expect(afterWindow.status).toBe(202);
	});

	test("shares one submission window with the session queue route", async () => {
		let now = 1_800_000_000_000;
		const clocked = makeContext(store, { accounts: harness.accounts, now: () => now });
		registerRoutes(clocked.context.router);
		grantSession(clocked.sessions, ownerId, "owner-session");
		const windowed = createTelaFacade();
		for (let count = 0; count < TELA_SUBMISSION_LIMIT; count += 1) {
			const accepted = await windowed.handle(postVideo(), clocked.context);
			expect(accepted.status).toBe(202);
		}

		const queued = await clocked.context.router.handle(queueRequest());
		expect(queued.status).toBe(429);
		expect(requireString((await jsonRecord(queued)).error, "error")).not.toBe("");
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(TELA_SUBMISSION_LIMIT);

		// The window is time-based for both paths, so the session route admits the job again once it slides past.
		now += TELA_SUBMISSION_WINDOW_MS;
		const afterWindow = await clocked.context.router.handle(queueRequest());
		expect(afterWindow.status).toBe(201);
	});

	test("applies the same retention cap and staging to the session queue route", async () => {
		grantSession(harness.sessions, ownerId, "owner-session");
		const retained = "/tmp/control-test/outputs/held.mp4";
		harness.files.files.set(retained, new Uint8Array());
		harness.files.sizes.set(retained, MAX_RETAINED_OUTPUT_BYTES - MAX_MEDIA_BYTES + 1);
		const held = store.upsertOutput({
			jobId: null,
			ownerUserId: ownerId,
			model: "tela",
			filename: "held.mp4",
			mime: "video/mp4",
			sizeBytes: 8,
			state: "available",
			localPath: retained,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		const withFrame = { prompt: "a fox in snow", first_frame: PNG_URI };

		const refused = await context.router.handle(queueRequest(withFrame));
		expect(refused.status).toBe(429);
		expect(requireString((await jsonRecord(refused)).error, "error")).toContain("retained outputs");
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(0);
		expect(harness.files.files.size).toBe(1);

		store.deleteOutput(held.id);
		harness.files.files.delete(retained);
		const accepted = await context.router.handle(queueRequest(withFrame));
		expect(accepted.status).toBe(201);
		const job = requireRecord((await jsonRecord(accepted)).job, "job");
		const jobId = requireString(job.id, "job id");
		const inputs = requireArray(store.getJob(jobId)?.params.inputs, "params.inputs");
		expect(inputs).toHaveLength(1);
		const ref = requireString(requireRecord(inputs[0], "inputs[0]").ref, "ref");
		expect(harness.files.files.has(`${INPUTS_ROOT}/${ref}`)).toBe(true);
	});

	test("hands each caller one body-read slot and refuses a body when the slots are full", async () => {
		const first = slowVideoRequest();
		const held = [facade.handle(first.request, context)];
		await Promise.resolve();

		// The same bearer holder cannot open a second slow body while its first is in flight, even with a slot free.
		const sameUser = await facade.handle(postVideo(), context);
		expect(sameUser.status).toBe(429);
		expectCors(sameUser);
		expect(requireRecord((await jsonRecord(sameUser)).error, "error").code).toBe("too_many_requests");

		const carolId = harness.accounts.createUser({ username: "carol", passwordHash: "h" }).id;
		harness.accounts.setTelaSecret(carolId, hashToken("carol-secret"));
		const second = slowVideoRequest("bob-secret");
		held.push(facade.handle(second.request, context));
		await Promise.resolve();

		// Two holders now occupy both slots, so a third caller is refused instead of waiting behind them.
		const full = await facade.handle(
			withSecret("carol-secret", "/v1/videos", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: videoBody(),
			}),
			context,
		);
		expect(full.status).toBe(429);

		first.finish(videoBody());
		second.finish(videoBody());
		const accepted = await Promise.all(held);
		expect(accepted.map((res) => res.status)).toEqual([202, 202]);
	});

	test("cancels the body of a submission it refuses before reading it", async () => {
		const full = makeContext(store, {
			accounts: harness.accounts,
			constants: makeConstants({ queue: { maxDepth: 1, defaultTimeoutSec: 3600, maxAttempts: 5 } }),
		});
		enqueueJob(store, otherId);
		const queueFull = cancelProbe(SECRET, "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const refusedFull = await facade.handle(queueFull.request, full.context);
		expect(refusedFull.status).toBe(429);
		expect(requireRecord((await jsonRecord(refusedFull)).error, "error").code).toBe("queue_full");
		expect(queueFull.cancelled()).toBe(true);

		// The same bearer holder's slow first body occupies its only slot, so the second request is refused without a read.
		const inFlight = slowVideoRequest();
		const held = [facade.handle(inFlight.request, context)];
		await Promise.resolve();
		const busy = cancelProbe(SECRET, "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const refusedBusy = await facade.handle(busy.request, context);
		expect(refusedBusy.status).toBe(429);
		expect(requireRecord((await jsonRecord(refusedBusy)).error, "error").code).toBe("too_many_requests");
		expect(busy.cancelled()).toBe(true);
		inFlight.finish(videoBody());
		expect((await Promise.all(held)).map((res) => res.status)).toEqual([202]);

		const clocked = makeContext(store, { accounts: harness.accounts, now: () => 1_800_000_000_000 });
		const windowed = createTelaFacade();
		for (let count = 0; count < TELA_SUBMISSION_LIMIT; count += 1) {
			expect((await windowed.handle(postVideo(), clocked.context)).status).toBe(202);
		}
		const overQuota = cancelProbe(SECRET, "/v1/videos", {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		const refusedQuota = await windowed.handle(overQuota.request, clocked.context);
		expect(refusedQuota.status).toBe(429);
		expectCors(refusedQuota);
		expect(requireRecord((await jsonRecord(refusedQuota)).error, "error").code).toBe("too_many_requests");
		expect(overQuota.cancelled()).toBe(true);
	});

	test("holds the body-read slots until the submissions have staged their inputs", async () => {
		const carolId = harness.accounts.createUser({ username: "carol", passwordHash: "h" }).id;
		harness.accounts.setTelaSecret(carolId, hashToken("carol-secret"));
		let releaseWrites: () => void = () => {};
		const writeGate = new Promise<void>((resolve) => {
			releaseWrites = resolve;
		});
		let writesStarted = 0;
		let secondWriteStarted: () => void = () => {};
		const bothWriting = new Promise<void>((resolve) => {
			secondWriteStarted = resolve;
		});
		const writeFile = harness.files.writeFile.bind(harness.files);
		// A write held in flight keeps the submission past its body read, which is where the memory one request holds is at its largest.
		harness.files.writeFile = async (path, bytes) => {
			writesStarted += 1;
			if (writesStarted === 2) secondWriteStarted();
			await writeGate;
			return writeFile(path, bytes);
		};

		const inFlight = [
			facade.handle(postVideo(videoBody({ first_frame: PNG_URI })), context),
			facade.handle(
				withSecret("bob-secret", "/v1/videos", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: videoBody({ first_frame: PNG_URI }),
				}),
				context,
			),
		];
		await bothWriting;

		// Both slots are held by submissions that have already read their bodies, so a third caller is refused while they stage.
		const contended = await facade.handle(carolRequest(), context);
		expect(contended.status).toBe(429);
		expect(requireRecord((await jsonRecord(contended)).error, "error").code).toBe("too_many_requests");
		expect(store.listJobs()).toHaveLength(0);

		releaseWrites();
		expect((await Promise.all(inFlight)).map((res) => res.status)).toEqual([202, 202]);
	});

	test("answers a submission whose body read reaches its deadline with the documented 400", async () => {
		// The clock steps five minutes per read, past the two-minute body-read deadline, so the read ends without two minutes of wall time.
		let clock = 1_800_000_000_000;
		const pastDeadline = makeContext(store, {
			accounts: harness.accounts,
			now: () => {
				clock += 5 * 60_000;
				return clock;
			},
		});
		const stalled = slowVideoRequest();

		const res = await createTelaFacade().handle(stalled.request, pastDeadline.context);

		expect(res.status).toBe(400);
		expectCors(res);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.type).toBe("invalid_request_error");
		expect(error.code).toBe("invalid_request");
		expect(store.listJobs()).toHaveLength(0);
	});

	test("refuses new staging once a user's staged inputs reach the byte cap", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		const inputs = requireArray(store.getJob(id)?.params.inputs, "params.inputs");
		const ref = requireString(requireRecord(inputs[0], "inputs[0]").ref, "ref");
		harness.files.sizes.set(`${INPUTS_ROOT}/${ref}`, MAX_STAGED_INPUT_BYTES);

		const overCap = await facade.handle(postVideo(videoBody({ first_frame: PNG_URI })), context);
		expect(overCap.status).toBe(429);
		expectCors(overCap);
		expect(requireRecord((await jsonRecord(overCap)).error, "error").code).toBe("too_many_requests");
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(1);
		expect(harness.files.files.size).toBe(1);

		// A request that stages no media stays admissible, and another user's budget is their own.
		const textOnly = await facade.handle(postVideo(), context);
		expect(textOnly.status).toBe(202);
		const other = await facade.handle(
			withSecret("bob-secret", "/v1/videos", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: videoBody({ first_frame: PNG_URI }),
			}),
			context,
		);
		expect(other.status).toBe(202);
	});

	test("refuses new videos once a user's retained outputs fill the byte cap, and frees the budget when they are deleted", async () => {
		grantSession(harness.sessions, ownerId, "owner-session");
		const retained = "/tmp/control-test/outputs/held.mp4";
		harness.files.files.set(retained, new Uint8Array());
		harness.files.sizes.set(retained, MAX_RETAINED_OUTPUT_BYTES - MAX_MEDIA_BYTES + 1);
		const held = store.upsertOutput({
			jobId: null,
			ownerUserId: ownerId,
			model: "tela",
			filename: "held.mp4",
			mime: "video/mp4",
			sizeBytes: 8,
			state: "available",
			localPath: retained,
			createdAt: "2026-01-01T00:00:00.000Z",
		});

		const overCap = await facade.handle(postVideo(videoBody({ first_frame: PNG_URI })), context);
		expect(overCap.status).toBe(429);
		expectCors(overCap);
		expect(requireRecord((await jsonRecord(overCap)).error, "error").code).toBe("too_many_requests");
		// A refused request stages nothing and queues nothing.
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(0);
		expect(harness.files.files.size).toBe(1);

		// Another holder's retained outputs are their own budget.
		const other = await facade.handle(
			withSecret("bob-secret", "/v1/videos", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: videoBody(),
			}),
			context,
		);
		expect(other.status).toBe(202);

		// Deleting the retained output returns its bytes to the budget.
		const deleted = await context.router.handle(
			new Request(`https://control.example/api/outputs/${held.id}`, {
				method: "DELETE",
				headers: { cookie: `${COOKIE_NAME}=owner-session`, [CSRF_HEADER]: "1" },
			}),
		);
		expect(deleted.status).toBe(200);
		const accepted = await facade.handle(postVideo(), context);
		expect(accepted.status).toBe(202);
	});

	test("spends an admission on a malformed body but not on a body refused because the slots are held", async () => {
		const carolId = harness.accounts.createUser({ username: "carol", passwordHash: "h" }).id;
		harness.accounts.setTelaSecret(carolId, hashToken("carol-secret"));
		const heldByOwner = slowVideoRequest();
		const heldByOther = slowVideoRequest("bob-secret");
		const inFlight = [
			facade.handle(heldByOwner.request, context),
			facade.handle(heldByOther.request, context),
		];
		await Promise.resolve();

		const contended = await facade.handle(carolRequest(), context);
		expect(contended.status).toBe(429);
		expect(requireRecord((await jsonRecord(contended)).error, "error").code).toBe("too_many_requests");
		heldByOwner.finish(videoBody());
		heldByOther.finish(videoBody());
		expect((await Promise.all(inFlight)).map((res) => res.status)).toEqual([202, 202]);

		// The contention refusal cost carol nothing, so her whole window of admissions is still open.
		for (let count = 0; count < TELA_SUBMISSION_LIMIT; count += 1) {
			const accepted = await facade.handle(carolRequest(), context);
			expect(accepted.status).toBe(202);
		}
		const exhausted = await facade.handle(carolRequest(), context);
		expect(exhausted.status).toBe(429);
		expect(requireRecord((await jsonRecord(exhausted)).error, "error").code).toBe("too_many_requests");
	});

	test("spends an admission on a malformed body it reads", async () => {
		// A fresh context keeps the window empty while the accounts and Tela secrets stay in the shared accounts store.
		const fresh = makeContext(store, { accounts: harness.accounts });
		const windowed = createTelaFacade();
		for (let count = 0; count < TELA_SUBMISSION_LIMIT; count += 1) {
			const malformed = await windowed.handle(
				postVideo(videoBody({ note: "a".repeat(MAX_TELA_REQUEST_PARAMS_BYTES) })),
				fresh.context,
			);
			expect(malformed.status).toBe(400);
		}

		const refused = await windowed.handle(postVideo(), fresh.context);
		expect(refused.status).toBe(429);
		expect(requireRecord((await jsonRecord(refused)).error, "error").code).toBe("too_many_requests");
		expect(store.listJobs({ ownerUserId: ownerId })).toHaveLength(0);
	});

	test("discards the staged inputs it wrote when a later write fails", async () => {
		harness.files.writeFailure = "disk full";
		harness.files.writesUntilFailure = 1;
		const res = await facade.handle(
			postVideo(videoBody({ first_frame: PNG_URI, refs: [JPEG_URI] })),
			context,
		);
		expect(res.status).toBe(500);
		expectCors(res);
		expect(harness.files.removedTrees).toHaveLength(2);
		for (const removed of harness.files.removedTrees) {
			expect(requireString(removed, "removed tree").startsWith(`${INPUTS_ROOT}/`)).toBe(true);
		}
		expect(harness.files.files.size).toBe(0);
		expect(store.listJobs()).toHaveLength(0);
	});
});

describe("video status", () => {
	test("maps job states onto Tela statuses with integer progress", async () => {
		const id = await createVideo();
		context.queue.setStatus(id, "running");
		harness.dispatcher.progressByJob.set(id, 42.4);
		const running = await jsonRecord(await facade.handle(authed(`/v1/videos/${id}`), context));
		expect(running.status).toBe("in_progress");
		expect(running.progress).toBe(42);
		expect(running.error).toBeNull();

		harness.dispatcher.progressByJob.set(id, 140);
		const clamped = await jsonRecord(await facade.handle(authed(`/v1/videos/${id}`), context));
		expect(clamped.progress).toBe(100);

		const failedId = await createVideo();
		context.queue.settle(failedId, "failed", { error: "out of memory", finishedAt: "2026-01-01T00:10:00.000Z" });
		const failed = await jsonRecord(await facade.handle(authed(`/v1/videos/${failedId}`), context));
		expect(failed.status).toBe("failed");
		expect(failed.progress).toBe(0);
		expect(requireRecord(failed.error, "error").message).toBe("out of memory");
		// A render that failed never completed, so the video object carries no completion moment.
		expect(failed.completed_at).toBeNull();

		const cancelledId = await createVideo();
		context.queue.settle(cancelledId, "cancelled", { error: null });
		const cancelled = await jsonRecord(await facade.handle(authed(`/v1/videos/${cancelledId}`), context));
		expect(cancelled.status).toBe("failed");
		expect(requireRecord(cancelled.error, "error").message).toBe("cancelled");

		// The boot transition interrupts a running row and stamps finished_at, so the façade must report that row as queued with no completion moment.
		const interruptedId = await createVideo();
		store.moveJob(interruptedId, "running");
		store.markRunningJobsInterrupted();
		expect(store.getJob(interruptedId)?.status).toBe("interrupted");
		expect(store.getJob(interruptedId)?.finishedAt).not.toBeNull();
		const interrupted = await jsonRecord(await facade.handle(authed(`/v1/videos/${interruptedId}`), context));
		expect(interrupted.status).toBe("queued");
		expect(interrupted.error).toBeNull();
		expect(interrupted.completed_at).toBeNull();
		const content = await facade.handle(authed(`/v1/videos/${interruptedId}/content`), context);
		expect(content.status).toBe(409);
	});

	test("reports an undateable stored timestamp as absent instead of the current time", async () => {
		const id = await createVideo();
		store.moveJob(id, "completed", { finishedAt: "not-a-timestamp" });
		const body = await jsonRecord(await facade.handle(authed(`/v1/videos/${id}`), context));
		expect(body.completed_at).toBeNull();
	});

	test("scopes videos to their owner", async () => {
		const id = await createVideo();
		for (const [method, path] of [
			["GET", `/v1/videos/${id}`],
			["GET", `/v1/videos/${id}/content`],
			["DELETE", `/v1/videos/${id}`],
		] as const) {
			const res = await facade.handle(withSecret("bob-secret", path, { method }), context);
			expect(res.status).toBe(404);
			expectCors(res);
		}
		expect(store.getJob(id)?.status).toBe("queued");
	});

	test("deletes a job by cancelling it and reports the deletion rather than a failed video", async () => {
		const id = await createVideo();
		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(res.status).toBe(200);
		expectCors(res);
		const body = await jsonRecord(res);
		expect(body.id).toBe(id);
		expect(body.deleted).toBe(true);
		expect(body.status).toBeUndefined();
		expect(store.getJob(id)?.status).toBe("cancelled");
		// The prompt and staged-input references leave with the row's request, so nothing the user typed outlives the delete.
		expect(store.getJob(id)?.params).toEqual({});

		const missing = await facade.handle(authed("/v1/videos/nope", { method: "DELETE" }), context);
		expect(missing.status).toBe(404);
	});

	test("surfaces the deleted marker on the session job views while a merely cancelled job carries none", async () => {
		grantSession(harness.sessions, ownerId, "owner-session");
		const deletedId = await createVideo();
		const removed = await facade.handle(authed(`/v1/videos/${deletedId}`, { method: "DELETE" }), context);
		expect(removed.status).toBe(200);
		const cancelledId = await createVideo();
		context.queue.settle(cancelledId, "cancelled", { error: null, finishedAt: "2026-01-02T00:00:00.000Z" });

		const detail = await jsonRecord(await context.router.handle(sessionRequest(`/api/jobs/${deletedId}`)));
		expect(requireString(detail.deletedAt, "deletedAt")).not.toBe("");

		for (const path of ["/api/jobs", "/api/queue"]) {
			const listed = await jsonRecord(await context.router.handle(sessionRequest(path)));
			const byId = new Map(
				requireArray(listed.jobs, "jobs").map((entry) => {
					const job = requireRecord(entry, "job");
					return [requireString(job.id, "job id"), job] as const;
				}),
			);
			expect(requireString(requireRecord(byId.get(deletedId), "deleted job").deletedAt, "deletedAt")).not.toBe("");
			expect(requireRecord(byId.get(cancelledId), "cancelled job").deletedAt).toBeNull();
		}
	});

	test("discards staged inputs on delete without waiting for a client status poll", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		const job = store.getJob(id);
		const inputs = requireArray(job?.params.inputs, "params.inputs");
		const ref = requireString(requireRecord(inputs[0], "inputs[0]").ref, "ref");
		const path = `${INPUTS_ROOT}/${ref}`;
		expect(harness.files.files.has(path)).toBe(true);

		await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(harness.files.files.has(path)).toBe(true);

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(res.status).toBe(200);
		expect(harness.files.files.has(path)).toBe(false);
		expect(harness.files.removedTrees).toEqual([path]);
	});

	test("cancels a queued video so it never runs and marks it deleted", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		expect(context.queue.next()?.id).toBe(id);

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(res.status).toBe(200);
		const job = store.getJob(id);
		expect(job?.status).toBe("cancelled");
		expect(job?.deletedAt).not.toBeNull();
		expect(context.queue.next()).toBeNull();
	});

	test("still deletes the video when staged-input cleanup fails", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		harness.files.removeFailure = "device busy";
		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(res.status).toBe(200);
		expect(store.getJob(id)?.status).toBe("cancelled");
	});

	test("removes a collected output file and row when the video is deleted", async () => {
		const id = await createVideo();
		const path = recordedOutput(id);
		const outputId = store.getJob(id)?.outputId ?? null;
		if (outputId === null) throw new Error("expected a recorded output");
		expect(harness.files.files.has(path)).toBe(true);

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(res.status).toBe(200);
		expect(harness.files.files.has(path)).toBe(false);
		expect(store.getOutput(outputId)).toBeNull();
	});

	test("answers 500 with the video still visible when the stored file cannot be removed, and a retry reclaims it", async () => {
		const id = await createVideo();
		const path = recordedOutput(id);
		const outputId = store.getJob(id)?.outputId ?? null;
		if (outputId === null) throw new Error("expected a recorded output");
		harness.files.removeFailure = "device busy: token=vendor-delete-token";

		const failed = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(failed.status).toBe(500);
		const envelope = requireRecord((await jsonRecord(failed)).error, "error");
		const message = requireString(envelope.message, "error message");
		expect(message).toContain("device busy");
		expect(message).not.toContain("vendor-delete-token");
		expect(store.getOutput(outputId)).not.toBeNull();
		expect(harness.files.files.has(path)).toBe(true);
		expect(store.getJob(id)?.deletedAt).toBeNull();
		const stillVisible = await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(stillVisible.status).toBe(200);

		harness.files.removeFailure = null;
		const retried = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(retried.status).toBe(200);
		expect(store.getOutput(outputId)).toBeNull();
		expect(harness.files.files.has(path)).toBe(false);
		expect(store.getJob(id)?.deletedAt).not.toBeNull();
	});

	test("settles the job before removing its output so a racing collect cannot leave a row behind the delete", async () => {
		const id = await createVideo();
		const path = `/tmp/control-test/outputs/${id}.mp4`;
		const recorded = store.upsertOutput({
			jobId: id,
			ownerUserId: ownerId,
			model: "tela",
			filename: `${id}.mp4`,
			mime: "video/mp4",
			sizeBytes: 8,
			state: "copying",
			localPath: path,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		harness.files.files.set(path, new TextEncoder().encode("mp4bytes"));
		let collectSettled = true;
		const removeTree = harness.files.removeTree.bind(harness.files);
		// The collect finishes while the delete awaits the file removal, which is the window the delete must already have closed.
		harness.files.removeTree = async (target) => {
			collectSettled = context.queue.settle(id, "completed", {
				outputId: recorded.id,
				finishedAt: "2026-01-02T00:00:00.000Z",
			});
			return removeTree(target);
		};

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(res.status).toBe(200);
		expect(collectSettled).toBe(false);
		expect(store.getJob(id)?.status).toBe("cancelled");
		expect(store.getJob(id)?.deletedAt).not.toBeNull();
		expect(store.listOutputs({ jobId: id })).toEqual([]);
		expect(harness.files.files.has(path)).toBe(false);
	});

	test("answers 409 for a running video without touching it, and deletes it once the run stops", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		const inputs = requireArray(store.getJob(id)?.params.inputs, "params.inputs");
		const staged = `${INPUTS_ROOT}/${requireString(requireRecord(inputs[0], "inputs[0]").ref, "ref")}`;
		context.queue.setStatus(id, "running");
		harness.dispatcher.activeJobIds.add(id);
		const path = `/tmp/control-test/outputs/${id}.mp4`;
		const recorded = store.upsertOutput({
			jobId: id,
			ownerUserId: ownerId,
			model: "tela",
			filename: `${id}.mp4`,
			mime: "video/mp4",
			sizeBytes: 8,
			state: "copying",
			localPath: path,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		harness.files.files.set(path, new TextEncoder().encode("mp4bytes"));

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(res.status).toBe(409);
		expectCors(res);
		expect(requireRecord((await jsonRecord(res)).error, "error").code).toBe("video_not_ready");
		expect(store.getJob(id)?.status).toBe("running");
		expect(store.getJob(id)?.deletedAt).toBeNull();
		expect(store.getOutput(recorded.id)).not.toBeNull();
		expect(harness.files.files.has(path)).toBe(true);
		expect(harness.files.files.has(staged)).toBe(true);
		const visible = await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(visible.status).toBe(200);

		// The dispatcher settles the run it owns, after which the retried delete reclaims the video.
		harness.dispatcher.activeJobIds.delete(id);
		context.queue.settle(id, "cancelled", { error: null, finishedAt: "2026-01-02T00:00:00.000Z" });
		const retried = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(retried.status).toBe(200);
		expect(store.getJob(id)?.deletedAt).not.toBeNull();
		expect(store.getOutput(recorded.id)).toBeNull();
		expect(harness.files.files.has(path)).toBe(false);
		expect(harness.files.files.has(staged)).toBe(false);
	});

	test("answers 404 for a deleted completed video on both status and content", async () => {
		const id = await createVideo();
		recordedOutput(id);
		expect(store.getJob(id)?.status).toBe("completed");

		const removed = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(removed.status).toBe(200);
		expectCors(removed);
		const job = store.getJob(id);
		expect(job?.status).toBe("completed");
		expect(job?.deletedAt).not.toBeNull();

		const status = await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(status.status).toBe(404);
		expectCors(status);
		expect(requireRecord((await jsonRecord(status)).error, "error").code).toBe("not_found");

		const content = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(content.status).toBe(404);
		expect(requireRecord((await jsonRecord(content)).error, "error").code).toBe("not_found");

		const again = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(again.status).toBe(404);
	});

	test("answers 404 for a deleted failed video too", async () => {
		const id = await createVideo();
		store.moveJob(id, "failed", { error: "the renderer crashed" });

		const removed = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);
		expect(removed.status).toBe(200);
		expect(store.getJob(id)?.status).toBe("failed");

		const content = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(content.status).toBe(404);
		const status = await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(status.status).toBe(404);
	});

	test("reclaims an interrupted job through a delete and releases its staged inputs", async () => {
		const id = await createVideo(postVideo(videoBody({ first_frame: PNG_URI })));
		const job = store.getJob(id);
		const inputs = requireArray(job?.params.inputs, "params.inputs");
		const ref = requireString(requireRecord(inputs[0], "inputs[0]").ref, "ref");
		const path = `${INPUTS_ROOT}/${ref}`;
		context.queue.setStatus(id, "interrupted", { error: "the control plane restarted" });
		expect(harness.files.files.has(path)).toBe(true);

		const res = await facade.handle(authed(`/v1/videos/${id}`, { method: "DELETE" }), context);

		expect(res.status).toBe(200);
		expect(store.getJob(id)?.status).toBe("cancelled");
		expect(harness.files.files.has(path)).toBe(false);
		expect(store.getJob(id)?.params.inputs).toBeUndefined();

		const status = await facade.handle(authed(`/v1/videos/${id}`), context);
		expect(status.status).toBe(404);
		const content = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(content.status).toBe(404);
	});
});

describe("video content", () => {
	test("answers 409 until the output is collected, then streams the mp4", async () => {
		const id = await createVideo();
		const queued = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(queued.status).toBe(409);
		expectCors(queued);
		expect(requireRecord((await jsonRecord(queued)).error, "error").code).toBe("video_not_ready");

		context.queue.setStatus(id, "running");
		const running = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(running.status).toBe(409);

		recordedOutput(id);
		const collected = await jsonRecord(await facade.handle(authed(`/v1/videos/${id}`), context));
		expect(collected.status).toBe("completed");
		expect(collected.completed_at).toBe(Math.floor(Date.parse("2026-01-01T00:10:00.000Z") / 1000));
		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(200);
		expectCors(res);
		expect(res.headers.get("content-type")).toBe("video/mp4");
		expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${id}.mp4"`);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-length")).toBe("8");
		expect(res.headers.get("cache-control")).toBe("private, max-age=0");
		expect(await res.text()).toBe("mp4bytes");
		expect(harness.watchdog.touches).toContainEqual({ userId: ownerId, kind: "output-view" });
	});

	test("does not relabel a non-video output as video/mp4", async () => {
		const id = await createVideo();
		const path = `/tmp/control-test/outputs/${id}.png`;
		const output = store.upsertOutput({
			jobId: id,
			ownerUserId: ownerId,
			model: "tela",
			filename: `${id}.png`,
			mime: "image/png",
			sizeBytes: 8,
			state: "available",
			localPath: path,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		harness.files.files.set(path, new TextEncoder().encode("pngbytes"));
		context.queue.settle(id, "completed", {
			outputId: output.id,
			finishedAt: "2026-01-01T00:10:00.000Z",
		});

		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(await res.text()).toBe("pngbytes");
	});

	test("answers 400 with the video_failed code when the job failed", async () => {
		const id = await createVideo();
		store.moveJob(id, "failed", { error: "renderer crashed" });
		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(400);
		expectCors(res);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.code).toBe("video_failed");
		expect(error.message).toBe("renderer crashed");
	});

	test("answers 400 rather than 409 when a completed video has no collected output", async () => {
		const id = await createVideo();
		const path = recordedOutput(id);
		const outputId = store.getJob(id)?.outputId ?? null;
		if (outputId === null) throw new Error("expected a recorded output");
		store.deleteOutput(outputId);
		harness.files.files.delete(path);

		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(400);
		const error = requireRecord((await jsonRecord(res)).error, "error");
		expect(error.code).toBe("video_failed");
		expect(requireString(error.message, "message")).not.toContain("not been collected");
	});

	test("refuses an output owned by another member before resolving it", async () => {
		const id = await createVideo();
		const output = store.upsertOutput({
			jobId: id,
			ownerUserId: otherId,
			model: "tela",
			filename: `${id}.mp4`,
			mime: "video/mp4",
			sizeBytes: 8,
			state: "available",
			localPath: `/tmp/control-test/outputs/${id}.mp4`,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		context.queue.settle(id, "completed", {
			outputId: output.id,
			finishedAt: "2026-01-01T00:10:00.000Z",
		});
		const emitted = harness.sse.bufferedCount;

		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);

		expect(res.status).toBe(400);
		expect(requireRecord((await jsonRecord(res)).error, "error").code).toBe("video_failed");
		expect(store.getOutput(output.id)?.state).toBe("available");
		expect(harness.sse.bufferedCount).toBe(emitted);
	});

	test("answers 400 and marks the output lost when the collected file is missing", async () => {
		const id = await createVideo();
		const path = recordedOutput(id);
		const outputId = store.getJob(id)?.outputId ?? null;
		if (outputId === null) throw new Error("expected a recorded output");
		harness.files.files.delete(path);
		const res = await facade.handle(authed(`/v1/videos/${id}/content`), context);
		expect(res.status).toBe(400);
		expect(requireRecord((await jsonRecord(res)).error, "error").code).toBe("video_failed");
		expect(store.getOutput(outputId)?.state).toBe("lost");
		expect(store.getJob(id)?.status).toBe("completed");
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
			logger: new Logger("error", () => {}, null),
			clock: () => now,
			sleep: immediateSleep,
		});
		const standalone = makeContext(store, { accounts: harness.accounts, watchdog });
		expect(watchdog.evaluate(now).action).toBe("teardown");

		const created = await createTelaFacade().handle(postVideo(), standalone.context);
		const id = requireString((await jsonRecord(created)).id, "video id");
		store.moveJob(id, "cancelled");
		expect(store.recentActivity(1)[0]?.kind).toBe("submit");
		expect(watchdog.evaluate(now + 1_000).action).toBe("none");
	});
});
