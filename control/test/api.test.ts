import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { hashToken } from "../src/auth.ts";
import { CONTENT_FIRST_BYTE_TIMEOUT_MS, createContentProxy } from "../src/content-proxy.ts";
import { MAX_CONCURRENT_CONTENT_STREAMS, MAX_MEDIA_BYTES } from "../src/constants.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import type { AppContext } from "../src/context.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
import { MassedPermissionError, MassedTransportError } from "../src/massed/types.ts";
import { publicKeyLineOf } from "../src/provisioner/control-key.ts";
import { ProvisionError } from "../src/provisioner/instance.ts";
import { QueueDispatcher } from "../src/queue/dispatcher.ts";
import { listOutputs } from "../src/outputs.ts";
import { createStagedInputDiscarder } from "../src/staged-inputs.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { defaultRuntimeSettings, type RuntimeSettingsStore } from "../src/settings.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { outputView } from "../src/sse.ts";
import type { InstanceRecord } from "../src/types.ts";
import {
	FakeCredentialTester,
	defineFetch,
	grantSession,
	immediateSleep,
	jsonRecord,
	makeContext,
	makeControlKeyPair,
	makeConfigFiles,
	makeInstanceRecord,
	makeRuntimeSettingsStore,
	makeSettings,
	requireArray,
	requireBoolean,
	requireNumber,
	requireRecord,
	requestUrl,
	requireString,
	type Harness,
} from "./fakes.ts";

let jobs: JobStore;
let harness: Harness;
let context: AppContext;
let adminId: number;
let memberId: number;
const ADMIN_TOKEN = "admin-token";
const MEMBER_TOKEN = "member-token";
const PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgo=";

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

function authed(token: string, path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", `${COOKIE_NAME}=${token}`);
	return request(path, { ...init, headers });
}

function mutate(token: string, path: string, body: unknown): Request {
	return authed(token, path, {
		method: "POST",
		headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
		body: JSON.stringify(body),
	});
}

function jsonPost(token: string, path: string, body: unknown): Request {
	return jsonSend(token, "POST", path, body);
}

function jsonSend(token: string, method: string, path: string, body: unknown): Request {
	return authed(token, path, {
		method,
		headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
		body: JSON.stringify(body),
	});
}

// A refusal answers with a status and a single non-empty error message; the wording is not the contract, so the helper asserts the shape and that the message is there, and a case reads the message only when it carries a token the case is about.
async function errorBodyOf(res: Response): Promise<string> {
	const body = await jsonRecord(res);
	expect(Object.keys(body)).toEqual(["error"]);
	const message = requireString(body.error, "error");
	expect(message).not.toBe("");
	return message;
}

// The requeue route delegates to the dispatcher, so these tests install a real one; its admission refuses to start work, which keeps a requeued job queued for the assertion.
function useRealDispatcher(): void {
	context.dispatcher = new QueueDispatcher({
		store: jobs,
		accounts: harness.accounts,
		admission: {
			admit: async () => ({ ok: false, reason: "instance-down", detail: "the instance is not ready" }),
		},
		adapters: { get: () => undefined },
		instance: { status: () => "absent", exclusive: () => false, ensureInstance: async () => makeReady() },
		hub: harness.sse,
		presenter: { queue: () => [] },
		logger: new Logger("error", () => {}, null),
		fetch: harness.fetch.fetch,
		clock: () => Date.now(),
		discardStaged: createStagedInputDiscarder(harness.stagedInputs, jobs),
		config: {
			pollIntervalMs: 1_000_000,
			backoffBaseMs: 0,
			maxAttempts: context.constants.queue.maxAttempts,
		},
	});
}

function linkSecret(link: string): string {
	return new URL(link).username;
}

async function createdJobId(response: Response): Promise<string> {
	const body = await jsonRecord(response);
	const job = requireRecord(body.job, "job");
	return requireString(job.id, "job id");
}

// The status snapshot carries one prerequisite item per check, so a test names the row it reads instead of matching the whole report.
function prerequisiteItemOf(
	prerequisites: unknown,
	name: string,
): { ok: boolean; detail: string } {
	const report = requireRecord(prerequisites, "prerequisites");
	const items = requireArray(report.items, "items").map((item) => requireRecord(item, "item"));
	const found = items.find((item) => item.name === name);
	if (found === undefined) throw new Error(`expected a ${name} prerequisite item`);
	return {
		ok: requireBoolean(found.ok, `${name} ok`),
		detail: requireString(found.detail, `${name} detail`),
	};
}

async function waitFor(predicate: () => boolean, max = 100): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (predicate()) return;
		await immediateSleep(1);
	}
	throw new Error("condition not met");
}

interface StreamChunkReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(): Promise<void>;
}

function streamReader(res: Response): StreamChunkReader {
	const reader = res.body?.getReader();
	if (reader === undefined) throw new Error("expected a response body");
	return reader;
}

async function readStreamChunks(reader: StreamChunkReader, count: number): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for (let i = 0; i < count; i += 1) {
		const chunk = await reader.read();
		if (chunk.done) break;
		text += decoder.decode(chunk.value);
	}
	return text;
}

function seedFiles(): void {
	const encoder = new TextEncoder();
	harness.files.files.set(join(context.paths.host, "bootstrap.sh"), encoder.encode("#!/bin/sh\n"));
	harness.files.files.set(join(context.paths.root, "README.md"), encoder.encode("control plane readme"));
}

function seedOutput(ownerUserId: number = memberId, videoId?: string): { id: number; jobId: string; videoId: string } {
	const job = jobs.enqueue({ ownerUserId, model: "tela", kind: "video", params: {} });
	const id = videoId ?? `video-${job.id}`;
	jobs.setStatus(job.id, "running", { remoteId: id });
	jobs.settle(job.id, "completed", { finishedAt: "2026-01-01T00:10:00.000Z" });
	const output = listOutputs(jobs, { jobId: job.id })[0];
	if (output === undefined) throw new Error("expected a derived output");
	return { id: output.id, jobId: job.id, videoId: id };
}

const ENGINE_API_KEY = "engine-test-key";

function useEngineContent(
	fetchImpl: typeof fetch,
	limits: { maxStreamBytes?: number } = {},
): void {
	context.contentProxy = createContentProxy({
		fetch: fetchImpl,
		baseUrl: () => "http://tela.test",
		apiKey: () => ENGINE_API_KEY,
		maxStreamBytes: limits.maxStreamBytes ?? MAX_MEDIA_BYTES,
		maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
		firstByteTimeoutMs: CONTENT_FIRST_BYTE_TIMEOUT_MS,
	});
}

beforeEach(async () => {
	jobs = createJobStore({ now: () => Date.now() });
	harness = makeContext(jobs);
	context = harness.context;
	registerRoutes(context.router);
	seedFiles();
	const admin = await context.auth.createUser("admin", "secret", true);
	const member = await context.auth.createUser("member", "secret", false);
	adminId = admin.id;
	memberId = member.id;
	grantSession(harness.sessions, adminId, ADMIN_TOKEN);
	grantSession(harness.sessions, memberId, MEMBER_TOKEN);
});

describe("auth gating and csrf", () => {
	test("rejects unauthenticated requests", async () => {
		const res = await context.router.handle(request("/api/status"));
		expect(res.status).toBe(401);
		await errorBodyOf(res);
	});

	test("allows authenticated requests", async () => {
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/status"));
		expect(res.status).toBe(200);
	});

	test("requires the csrf header on mutating routes", async () => {
		const noCsrf = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/queue", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "tela", kind: "t2va", params: { request: {} } }),
			}),
		);
		expect(noCsrf.status).toBe(403);

		const withCsrf = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		expect(withCsrf.status).toBe(201);
	});

	test("enforces admin-only routes", async () => {
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/users"))).status).toBe(403);
		expect((await context.router.handle(authed(ADMIN_TOKEN, "/api/users"))).status).toBe(200);
	});
});

describe("auth routes", () => {
	test("logs in and sets a session cookie", async () => {
		const res = await context.router.handle(
			request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "secret" }),
			}),
		);
		expect(res.status).toBe(200);
		const user = requireRecord((await jsonRecord(res)).user, "login user");
		expect(requireString(user.username, "username")).toBe("admin");
		expect(requireBoolean(user.isAdmin, "isAdmin")).toBe(true);
		expect(res.headers.get("set-cookie")).toContain(`${COOKIE_NAME}=`);
	});

	// The public origin decides the session cookie's Secure flag and the Tela links the dashboard mints.
	test("sets the session cookie Secure on an https origin and leaves it off on a loopback http origin", async () => {
		const loginSetCookieHeader = async (): Promise<string> => {
			const res = await context.router.handle(
				request("/api/auth/login", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ username: "admin", password: "secret" }),
				}),
			);
			return res.headers.get("set-cookie") ?? "";
		};

		expect(await loginSetCookieHeader()).toContain("; Secure");

		context.settings.web.publicOrigin = "http://localhost:8080";
		const local = await loginSetCookieHeader();
		expect(local).toContain(`${COOKIE_NAME}=`);
		expect(local).not.toContain("Secure");
	});

	// A control plane served on loopback over plain http launches and operates an instance, so the links a member's dashboard mints point at that origin.
	test("mints a Tela link at a loopback http origin", async () => {
		context.settings.web.publicOrigin = "http://localhost:8080";

		const minted = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(minted.status).toBe(201);
		const link = requireString((await jsonRecord(minted)).link, "link");
		expect(link).toStartWith("http://");
		expect(link).toEndWith("@localhost:8080/tela");
	});

	test("rejects bad credentials and malformed bodies", async () => {
		const wrong = await context.router.handle(
			request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "nope" }),
			}),
		);
		expect(wrong.status).toBe(401);

		const empty = await context.router.handle(
			request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "" }),
			}),
		);
		expect(empty.status).toBe(400);
	});

	test("locks out after the configured number of failures", async () => {
		for (let i = 0; i < 5; i += 1) {
			await context.router.handle(
				request("/api/auth/login", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ username: "admin", password: "wrong" }),
				}),
			);
		}
		const locked = await context.router.handle(
			request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "secret" }),
			}),
		);
		expect(locked.status).toBe(429);
	});

	test("returns the current session and logs out", async () => {
		const session = await context.router.handle(authed(MEMBER_TOKEN, "/api/auth/session"));
		expect(await session.json()).toMatchObject({ user: { username: "member" } });

		const logout = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/auth/logout", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(logout.status).toBe(200);
		expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/status"))).status).toBe(401);
	});

	test("tells a wrong current password apart from a dead session", async () => {
		// Both answers are a 401, so the page tells a wrong current password from an expired session by the message; the case asserts the wrong-password answer names the password and the two answers read differently.
		const wrong = await context.router.handle(
			jsonPost(MEMBER_TOKEN, "/api/auth/change-password", {
				currentPassword: "not-the-password",
				newPassword: "new-password",
			}),
		);
		const expired = await context.router.handle(
			jsonPost("expired-token", "/api/auth/change-password", {
				currentPassword: "secret",
				newPassword: "new-password",
			}),
		);

		expect(wrong.status).toBe(401);
		expect(expired.status).toBe(401);
		const wrongReason = await errorBodyOf(wrong);
		const expiredReason = await errorBodyOf(expired);
		expect(wrongReason).toContain("password");
		expect(expiredReason).not.toBe(wrongReason);
	});
});

describe("user management", () => {
	test("lists users without password hashes", async () => {
		const res = await context.router.handle(authed(ADMIN_TOKEN, "/api/users"));
		const data = await jsonRecord(res);
		const users = requireArray(data.users, "users");
		expect(users.length).toBe(2);
		expect(requireArray(data.items, "items").length).toBe(2);
		for (const user of users) expect("passwordHash" in requireRecord(user, "user")).toBe(false);
	});

	test("creates, patches, re-passwords, and soft-deletes users", async () => {
		const created = await context.router.handle(
			jsonPost(ADMIN_TOKEN, "/api/users", { username: "carol", password: "carol-password", isAdmin: false }),
		);
		expect(created.status).toBe(201);
		const carolId = requireNumber(
			requireRecord((await jsonRecord(created)).user, "created user").id,
			"carol id",
		);

		const duplicate = await context.router.handle(
			jsonPost(ADMIN_TOKEN, "/api/users", { username: "carol", password: "carol-password" }),
		);
		expect(duplicate.status).toBe(409);

		const patched = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${carolId}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ disabled: true, isAdmin: true }),
			}),
		);
		expect(patched.status).toBe(200);
		expect(await patched.json()).toMatchObject({ user: { disabled: true, isAdmin: true } });

		const password = await context.router.handle(
			jsonPost(ADMIN_TOKEN, `/api/users/${carolId}/password`, { password: "carol-new-password" }),
		);
		expect(password.status).toBe(200);

		const removed = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${carolId}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(removed.status).toBe(200);
		expect(harness.accounts.getUser(carolId)?.disabled).toBe(true);

		const missing = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/users/9999", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(missing.status).toBe(404);
	});

	test("holds a created and a reset password to the same minimum the change-password route enforces", async () => {
		const shortCreate = await context.router.handle(
			jsonPost(ADMIN_TOKEN, "/api/users", { username: "erin", password: "short", isAdmin: false }),
		);
		expect(shortCreate.status).toBe(400);
		await errorBodyOf(shortCreate);
		expect(harness.accounts.getUserByUsername("erin")).toBeNull();

		const shortReset = await context.router.handle(
			jsonPost(ADMIN_TOKEN, `/api/users/${memberId}/password`, { password: "short" }),
		);
		expect(shortReset.status).toBe(400);
		await errorBodyOf(shortReset);

		const reset = await context.router.handle(
			jsonPost(ADMIN_TOKEN, `/api/users/${memberId}/password`, { password: "member-new-password" }),
		);
		expect(reset.status).toBe(200);
	});

	test("ends a disabled account's sessions, so a later re-enable resumes nothing", async () => {
		const disabled = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ disabled: true }),
			}),
		);
		expect(disabled.status).toBe(200);
		const session = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		expect(session.status).toBe(401);

		const enabled = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ disabled: false }),
			}),
		);
		expect(enabled.status).toBe(200);
		// The cookie that was live before the disable still authenticates nothing once the account is back.
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"))).status).toBe(401);
	});

	test("ends the target user's sessions and Tela secret when an admin resets the password", async () => {
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/status"))).status).toBe(200);
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/users"))).status).toBe(403);

		const link = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(link.status).toBe(201);
		const secret = linkSecret(requireString((await jsonRecord(link)).link, "link"));
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(secret))?.id).toBe(memberId);

		const reset = await context.router.handle(
			jsonPost(ADMIN_TOKEN, `/api/users/${memberId}/password`, { password: "member-new-password" }),
		);
		expect(reset.status).toBe(200);

		// A stolen session does not outlive the reset meant to evict it, and the administrator who ran the reset stays signed in.
		expect((await context.router.handle(authed(MEMBER_TOKEN, "/api/status"))).status).toBe(401);
		expect((await context.router.handle(authed(ADMIN_TOKEN, "/api/users"))).status).toBe(200);

		// A Tela link authenticates without a session, so the reset ends that bearer secret as well.
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(secret))).toBeNull();
	});
});

describe("tela links", () => {
	test("admin mints, rotates, and revokes a user link", async () => {
		const created = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(created.status).toBe(201);
		expect(created.headers.get("cache-control")).toBe("no-store");
		const link = requireString((await jsonRecord(created)).link, "link");
		const first = linkSecret(link);
		expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(link).toBe(`https://${first}@control.example:8443/tela`);
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(first))?.id).toBe(memberId);

		const rotated = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(rotated.status).toBe(201);
		const second = linkSecret(requireString((await jsonRecord(rotated)).link, "link"));
		expect(second).not.toBe(first);
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(first))).toBeNull();
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(second))?.id).toBe(memberId);

		const revoked = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}/tela-secret`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(revoked.status).toBe(200);
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(second))).toBeNull();
		expect(harness.accounts.getUser(memberId)?.telaSecretHash).toBeNull();
	});

	test("the minted link takes the scheme of the configured origin", async () => {
		const plain = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			settings: makeSettings({ web: { publicOrigin: "http://203.0.113.10" } }),
		});
		registerRoutes(plain.context.router);
		const created = await plain.context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(created.status).toBe(201);
		const link = requireString((await jsonRecord(created)).link, "link");
		expect(link).toBe(`http://${linkSecret(link)}@203.0.113.10/tela`);
	});

	test("a user rotates and revokes their own link", async () => {
		const created = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(created.status).toBe(201);
		const secret = linkSecret(requireString((await jsonRecord(created)).link, "link"));
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(secret))?.id).toBe(memberId);

		const revoked = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(revoked.status).toBe(200);
		expect(harness.accounts.findUserByTelaSecretHash(hashToken(secret))).toBeNull();
	});

	test("reports only whether a user holds a link and when it was created", async () => {
		const unauthenticated = await context.router.handle(request("/api/users/me/tela-secret"));
		expect(unauthenticated.status).toBe(401);

		const absent = await context.router.handle(authed(MEMBER_TOKEN, "/api/users/me/tela-secret"));
		expect(absent.status).toBe(200);
		expect(await absent.json()).toEqual({ telaSecretCreatedAt: null });

		const created = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(created.status).toBe(201);
		const createdBody = await jsonRecord(created);
		const secret = linkSecret(requireString(createdBody.link, "link"));
		// The mint names the creation time of the secret it minted, so the page that revealed the link can drop it once a read reports another time.
		const mintedAt = requireString(createdBody.telaSecretCreatedAt, "telaSecretCreatedAt");

		const present = await context.router.handle(authed(MEMBER_TOKEN, "/api/users/me/tela-secret"));
		expect(present.status).toBe(200);
		const text = await present.text();
		expect(text).not.toContain(secret);
		expect(text).not.toContain(hashToken(secret));
		expect(requireRecord(JSON.parse(text), "body").telaSecretCreatedAt).toBe(mintedAt);

		// The read answers for the user alone, so another user's live link leaves this one reporting none.
		const adminMint = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${adminId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(adminMint.status).toBe(201);
		const revoked = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/users/me/tela-secret", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(revoked.status).toBe(200);
		const memberAfterRevoke = await context.router.handle(authed(MEMBER_TOKEN, "/api/users/me/tela-secret"));
		expect(await memberAfterRevoke.json()).toEqual({ telaSecretCreatedAt: null });
		const adminRead = await jsonRecord(await context.router.handle(authed(ADMIN_TOKEN, "/api/users/me/tela-secret")));
		expect(typeof adminRead.telaSecretCreatedAt).toBe("string");
	});

	test("lists only link existence and forbids non-admins from managing other users", async () => {
		const forbidden = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/users/${adminId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbidden.status).toBe(403);

		const created = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		const secret = linkSecret(requireString((await jsonRecord(created)).link, "link"));

		const listed = await context.router.handle(authed(ADMIN_TOKEN, "/api/users"));
		const text = await listed.text();
		expect(text).not.toContain(secret);
		expect(text).not.toContain(hashToken(secret));
		const users = requireArray(requireRecord(JSON.parse(text), "body").users, "users");
		const member = requireRecord(
			users.find((candidate) => requireRecord(candidate, "user").username === "member"),
			"member",
		);
		expect(typeof member.telaSecretCreatedAt).toBe("string");
		expect("telaSecretHash" in member).toBe(false);
	});

	test("rejects a link for a disabled user", async () => {
		harness.accounts.updateUser(memberId, { disabled: true });
		const res = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}/tela-secret`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(409);
	});
});

describe("instance routes", () => {
	test("reports absent then a launched instance", async () => {
		const absent = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		expect(await absent.json()).toMatchObject({ status: "absent" });

		const launched = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(launched.status).toBe(202);
		expect(await launched.json()).toMatchObject({ instance: { status: "absent" } });

		const current = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		expect(current.status).toBe(200);
		expect(await current.json()).toMatchObject({ status: "ready", uuid: "uuid-1" });
	});

	test("reports the deadline the idle watchdog would terminate the instance at", async () => {
		const deadline = Date.now() + 900_000;
		harness.watchdog.idleDeadlineValue = deadline;

		const absent = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		expect(await absent.json()).toMatchObject({ idleDeadline: null });

		harness.provisioner.record = makeInstanceRecord();

		const current = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		expect(await current.json()).toMatchObject({
			idleDeadline: new Date(deadline).toISOString(),
			idleTimeoutMs: context.constants.watchdog.idleMinutes * 60_000,
		});
	});

	test("answers a launch while the boot is still running", async () => {
		let releaseBoot: () => void = () => {};
		harness.provisioner.bootGate = new Promise<void>((resolve) => {
			releaseBoot = resolve;
		});

		const launched = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);

		expect(launched.status).toBe(202);
		expect(harness.provisioner.ensureCalls).toBe(1);
		expect(await launched.json()).toMatchObject({ instance: { status: "absent" } });
		expect(harness.provisioner.record?.status).toBe("booting");
		releaseBoot();
		await immediateSleep(0);
	});

	test("answers a restart once the reboot is accepted", async () => {
		harness.provisioner.record = makeInstanceRecord();
		let releaseBoot: () => void = () => {};
		harness.provisioner.bootGate = new Promise<void>((resolve) => {
			releaseBoot = resolve;
		});

		const restarted = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(restarted.status).toBe(202);
		expect(await restarted.json()).toMatchObject({ instance: { status: "booting" } });
		releaseBoot();
		await immediateSleep(0);
	});

	test("answers a restart refusal with the reason the provisioner refused with", async () => {
		const reason = "the instance has been terminated; launch a new one";
		harness.provisioner.restartRefusal = new ProvisionError("conflict", reason);

		const restarted = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(restarted.status).toBe(409);
		expect(await errorBodyOf(restarted)).toContain(reason);
	});

	test("answers a terminate refusal with the reason it failed for instead of a 500", async () => {
		const reason = "terminate failed after 5 attempts";
		harness.provisioner.record = makeInstanceRecord();
		context.provisioner.terminate = async () => {
			throw new ProvisionError("teardown", reason);
		};

		const terminated = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(terminated.status).toBe(409);
		expect(await errorBodyOf(terminated)).toContain(reason);
	});

	test("answers a restart defect with a 500", async () => {
		context.provisioner.startRestart = async () => {
			throw new TypeError("restart bug");
		};

		const crashed = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(crashed.status).toBe(500);
	});

	test("logs a detached launch rejection through the captured logger", async () => {
		const lines: string[] = [];
		const local = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			logger: new Logger("error", (line) => lines.push(line), null),
		});
		registerRoutes(local.context.router);
		local.provisioner.ensureInstance = async () => {
			throw new TypeError("the instance record disappeared while provisioning");
		};

		const launched = await local.context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);

		expect(launched.status).toBe(202);
		await waitFor(() => lines.some((line) => line.includes("instance launch failed")));
		const failure = lines.find((line) => line.includes("instance launch failed"));
		if (failure === undefined) throw new Error("no launch failure log line");
		expect(failure).toContain('"level":"error"');
		expect(failure).toContain('"reason":"the instance record disappeared while provisioning"');
	});

	test("logs a detached restart rejection through the captured logger", async () => {
		const lines: string[] = [];
		const local = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			logger: new Logger("warn", (line) => lines.push(line), null),
		});
		registerRoutes(local.context.router);
		local.provisioner.record = makeInstanceRecord();
		local.provisioner.startRestart = async () => {
			const record = makeInstanceRecord({ status: "booting", readyAt: null });
			local.provisioner.record = record;
			return {
				kind: "restarting",
				settled: (async () => {
					await immediateSleep(0);
					throw new ProvisionError("boot", "the restart boot failed");
				})(),
			};
		};

		const restarted = await local.context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(restarted.status).toBe(202);
		await waitFor(() => lines.some((line) => line.includes("instance restart failed")));
		const failure = lines.find((line) => line.includes("instance restart failed"));
		if (failure === undefined) throw new Error("no restart failure log line");
		expect(failure).toContain('"level":"warn"');
		expect(failure).toContain('"reason":"the restart boot failed"');
	});

	test("lets a member launch, restart, and terminate the shared instance", async () => {
		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(launched.status).toBe(202);
		await immediateSleep(0);

		harness.provisioner.record = makeInstanceRecord();
		let releaseBoot: () => void = () => {};
		harness.provisioner.bootGate = new Promise<void>((resolve) => {
			releaseBoot = resolve;
		});
		const restarted = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(restarted.status).toBe(202);
		expect(await restarted.json()).toMatchObject({ instance: { status: "booting" } });
		releaseBoot();
		await immediateSleep(0);

		const terminated = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(terminated.status).toBe(200);
		expect(await terminated.json()).toEqual({ ok: true });
		expect(harness.watchdog.touches).toBe(3);

		const withoutCsrf = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}),
		);
		expect(withoutCsrf.status).toBe(403);

		const withoutSession = await context.router.handle(
			request("/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(withoutSession.status).toBe(401);
	});

	test("refuses a launch while the instance is live", async () => {
		const refusals: Array<InstanceRecord["status"]> = ["launching", "booting", "ready", "tearing-down"];
		for (const status of refusals) {
			harness.provisioner.record = makeInstanceRecord({ status });
			const launched = await context.router.handle(
				authed(MEMBER_TOKEN, "/api/instance/launch", {
					method: "POST",
					headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
					body: JSON.stringify({}),
				}),
			);
			expect(launched.status).toBe(409);
			await errorBodyOf(launched);
		}
		expect(harness.provisioner.ensureCalls).toBe(0);
	});

	test("refuses a launch whose state changed while the region was checked", async () => {
		harness.massed.inventory = async () => {
			harness.provisioner.record = makeInstanceRecord({ status: "ready" });
			return harness.massed.inventoryResult;
		};

		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: "any" }),
			}),
		);

		expect(launched.status).toBe(409);
		await errorBodyOf(launched);
		expect(harness.provisioner.ensureCalls).toBe(0);
		// A launch refused on the state the inventory read left behind starts nothing, so it must not reset the idle clock the way an admitted launch does.
		expect(harness.watchdog.touches).toBe(0);
	});

	test("launches over a record that settled in error", async () => {
		harness.provisioner.record = makeInstanceRecord({ status: "error", lastError: "bootstrap failed" });

		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);

		expect(launched.status).toBe(202);
		expect(harness.provisioner.ensureCalls).toBe(1);
	});

	test("forwards a launch regionName the product reports capacity in", async () => {
		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: " any " }),
			}),
		);

		expect(launched.status).toBe(202);
		expect(harness.provisioner.ensureRegions).toEqual(["any"]);
	});

	test("refuses a launch regionName the product has no capacity in", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell",
				priceCentsPerHour: 362,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
				regionsWithCapacityAvailable: ["us-west", "eu-central"],
				capacityAvailable: true,
				serversAvailable: 4,
			},
		];

		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: "mars" }),
			}),
		);

		expect(launched.status).toBe(400);
		expect(await errorBodyOf(launched)).toContain("regionName");
		expect(harness.provisioner.ensureCalls).toBe(0);
	});

	test("refuses a launch regionName when the inventory read fails", async () => {
		const failure = "inventory down";
		harness.massed.inventory = async () => {
			throw new MassedTransportError(failure);
		};

		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: "us-west" }),
			}),
		);

		expect(launched.status).toBe(503);
		expect(await errorBodyOf(launched)).toContain(failure);
		expect(harness.provisioner.ensureCalls).toBe(0);
	});

	test("refuses a launch regionName that is not a string", async () => {
		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: 7 }),
			}),
		);

		expect(launched.status).toBe(400);
		await errorBodyOf(launched);
	});

	test("refuses a launch regionName over the length cap", async () => {
		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: "x".repeat(65) }),
			}),
		);

		expect(launched.status).toBe(400);
		await errorBodyOf(launched);
		expect(harness.provisioner.ensureCalls).toBe(0);
	});

	test("drops a launch regionName when no preferred product has capacity", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell",
				priceCentsPerHour: 362,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
				regionsWithCapacityAvailable: [],
				capacityAvailable: false,
				serversAvailable: 0,
			},
		];

		const launched = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ regionName: "unvalidated-region" }),
			}),
		);

		expect(launched.status).toBe(202);
		expect(harness.provisioner.ensureRegions).toEqual([undefined]);
	});

	test("accepts a restart immediately after a previous restart", async () => {
		const local = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions });
		registerRoutes(local.context.router);
		local.provisioner.record = makeInstanceRecord();
		const first = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(first.status).toBe(202);
		await immediateSleep(0);

		local.provisioner.record = makeInstanceRecord();
		const second = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(second.status).toBe(202);
		await immediateSleep(0);
	});

	test("does not touch the watchdog for a refused instance operation", async () => {
		harness.provisioner.record = makeInstanceRecord();
		harness.provisioner.restartRefusal = new ProvisionError(
			"conflict",
			"another instance operation is in progress; try again once it finishes",
		);
		const refusedLaunch = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(refusedLaunch.status).toBe(409);
		const refusedRestart = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/restart", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(refusedRestart.status).toBe(409);
		expect(harness.watchdog.touches).toBe(0);
	});

	test("refuses an instance operation while a password change is pending", async () => {
		harness.accounts.updateUser(memberId, { mustChangePassword: true });

		const refused = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(refused.status).toBe(403);
		await errorBodyOf(refused);
	});

	test("reports availability and balance", async () => {
		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);
		expect(await availability.json()).toMatchObject({
			availability: {
				productName: "gpu_1x_pro_6000_blackwell",
				launchable: true,
				priceCentsPerHour: 362,
				refusal: null,
				inventoryRead: "ok",
				serversAvailable: 3,
			},
		});

		const balance = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/balance"));
		expect(await balance.json()).toMatchObject({ balance: { status: "unavailable" }, spendCents: null });

		harness.billing.balanceResult = { status: "available", cents: 2500 };
		const funded = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/balance"));
		expect(await funded.json()).toMatchObject({
			balance: { status: "available", cents: 2500 },
			spendCents: null,
		});

		const price = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/price"));
		expect(await price.json()).toMatchObject({
			productName: "gpu_1x_pro_6000_blackwell",
			priceCentsPerHour: 362,
		});
	});

	test("reports the first preferred product with capacity as the usable one", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell",
				priceCentsPerHour: 362,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
				regionsWithCapacityAvailable: ["us-west"],
				capacityAvailable: false,
				serversAvailable: 0,
			},
			{
				name: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 350 },
				regionsWithCapacityAvailable: ["eu-central"],
				capacityAvailable: true,
				serversAvailable: 6,
			},
		];

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);
		expect(await availability.json()).toMatchObject({
			availability: {
				productName: "gpu_1x_pro_6000_blackwell_low_storage",
				launchable: true,
				regionsWithCapacityAvailable: ["eu-central"],
				priceCentsPerHour: 219,
			},
		});

		const price = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/price"));
		expect(await price.json()).toMatchObject({
			productName: "gpu_1x_pro_6000_blackwell_low_storage",
			priceCentsPerHour: 219,
		});
	});

	test("reports the servers available across the preferred products", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 350 },
				regionsWithCapacityAvailable: ["eu-central"],
				capacityAvailable: true,
				serversAvailable: 2,
			},
			{
				name: "gpu_1x_pro_6000_blackwell",
				priceCentsPerHour: 362,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
				regionsWithCapacityAvailable: ["us-west"],
				capacityAvailable: true,
				serversAvailable: 5,
			},
		];

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);

		expect(await availability.json()).toMatchObject({
			availability: { serversAvailable: 7, inventoryRead: "ok" },
		});
	});

	test("reports no server count when the inventory read fails", async () => {
		harness.massed.inventory = async () => {
			throw new MassedTransportError("inventory down");
		};

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);

		// A read that failed names the failure and reports no count, so a vendor outage never arrives as a number of servers available.
		expect(await availability.json()).toMatchObject({
			availability: {
				serversAvailable: null,
				inventoryRead: "failed",
				inventoryReadReason: "inventory down",
			},
		});
	});

	test("names every offered product as out of capacity when none has capacity", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 350 },
				regionsWithCapacityAvailable: [],
				capacityAvailable: false,
				serversAvailable: 0,
			},
			{
				name: "gpu_1x_pro_6000_blackwell",
				priceCentsPerHour: 362,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 750 },
				regionsWithCapacityAvailable: [],
				capacityAvailable: false,
				serversAvailable: 0,
			},
		];

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);

		const unavailable = requireRecord((await jsonRecord(availability)).availability, "availability");
		expect(unavailable).toMatchObject({ productName: null, launchable: false, inventoryRead: "ok" });
		// The refusal names every product the deployment asks for, so the operator sees which ones the answer is about.
		const refusal = requireString(unavailable.refusal, "refusal");
		for (const productName of context.constants.massed.productNames) expect(refusal).toContain(productName);
	});

	test("names the preferred products as not offered when the account has none of them", async () => {
		harness.massed.inventoryResult = [];

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);

		const unavailable = requireRecord((await jsonRecord(availability)).availability, "availability");
		expect(unavailable).toMatchObject({ productName: null, launchable: false, inventoryRead: "ok" });
		// The refusal names every product the deployment asks for, so the operator sees which ones the answer is about.
		const refusal = requireString(unavailable.refusal, "refusal");
		for (const productName of context.constants.massed.productNames) expect(refusal).toContain(productName);
	});

	test("pairs each reported price with the product it belongs to", async () => {
		harness.massed.inventoryResult = [
			{
				name: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
				specs: { vcpu: 16, ramGb: 180, localDiskGb: 350 },
				regionsWithCapacityAvailable: ["eu-central"],
				capacityAvailable: true,
				serversAvailable: 6,
			},
		];
		harness.provisioner.record = makeInstanceRecord();

		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);
		expect(await availability.json()).toMatchObject({
			availability: {
				productName: "gpu_1x_pro_6000_blackwell_low_storage",
				priceCentsPerHour: 219,
			},
		});

		const price = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/price"));
		expect(await price.json()).toEqual({
			productName: "gpu_1x_pro_6000_blackwell",
			priceCentsPerHour: 362,
			inventoryReadReason: null,
		});
	});

	test("refuses a terminate with no live instance to tear down", async () => {
		harness.provisioner.record = makeInstanceRecord({
			status: "terminated",
			terminatedAt: "2026-01-01T00:30:00.000Z",
			lastError: "terminate failed: boot timeout",
		});

		const terminated = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(terminated.status).toBe(409);
		await errorBodyOf(terminated);
		expect(harness.watchdog.teardownCalls).toEqual([]);
		expect(harness.provisioner.terminateCalls).toEqual([]);
		expect(harness.tunnels.closed).toBe(0);
		expect(harness.watchdog.touches).toBe(0);
		expect(harness.provisioner.record?.terminatedAt).toBe("2026-01-01T00:30:00.000Z");
		expect(harness.provisioner.record?.lastError).toBe("terminate failed: boot timeout");

		// A failed launch and an out-of-band teardown both settle the record in `error` with the termination time kept, which `current()` still answers as a live record.
		harness.provisioner.record = makeInstanceRecord({
			status: "error",
			terminatedAt: "2026-01-01T00:35:00.000Z",
			lastError: "instance terminated out-of-band",
		});
		const settledError = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(settledError.status).toBe(409);
		await errorBodyOf(settledError);
		expect(harness.watchdog.teardownCalls).toEqual([]);
		expect(harness.provisioner.terminateCalls).toEqual([]);
		expect(harness.tunnels.closed).toBe(0);
		expect(harness.watchdog.touches).toBe(0);
		expect(harness.provisioner.record?.terminatedAt).toBe("2026-01-01T00:35:00.000Z");
		expect(harness.provisioner.record?.lastError).toBe("instance terminated out-of-band");

		harness.provisioner.record = null;
		const absent = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(absent.status).toBe(409);
		expect(harness.watchdog.teardownCalls).toEqual([]);
	});

	test("terminates a launch that is still asking Massed for an instance", async () => {
		harness.provisioner.record = makeInstanceRecord({
			status: "launching",
			uuid: "",
			ip: null,
			osBooted: false,
			active: false,
			readyAt: null,
		});

		const terminated = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(terminated.status).toBe(200);
		expect(await terminated.json()).toEqual({ ok: true });
		expect(harness.watchdog.teardownCalls).toEqual([
			{ reason: "manual terminate", force: true },
		]);
		expect(harness.provisioner.terminateCalls).toEqual(["manual terminate"]);
		expect(harness.watchdog.touches).toBe(1);
		expect(harness.tunnels.closed).toBe(1);
	});

	test("terminates through the exclusive-gated drainAndTeardown", async () => {
		harness.provisioner.record = makeInstanceRecord();
		const res = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ drain: true }),
			}),
		);
		expect(res.status).toBe(200);
		expect(harness.tunnels.closed).toBe(1);
		expect(harness.watchdog.teardownCalls).toEqual([
			{ reason: "manual terminate", force: true },
		]);
		expect(harness.provisioner.terminateCalls).toEqual(["manual terminate"]);
	});

	test("reports a typed drain timeout without terminating or closing tunnels", async () => {
		harness.provisioner.record = makeInstanceRecord();
		harness.watchdog.outcome = {
			kind: "drain-timeout",
			detail: "the running job did not finish within 5s",
		};

		const res = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ drain: true }),
			}),
		);

		expect(res.status).toBe(409);
		await errorBodyOf(res);
		expect(harness.tunnels.closed).toBe(0);
		expect(harness.provisioner.terminateCalls).toHaveLength(0);
		expect(harness.watchdog.touches).toBe(0);
	});

	test("reports the termination time of a record whose instance was already torn down", async () => {
		harness.provisioner.record = makeInstanceRecord({
			status: "error",
			terminatedAt: "2026-01-01T00:06:00.000Z",
			lastError: "instance never registered with Massed",
		});

		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		const view = await jsonRecord(res);

		expect(view.status).toBe("error");
		expect(view.uuid).toBe("uuid-1");
		expect(view.terminatedAt).toBe("2026-01-01T00:06:00.000Z");
	});

	test("reports the failure that settled an instance the control plane tore down", async () => {
		harness.provisioner.record = makeInstanceRecord({
			status: "error",
			lastError: "tela image artifact fetch failed",
		});

		await context.router.handle(
			authed(ADMIN_TOKEN, "/api/instance/terminate", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance"));
		const view = await jsonRecord(res);

		expect(view.status).toBe("absent");
		expect(view.lastError).toBe("tela image artifact fetch failed");
	});

});

describe("queue routes", () => {
	test("submits, lists, reorders, bumps, and cancels jobs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2i",
				params: { request: { prompt: "hello" }, tag: "sunset", prompt: "hello" },
			}),
		);
		expect(created.status).toBe(201);
		const job = requireRecord((await jsonRecord(created)).job, "job");
		const jobId = requireString(job.id, "job id");
		expect(requireString(job.owner, "owner")).toBe("member");
		expect(requireString(job.tag, "tag")).toBe("sunset");

		const list = await context.router.handle(authed(MEMBER_TOKEN, "/api/queue"));
		expect(requireArray((await jsonRecord(list)).jobs, "jobs")).toHaveLength(1);

		const reorder = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${jobId}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ position: 0 }),
			}),
		);
		expect(reorder.status).toBe(200);

		const bump = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${jobId}/bump`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(bump.status).toBe(200);

		const cancelled = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${jobId}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(cancelled.status).toBe(200);
		expect(jobs.get(jobId)?.status).toBe("cancelled");
	});

	test("rejects invalid submissions and enforces max depth", async () => {
		const badModel = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "nope", kind: "x", params: { request: { prompt: "x" } } }),
		);
		expect(badModel.status).toBe(400);

		const badParams = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "x", params: 5 }),
		);
		expect(badParams.status).toBe(400);

		const badRequest = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "x",
				params: { request: "not an object" },
			}),
		);
		expect(badRequest.status).toBe(400);

		const suppliedInputs = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "x",
				params: {
					request: { prompt: "x" },
					inputs: [
						{
							index: 0,
							ref: "victim-staged-input",
							mime: "image/png",
							target: "first_frame",
							ownerUserId: adminId,
						},
					],
				},
			}),
		);
		expect(suppliedInputs.status).toBe(400);

		context.constants.queue.maxDepth = 1;
		await context.router.handle(mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "x", params: { request: { prompt: "x" } } }));
		const full = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "x", params: { request: { prompt: "x" } } }),
		);
		expect(full.status).toBe(429);
	});

	test("the queue path stages the inputs the request carries and discards them with the job", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "x",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		expect(created.status).toBe(201);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		expect(JSON.stringify(job?.params)).not.toContain("base64");
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		expect(harness.stagedInputs.read(ref)).not.toBeNull();
		const listed = await context.router.handle(authed(ADMIN_TOKEN, "/api/jobs"));
		const listedText = await listed.text();
		expect(listedText).toContain(ref);
		const removed = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(removed.status).toBe(200);
		expect(harness.stagedInputs.read(ref)).toBeNull();
	});

	test("releases a failed job's staged inputs and answers the delete as finished, matching the cancel route", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		expect(harness.stagedInputs.read(ref)).not.toBeNull();
		context.queue.settle(id, "failed", { error: "the engine rejected the request" });

		const released = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(released.status).toBe(409);
		await errorBodyOf(released);
		expect(harness.stagedInputs.read(ref)).toBeNull();
		expect(jobs.get(id)?.params.inputs).toBeUndefined();
		expect(jobs.get(id)?.status).toBe("failed");
	});

	test("answers the delete of an already cancelled job as finished instead of success", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		context.queue.settle(id, "cancelled", { error: null, finishedAt: "2026-01-02T00:00:00.000Z" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);

		expect(res.status).toBe(409);
		await errorBodyOf(res);
		expect(jobs.get(id)?.status).toBe("cancelled");
		expect(jobs.get(id)?.deletedAt).toBeNull();
	});

	test("settles a running job the dispatcher does not own instead of refusing forever", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		context.queue.setStatus(id, "running");

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(res.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("cancelled");
	});

	test("only the owner or an admin may cancel", async () => {
		const job = await context.router.handle(
			mutate(ADMIN_TOKEN, "/api/queue", { model: "tela", kind: "x", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(job);
		const forbidden = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(forbidden.status).toBe(403);
		const allowed = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(allowed.status).toBe(200);
	});

	test("answers a member's move of another member's queued job with the shared order and none of its payload", async () => {
		const created = await context.router.handle(
			mutate(ADMIN_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "admin-only-prompt", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		expect(created.status).toBe(201);
		jobs.updateJob(id, { remoteId: "admin-remote-id" });
		const ref = requireString(
			requireRecord(requireArray(jobs.get(id)?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);

		for (const request of [
			authed(MEMBER_TOKEN, `/api/queue/${id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ position: 0 }),
			}),
			authed(MEMBER_TOKEN, `/api/queue/${id}/bump`, { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		]) {
			const res = await context.router.handle(request);
			expect(res.status).toBe(200);
			const body = await jsonRecord(res);
			expect(body.id).toBe(id);
			expect(body.position).toBe(0);
			expect(body.depth).toBe(1);
			expect(Object.keys(body).sort()).toEqual(["depth", "id", "position"]);
			const text = JSON.stringify(body);
			expect(text).not.toContain("admin-only-prompt");
			expect(text).not.toContain(ref);
			expect(text).not.toContain("admin-remote-id");
		}
		expect(jobs.get(id)?.position).toBe(0);
	});

	test("reclaims an interrupted job through the queue delete and releases its staged inputs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		context.queue.setStatus(id, "interrupted", { error: "the control plane restarted" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);

		expect(res.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("cancelled");
		expect(harness.stagedInputs.read(ref)).toBeNull();
		expect(jobs.get(id)?.params.inputs).toBeUndefined();
	});
});

describe("job routes", () => {
	test("lists, details, and logs jobs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);

		const list = await context.router.handle(authed(MEMBER_TOKEN, "/api/jobs?model=tela"));
		expect(requireArray((await jsonRecord(list)).jobs, "jobs")).toHaveLength(1);

		const detail = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${id}`));
		expect(await detail.json()).toMatchObject({ id, outputs: [] });

		const log = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${id}/log`));
		const lines = requireArray((await jsonRecord(log)).lines, "lines");
		expect(lines.length).toBeGreaterThan(0);

		const missing = await context.router.handle(authed(MEMBER_TOKEN, "/api/jobs/nope"));
		expect(missing.status).toBe(404);
	});

	test("shows a member only their own jobs on the queue and job read routes", async () => {
		const adminJob = await context.router.handle(
			mutate(ADMIN_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "an admin prompt" } },
			}),
		);
		const adminJobId = await createdJobId(adminJob);
		const memberJob = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "a member prompt" } },
			}),
		);
		const memberJobId = await createdJobId(memberJob);

		const jobIds = async (request: Request): Promise<string[]> => {
			const body = await jsonRecord(await context.router.handle(request));
			return requireArray(body.jobs, "jobs").map((entry) =>
				requireString(requireRecord(entry, "job").id, "job id"),
			);
		};

		expect(await jobIds(authed(MEMBER_TOKEN, "/api/jobs"))).toEqual([memberJobId]);
		expect(await jobIds(authed(MEMBER_TOKEN, "/api/queue"))).toEqual([memberJobId]);
		expect(await jobIds(authed(MEMBER_TOKEN, `/api/jobs?owner=${adminId}`))).toEqual([]);
		expect(await jobIds(authed(ADMIN_TOKEN, "/api/jobs"))).toEqual([adminJobId, memberJobId]);

		const detail = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${adminJobId}`));
		expect(detail.status).toBe(403);
		expect(await detail.text()).not.toContain("an admin prompt");

		const log = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${adminJobId}/log`));
		expect(log.status).toBe(403);

		const ownDetail = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${memberJobId}`));
		expect(ownDetail.status).toBe(200);
	});

	test("cancels a job via the dispatcher", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		expect(harness.dispatcher.cancelled).toContain(id);
		expect(jobs.get(id)?.status).toBe("cancelled");
	});

	test("settles a running job the dispatcher does not own when cancelled through the job route", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		context.queue.setStatus(id, "running");

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(res.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("cancelled");
	});

	test("emits a queue update when a job is cancelled through the job route", async () => {
		const job = jobs.enqueue({ ownerUserId: memberId, model: "tela", kind: "t2va", params: { request: { prompt: "x" } } });
		const id = job.id;
		const reader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		try {
			expect(await readStreamChunks(reader, 1)).toContain(": connected");
			const res = await context.router.handle(
				authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
					method: "POST",
					headers: { [CSRF_HEADER]: "1" },
				}),
			);
			expect(res.status).toBe(200);
			const text = await readStreamChunks(reader, 1);
			expect(text).toContain("queue.updated");
			expect(text).toContain(id);
			expect(text).toContain("cancelled");
		} finally {
			await reader.cancel();
		}
	});

	test("requeues an interrupted job and increments the attempt", async () => {
		useRealDispatcher();
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		context.queue.setStatus(id, "interrupted", { attempt: 1 });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("queued");
		expect(jobs.get(id)?.attempt).toBe(2);
	});

	test("fails a requeue at the attempt cap", async () => {
		useRealDispatcher();
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		context.queue.setStatus(id, "interrupted", { attempt: context.constants.queue.maxAttempts - 1 });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("failed");
	});

	test("a requeued job keeps the staged inputs it still needs and a capped one releases them", async () => {
		useRealDispatcher();
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		expect(harness.stagedInputs.read(ref)).not.toBeNull();

		context.queue.setStatus(id, "interrupted", { attempt: 1, error: "the engine died" });
		const requeued = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(requeued.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("queued");
		expect(harness.stagedInputs.read(ref)).not.toBeNull();

		context.queue.setStatus(id, "interrupted", { attempt: context.constants.queue.maxAttempts - 1 });
		const capped = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(capped.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("failed");
		expect(harness.stagedInputs.read(ref)).toBeNull();
		const cappedJob = requireRecord(requireRecord(await capped.json(), "response body").job, "job");
		expect(requireRecord(cappedJob.params, "params")).not.toHaveProperty("inputs");
	});

	test("refuses to requeue a failed job whose staged inputs were released", async () => {
		useRealDispatcher();
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		context.queue.settle(id, "failed", { error: "the engine rejected the request" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("failed");
	});

	test("asks the dispatcher to stop a running job and keeps it running with its staged inputs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		context.queue.setStatus(id, "running");
		harness.dispatcher.activeJobIds.add(id);

		const cancelled = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(cancelled.status).toBe(409);
		expect(harness.dispatcher.cancelled).toContain(id);
		expect(jobs.get(id)?.status).toBe("running");
		expect(harness.stagedInputs.read(ref)).not.toBeNull();

		const deleted = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(deleted.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("running");
		expect(harness.stagedInputs.read(ref)).not.toBeNull();
	});

	test("cancels an interrupted job and releases its staged inputs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		context.queue.setStatus(id, "interrupted", { error: "the control plane restarted" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(res.status).toBe(200);
		expect(jobs.get(id)?.status).toBe("cancelled");
		expect(harness.stagedInputs.read(ref)).toBeNull();
		expect(jobs.get(id)?.params.inputs).toBeUndefined();

		const again = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(again.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("cancelled");

		const finishedJob = jobs.enqueue({
			ownerUserId: memberId,
			model: "tela",
			kind: "t2va",
			params: { request: { prompt: "x" } },
		});
		context.queue.settle(finishedJob.id, "completed", { finishedAt: "2026-01-02T00:00:00.000Z" });
		const refused = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${finishedJob.id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(refused.status).toBe(409);
		expect(jobs.get(finishedJob.id)?.status).toBe("completed");
	});

	test("releases a finished job's staged inputs through the cancel route", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x", first_frame: PNG_DATA_URI } },
			}),
		);
		const id = await createdJobId(created);
		const job = jobs.get(id);
		const ref = requireString(
			requireRecord(requireArray(job?.params.inputs, "params.inputs")[0], "inputs[0]").ref,
			"ref",
		);
		context.queue.settle(id, "failed", { error: "the engine rejected the request" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(res.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("failed");
		expect(harness.stagedInputs.read(ref)).toBeNull();
		expect(jobs.get(id)?.params.inputs).toBeUndefined();
	});

	test("refuses to requeue a completed job", async () => {
		useRealDispatcher();
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "tela",
				kind: "t2va",
				params: { request: { prompt: "x" } },
			}),
		);
		const id = await createdJobId(created);
		context.queue.setStatus(id, "running", { remoteId: "video-1" });
		context.queue.settle(id, "completed", { finishedAt: "2026-01-02T00:00:00.000Z" });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);

		expect(res.status).toBe(409);
		expect(jobs.get(id)?.status).toBe("completed");
	});

	test("rejects requeueing a queued job", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "tela", kind: "t2va", params: { request: { prompt: "x" } } }),
		);
		const id = await createdJobId(created);
		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(409);
	});
});

describe("output routes", () => {
	test("lists derived outputs with filters and cross-user visibility", async () => {
		const seeded = seedOutput();
		const all = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs"));
		const outputs = requireArray((await jsonRecord(all)).outputs, "outputs");
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toMatchObject({
			id: seeded.id,
			jobId: seeded.jobId,
			ownerUserId: memberId,
			owner: "member",
			model: "tela",
			filename: `${seeded.jobId}.mp4`,
			mime: "video/mp4",
			sizeBytes: null,
			state: "available",
		});

		const byUser = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?owner=member"));
		expect(requireArray((await jsonRecord(byUser)).outputs, "outputs")).toHaveLength(1);
		const byModel = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?model=tela"));
		expect(requireArray((await jsonRecord(byModel)).outputs, "outputs")).toHaveLength(1);
		const byState = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?status=available"));
		expect(requireArray((await jsonRecord(byState)).outputs, "outputs")).toHaveLength(1);
		// An output the control plane derives from a completed job always reads available, so the state a removed collect path used to report is refused rather than silently matching nothing.
		const goneState = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?status=lost"));
		expect(goneState.status).toBe(400);

		const detail = await context.router.handle(authed(ADMIN_TOKEN, `/api/outputs/${seeded.id}`));
		expect(await detail.json()).toMatchObject({ id: seeded.id, owner: "member" });
	});

	test("deletes an output for its owner or an admin and keeps the job in the list", async () => {
		const owned = seedOutput();
		const ownerRes = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/outputs/${owned.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(ownerRes.status).toBe(200);
		expect(listOutputs(jobs, { jobId: owned.jobId })).toEqual([]);
		expect(jobs.get(owned.jobId)?.status).toBe("completed");

		const adminOwned = seedOutput(adminId);
		const adminRes = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/outputs/${adminOwned.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(adminRes.status).toBe(200);
		expect(listOutputs(jobs, { jobId: adminOwned.jobId })).toEqual([]);
		expect(jobs.get(adminOwned.jobId)?.status).toBe("completed");
	});

	test("rejects deleting an output owned by another non-admin", async () => {
		const owned = seedOutput(adminId);
		const forbiddenRes = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/outputs/${owned.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbiddenRes.status).toBe(403);
		expect(listOutputs(jobs, { jobId: owned.jobId })).toHaveLength(1);
	});

	test("proxies available content with its own download headers", async () => {
		const seeded = seedOutput(memberId, "video-1");
		const captured: Array<{ url: string; authorization: string | null; headers: string[] }> = [];
		useEngineContent(
			defineFetch(async (input, init) => {
				const headers = new Headers(init?.headers);
				captured.push({
					url: requestUrl(input),
					authorization: headers.get("authorization"),
					headers: [...headers.keys()],
				});
				return new Response("video-bytes", {
					headers: {
						"content-type": "text/html",
						"set-cookie": "session=engine",
						"content-encoding": "gzip",
					},
				});
			}),
		);

		const content = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${seeded.id}/content`));

		expect(content.status).toBe(200);
		expect(content.headers.get("content-type")).toBe("video/mp4");
		expect(content.headers.get("content-disposition")).toBe(`attachment; filename="${seeded.jobId}.mp4"`);
		expect(content.headers.get("x-content-type-options")).toBe("nosniff");
		expect(content.headers.get("set-cookie")).toBeNull();
		expect(content.headers.get("content-encoding")).toBeNull();
		expect(await content.text()).toBe("video-bytes");
		expect(captured).toEqual([
			{
				url: "http://tela.test/v1/videos/video-1/content",
				authorization: `Bearer ${ENGINE_API_KEY}`,
				headers: ["authorization"],
			},
		]);
		expect(harness.watchdog.touches).toBe(1);
	});

	test("answers content for an admin as well as the owner", async () => {
		const seeded = seedOutput(memberId, "video-admin");
		useEngineContent(defineFetch(async () => new Response("video-bytes")));

		const res = await context.router.handle(authed(ADMIN_TOKEN, `/api/outputs/${seeded.id}/content`));

		expect(res.status).toBe(200);
		expect(await res.text()).toBe("video-bytes");
	});

	test("answers the control plane's own conditions apart from a video that is gone", async () => {
		const missingKey = seedOutput();
		context.contentProxy = createContentProxy({
			fetch: defineFetch(async () => new Response("video-bytes")),
			baseUrl: () => "http://tela.test",
			apiKey: () => null,
			maxStreamBytes: MAX_MEDIA_BYTES,
			maxConcurrentStreams: MAX_CONCURRENT_CONTENT_STREAMS,
			firstByteTimeoutMs: CONTENT_FIRST_BYTE_TIMEOUT_MS,
		});
		const keyless = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${missingKey.id}/content`));
		expect(keyless.status).toBe(503);
		expect(requireString((await jsonRecord(keyless)).error, "error")).toContain("engine API key");

		const unreachable = seedOutput();
		useEngineContent(
			defineFetch(async () => {
				throw new TypeError("connection refused");
			}),
		);
		const failed = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${unreachable.id}/content`));
		expect(failed.status).toBe(502);
		expect(requireString((await jsonRecord(failed)).error, "error")).toContain("connection refused");

		const abandoned = seedOutput();
		useEngineContent(defineFetch(async () => new Response("video-bytes")));
		const client = new AbortController();
		const req = authed(MEMBER_TOKEN, `/api/outputs/${abandoned.id}/content`);
		client.abort();
		Object.defineProperty(req, "signal", { value: client.signal });
		const stopped = await context.router.handle(req);
		expect(stopped.status).toBe(499);
	});

	test("refuses another member's content request before asking the engine", async () => {
		const seeded = seedOutput(adminId, "video-admin");
		let upstreamCalls = 0;
		useEngineContent(
			defineFetch(async () => {
				upstreamCalls += 1;
				return new Response("video-bytes");
			}),
		);

		const res = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${seeded.id}/content`));

		expect(res.status).toBe(403);
		expect(upstreamCalls).toBe(0);
	});

	test("answers unavailable with the reason when the engine no longer holds the video", async () => {
		const seeded = seedOutput();
		useEngineContent(defineFetch(async () => new Response("", { status: 404 })));

		const res = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${seeded.id}/content`));

		expect(res.status).toBe(410);
		expect(requireString((await jsonRecord(res)).error, "error")).toContain("no longer");
		expect(jobs.get(seeded.jobId)?.status).toBe("completed");
	});

	test("refuses to stream a video larger than the media cap", async () => {
		const seeded = seedOutput();
		useEngineContent(
			defineFetch(async () =>
				new Response("video-bytes", { headers: { "content-length": "99" } }),
			),
			{ maxStreamBytes: 10 },
		);

		const res = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${seeded.id}/content`));

		expect(res.status).toBe(500);
		expect(requireString((await jsonRecord(res)).error, "error")).toContain("MiB");
	});

	test("hides another member's outputs from the list and the detail route", async () => {
		const mine = seedOutput(memberId);
		const others = seedOutput(adminId);

		const listed = await context.router.handle(authed(MEMBER_TOKEN, "/api/outputs"));
		const visible = requireArray((await jsonRecord(listed)).outputs, "outputs");
		expect(visible.map((entry) => requireNumber(requireRecord(entry, "output").id, "id"))).toEqual([mine.id]);

		const askedForOther = await context.router.handle(authed(MEMBER_TOKEN, "/api/outputs?owner=admin"));
		expect(requireArray((await jsonRecord(askedForOther)).outputs, "outputs")).toEqual([]);

		const detail = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${others.id}`));
		expect(detail.status).toBe(403);

		const ownDetail = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${mine.id}`));
		expect(ownDetail.status).toBe(200);

		const adminList = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs"));
		expect(requireArray((await jsonRecord(adminList)).outputs, "outputs")).toHaveLength(2);
	});

	test("keeps the engine video id and any stored path out of the output views", async () => {
		const seeded = seedOutput(memberId, "engine-video-id");
		jobs.updateJob(seeded.jobId, { params: { request: { prompt: "x" } } });

		const listed = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs"));
		const detail = await context.router.handle(authed(ADMIN_TOKEN, `/api/outputs/${seeded.id}`));
		const jobDetail = requireRecord(await (await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${seeded.jobId}`))).json(), "job view");
		const outputs = requireArray(jobDetail.outputs, "job outputs");
		for (const body of [await listed.json(), await detail.json(), outputs]) {
			const text = JSON.stringify(body);
			expect(text).not.toContain("videoId");
			expect(text).not.toContain("localPath");
			expect(text).not.toContain("engine-video-id");
		}
	});
});

describe("status", () => {
	test("returns a status snapshot", async () => {
		harness.hostStatus.report = {
			ready: true,
			guardOk: true,
			admit: true,
			models: [
				{
					name: "tela",
					container: "tela",
					port: 8765,
					running: true,
					health: "ok",
					vramUsedMb: 81920,
					vramUsedGb: 80,
				},
			],
		};
		harness.provisioner.record = makeReady();
		context.prerequisites.set({
			ok: false,
			checkedAt: "2026-01-01T00:00:00.000Z",
			items: [{ name: "token", ok: false, detail: "rejected" }],
		});
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/status"));
		const snapshot = await jsonRecord(res);
		const instance = requireRecord(snapshot.instance, "instance");
		expect(requireString(instance.status, "status")).toBe("ready");
		expect(requireArray(snapshot.models, "models")).toHaveLength(1);
		expect(requireNumber(snapshot.queueDepth, "queueDepth")).toBe(0);
		expect(requireNumber(snapshot.pendingJobs, "pendingJobs")).toBe(0);
		expect(requireNumber(snapshot.runningJobs, "runningJobs")).toBe(0);
		expect(requireNumber(snapshot.interruptedJobs, "interruptedJobs")).toBe(0);
		const prerequisites = requireRecord(snapshot.prerequisites, "prerequisites");
		expect(requireBoolean(prerequisites.ok, "ok")).toBe(false);
		expect(requireArray(prerequisites.items, "items")).toHaveLength(1);
	});

	test("counts every user's work for a member who owns none of it", async () => {
		jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: { request: {} } });
		const running = jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: { request: {} } });
		jobs.setStatus(running.id, "running");
		const interrupted = jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: { request: {} } });
		jobs.setStatus(interrupted.id, "interrupted");
		// The member's own queue is empty, so a confirmation that read the queue the page holds would report an idle shared instance while the admin's job runs.
		const ownQueue = await jsonRecord(await context.router.handle(authed(MEMBER_TOKEN, "/api/queue")));
		expect(requireArray(ownQueue.jobs, "jobs")).toHaveLength(0);
		const snapshot = await jsonRecord(await context.router.handle(authed(MEMBER_TOKEN, "/api/status")));
		expect(requireNumber(snapshot.queueDepth, "queueDepth")).toBe(1);
		expect(requireNumber(snapshot.runningJobs, "runningJobs")).toBe(1);
		// The interrupted job is a state of its own, so the individual count separates it from the queued job that pendingJobs also totals.
		expect(requireNumber(snapshot.interruptedJobs, "interruptedJobs")).toBe(1);
		expect(requireNumber(snapshot.pendingJobs, "pendingJobs")).toBe(3);
	});

	// The host status read is an SSH probe that can take its whole timeout against an instance that stopped answering, which is when the Restart and Terminate confirmations are reached, so their read leaves it out and answers with the counts alone.
	test("answers the shared work counts without waiting on the host status probe", async () => {
		harness.provisioner.record = makeReady();
		jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: { request: {} } });
		const interrupted = jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: { request: {} } });
		jobs.setStatus(interrupted.id, "interrupted");
		harness.hostStatus.status = () => new Promise<never>(() => {});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const res = await Promise.race([
			context.router.handle(authed(MEMBER_TOKEN, "/api/status?host=skip")),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("the status read waited on the host status probe")), 250);
			}),
		]);
		if (timer !== undefined) clearTimeout(timer);
		const snapshot = await jsonRecord(res);
		expect(res.status).toBe(200);
		expect(requireNumber(snapshot.queueDepth, "queueDepth")).toBe(1);
		expect(requireNumber(snapshot.runningJobs, "runningJobs")).toBe(0);
		expect(requireNumber(snapshot.interruptedJobs, "interruptedJobs")).toBe(1);
		expect(requireNumber(snapshot.pendingJobs, "pendingJobs")).toBe(2);
		expect(requireArray(snapshot.models, "models")).toHaveLength(0);
	});
});

function makeReady(): InstanceRecord {
	return {
		uuid: "uuid-1",
		name: "tela-control-test",
		productName: "gpu_1x_pro_6000_blackwell",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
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
	};
}

describe("sse events", () => {
	test("opens a stream for authenticated users", async () => {
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/events"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const reader = res.body?.getReader();
		expect(reader).toBeDefined();
		const chunk = await reader?.read();
		expect(new TextDecoder().decode(chunk?.value)).toContain(": connected");
		await reader?.cancel();
	});

	// Ending a session closes the event stream: a stream opened before the logout delivers nothing more and is closed rather than left receiving the shared instance's events under a cookie that no longer authenticates.
	test("closes the event stream of a session that signed out", async () => {
		const memberReader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		expect(await readStreamChunks(memberReader, 1)).toContain(": connected");

		const out = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/auth/logout", { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(out.status).toBe(200);
		context.sse.emit({ type: "instance.status", status: "ready" });

		expect(await memberReader.read()).toMatchObject({ done: true });
		expect(context.sse.subscriberCount).toBe(0);
	});

	test("closes the event stream of an account an administrator disabled", async () => {
		const memberReader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		expect(await readStreamChunks(memberReader, 1)).toContain(": connected");

		const patched = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${memberId}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ disabled: true }),
			}),
		);
		expect(patched.status).toBe(200);
		context.sse.emit({ type: "instance.status", status: "ready" });

		expect(await memberReader.read()).toMatchObject({ done: true });
		expect(context.sse.subscriberCount).toBe(0);
	});

	test("rejects unauthenticated streams", async () => {
		const res = await context.router.handle(request("/api/events"));
		expect(res.status).toBe(401);
	});

	test("streams a member only their own jobs and an admin every job", async () => {
		const memberReader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		const adminReader = streamReader(await context.router.handle(authed(ADMIN_TOKEN, "/api/events")));
		try {
			expect(await readStreamChunks(memberReader, 1)).toContain(": connected");
			expect(await readStreamChunks(adminReader, 1)).toContain(": connected");
			await context.router.handle(
				mutate(ADMIN_TOKEN, "/api/queue", {
					model: "tela",
					kind: "t2va",
					params: { request: { prompt: "an admin prompt" } },
				}),
			);
			await context.router.handle(
				mutate(MEMBER_TOKEN, "/api/queue", {
					model: "tela",
					kind: "t2va",
					params: { request: { prompt: "a member prompt" } },
				}),
			);
			const memberText = await readStreamChunks(memberReader, 2);
			const adminText = await readStreamChunks(adminReader, 2);
			expect(memberText).not.toContain("an admin prompt");
			expect(memberText).toContain("a member prompt");
			expect(adminText).toContain("an admin prompt");
			expect(adminText).toContain("a member prompt");
		} finally {
			await memberReader.cancel();
			await adminReader.cancel();
		}
	});

	test("applies the owner filter to the event stream", async () => {
		const adminReader = streamReader(
			await context.router.handle(authed(ADMIN_TOKEN, `/api/events?owner=${memberId}`)),
		);
		try {
			expect(await readStreamChunks(adminReader, 1)).toContain(": connected");
			await context.router.handle(
				mutate(ADMIN_TOKEN, "/api/queue", {
					model: "tela",
					kind: "t2va",
					params: { request: { prompt: "an admin prompt" } },
				}),
			);
			await context.router.handle(
				mutate(MEMBER_TOKEN, "/api/queue", {
					model: "tela",
					kind: "t2va",
					params: { request: { prompt: "a member prompt" } },
				}),
			);
			const text = await readStreamChunks(adminReader, 2);
			expect(text).not.toContain("an admin prompt");
			expect(text).toContain("a member prompt");
		} finally {
			await adminReader.cancel();
		}
	});

	test("applies the ownership rule to every job and output event on the stream", async () => {
		const memberReader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		const adminReader = streamReader(await context.router.handle(authed(ADMIN_TOKEN, "/api/events")));
		try {
			expect(await readStreamChunks(memberReader, 1)).toContain(": connected");
			expect(await readStreamChunks(adminReader, 1)).toContain(": connected");
			const adminJob = jobs.enqueue({ ownerUserId: adminId, model: "tela", kind: "t2va", params: {} });
			const memberJob = jobs.enqueue({ ownerUserId: memberId, model: "tela", kind: "t2va", params: {} });
			context.sse.emit({
				type: "job.updated",
				jobId: adminJob.id,
				status: "failed",
				admittedAt: null,
				startedAt: null,
				finishedAt: null,
				error: "the admin job failed",
			});
			context.sse.emit({ type: "job.progress", jobId: adminJob.id, current: 1, total: 2, step: "the admin step" });
			context.sse.emit({
				type: "admission",
				jobId: adminJob.id,
				ok: false,
				reason: "vram",
				detail: "the admin admission detail",
			});
			context.sse.emit({
				type: "output.updated",
				output: {
					id: 1,
					jobId: adminJob.id,
					ownerUserId: adminId,
					owner: "admin",
					model: "tela",
					filename: "admin-clip.mp4",
					mime: "video/mp4",
					sizeBytes: 8,
					state: "available",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			});
			context.sse.emit({
				type: "job.updated",
				jobId: memberJob.id,
				status: "running",
				admittedAt: null,
				startedAt: null,
				finishedAt: null,
				error: null,
			});

			const memberText = await readStreamChunks(memberReader, 1);
			expect(memberText).toContain(memberJob.id);
			expect(memberText).not.toContain(adminJob.id);
			expect(memberText).not.toContain("admin");

			const adminText = await readStreamChunks(adminReader, 5);
			expect(adminText).toContain(adminJob.id);
			expect(adminText).toContain("the admin job failed");
			expect(adminText).toContain("the admin admission detail");
			expect(adminText).toContain("admin-clip.mp4");
			expect(adminText).toContain(memberJob.id);
		} finally {
			await memberReader.cancel();
			await adminReader.cancel();
		}
	});

	test("carries derived outputs on the stream without their engine video id", async () => {
		const memberReader = streamReader(await context.router.handle(authed(MEMBER_TOKEN, "/api/events")));
		try {
			expect(await readStreamChunks(memberReader, 1)).toContain(": connected");
			const seeded = seedOutput(memberId, "secret-video-id");
			const output = listOutputs(jobs, { jobId: seeded.jobId })[0];
			if (output === undefined) throw new Error("expected a derived output");
			context.sse.emit({ type: "output.updated", output: outputView(output, "member") });

			const text = await readStreamChunks(memberReader, 1);
			expect(text).toContain("output.updated");
			expect(text).toContain(`${seeded.jobId}.mp4`);
			expect(text).not.toContain("secret-video-id");
			expect(text).not.toContain("videoId");
			expect(text).not.toContain("localPath");

			// A queue snapshot names the same output, and it drops the engine video id and stored path from the output view as well.
			const queued = jobs.enqueue({ ownerUserId: memberId, model: "tela", kind: "t2va", params: { request: {} } });
			const bumped = await context.router.handle(
				authed(MEMBER_TOKEN, `/api/queue/${queued.id}/bump`, {
					method: "POST",
					headers: { [CSRF_HEADER]: "1" },
				}),
			);
			expect(bumped.status).toBe(200);
			const queueText = await readStreamChunks(memberReader, 1);
			expect(queueText).toContain("queue.updated");
			expect(queueText).toContain(`${seeded.jobId}.mp4`);
			expect(queueText).not.toContain("localPath");
			expect(queueText).not.toContain("videoId");
		} finally {
			await memberReader.cancel();
		}
	});
});

describe("settings and secrets routes", () => {
	let local: Harness;
	let settingsStore: RuntimeSettingsStore;
	let secrets: MemorySecretsStore;
	const SETTINGS_ADMIN = "settings-admin-token";

	beforeEach(async () => {
		secrets = new MemorySecretsStore();
		settingsStore = makeRuntimeSettingsStore(makeConfigFiles(), secrets);
		local = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,  settingsStore, secrets });
		registerRoutes(local.context.router);
		const admin = await local.context.auth.createUser("settings-admin", "secret", true);
		grantSession(local.sessions, admin.id, SETTINGS_ADMIN);
	});

	test("returns the runtime settings for admins", async () => {
		const res = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings"));
		expect(res.status).toBe(200);
		const data = await jsonRecord(res);
		expect(requireRecord(data.runtime, "runtime")).toEqual({
			web: { publicOrigin: "http://localhost" },
			massed: { extraSshKeyName: null },
			tela: {
				loraUrl: null,
				loraStrength: 1.0,
				sampler: "lcm",
				sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
				steps: null,
				shift: null,
				cfg: null,
			},
		});
	});

	test("updates runtime settings and rejects invalid patches", async () => {
		const ok = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				massed: { extraSshKeyName: "laptop" },
			}),
		);
		expect(ok.status).toBe(200);
		expect(settingsStore.runtime().web.publicOrigin).toBe("https://control.example");
		expect(settingsStore.runtime().massed.extraSshKeyName).toBe("laptop");
		expect(settingsStore.runtime().tela).toEqual(defaultRuntimeSettings().tela);

		const bad = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "not-an-origin" },
			}),
		);
		expect(bad.status).toBe(400);
	});

	test("applies a write sent back in the runtime envelope GET returns", async () => {
		const get = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings"));
		const envelope = await jsonRecord(get);
		const runtime = requireRecord(envelope.runtime, "runtime");
		requireRecord(runtime.web, "web").publicOrigin = "https://control.example";
		requireRecord(runtime.massed, "massed").extraSshKeyName = "laptop";

		const res = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", envelope),
		);
		expect(res.status).toBe(200);
		expect(settingsStore.runtime().web.publicOrigin).toBe("https://control.example");
		expect(settingsStore.runtime().massed.extraSshKeyName).toBe("laptop");
	});

	test("saves a blank sampler and sigma schedule as null alongside steps, shift, and cfg", async () => {
		const ok = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				tela: {
					sampler: "",
					sigmaKnots: null,
					steps: "28",
					shift: "12/3",
					cfg: "3.5",
				},
			}),
		);

		expect(ok.status).toBe(200);
		expect(settingsStore.runtime().tela).toEqual({
			loraUrl: null,
			loraStrength: 1.0,
			sampler: null,
			sigmaKnots: null,
			steps: 28,
			shift: "12/3",
			cfg: 3.5,
		});
	});

	test("refuses steps beside a sigma schedule", async () => {
		const conflict = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				tela: { steps: 28, sigmaKnots: "1.0,0.0" },
			}),
		);

		expect(conflict.status).toBe(400);
	});

	test("saves the normalized LoRA link and rejects a link outside huggingface.co", async () => {
		const example = "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors";
		const ok = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				tela: { loraUrl: ` ${example} ` },
			}),
		);

		expect(ok.status).toBe(200);
		expect(settingsStore.runtime().tela.loraUrl).toBe(example);

		const bad = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				tela: { loraUrl: "https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors" },
			}),
		);

		expect(bad.status).toBe(400);
		expect(settingsStore.runtime().tela.loraUrl).toBe(example);
	});

	test("reports a settings store write failure to the client with its redacted reason", async () => {
		const failing = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			settingsStore: {
				get: () => makeSettings(),
				runtime: () => defaultRuntimeSettings(),
				update: () => {
					throw new Error("settings write failed: token=settings-store-token");
				},
				controlKeyPublicLine: () => null,
				setControlKeyPublicLine: () => {},
			},
		});
		registerRoutes(failing.context.router);

		const res = await failing.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
			}),
		);

		expect(res.status).toBe(500);
		const error = requireString((await jsonRecord(res)).error, "error");
		expect(error).toContain("settings write failed");
		expect(error).not.toContain("settings-store-token");
	});

	test("rejects a write whose top-level key is neither web, massed, nor the runtime envelope", async () => {
		const before = settingsStore.runtime();
		const unknown = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				web: { publicOrigin: "https://control.example" },
				watchdog: { idleMinutes: 5 },
			}),
		);
		expect(unknown.status).toBe(400);
		const unknownMessage = requireString((await jsonRecord(unknown)).error, "error");
		expect(unknownMessage).toContain('"watchdog"');
		expect(settingsStore.runtime()).toEqual(before);

		const mixed = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				runtime: { massed: { extraSshKeyName: "laptop" } },
				massed: { extraSshKeyName: "laptop" },
			}),
		);
		expect(mixed.status).toBe(400);
		const mixedMessage = requireString((await jsonRecord(mixed)).error, "error");
		expect(mixedMessage).toContain('"massed"');
		expect(settingsStore.runtime()).toEqual(before);
	});

	test("tests a candidate secret before storing it and reports each failed check of its own", async () => {
		const credentials = new FakeCredentialTester();
		const tested = makeContext(jobs, {
			accounts: harness.accounts,
			sessions: harness.sessions,
			settingsStore,
			secrets,
			credentials,
		});
		registerRoutes(tested.context.router);
		credentials.failures = [
			{ key: "token", check: "token", detail: "Massed rejected the token" },
			{
				key: "billing",
				check: "billing",
				detail: 'Massed refused the account billing read: the API token needs the account\'s "View billing" permission',
			},
		];

		const refused = await tested.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/massedToken", { value: "candidate.api_key" }),
		);

		expect(refused.status).toBe(400);
		const body = await jsonRecord(refused);
		expect(requireString(body.error, "error")).toContain("not saved");
		expect(requireArray(body.failures, "failures")).toEqual(credentials.failures);
		expect(secrets.has("massedToken")).toBe(false);

		secrets.write("massedToken", "stored.api_key");
		credentials.failures = [];
		const saved = await tested.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/massedToken", { value: "candidate.api_key" }),
		);

		expect(saved.status).toBe(200);
		expect(secrets.read("massedToken")).toBe("candidate.api_key");
		expect(credentials.tests).toEqual([
			{ name: "massedToken", value: "candidate.api_key" },
			{ name: "massedToken", value: "candidate.api_key" },
		]);
	});

	test("stores the SSH private key without a vendor test, because a launch is what proves it", async () => {
		const credentials = new FakeCredentialTester();
		credentials.failures = [{ key: "token", check: "token", detail: "a candidate token the vendor refuses" }];
		const tested = makeContext(jobs, {
			accounts: harness.accounts,
			sessions: harness.sessions,
			settingsStore,
			secrets,
			credentials,
		});
		registerRoutes(tested.context.router);
		const key = [
			"-----BEGIN OPENSSH PRIVATE KEY-----",
			"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
			"-----END OPENSSH PRIVATE KEY-----",
		].join("\n");

		const saved = await tested.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/sshPrivateKey", { value: key }),
		);

		expect(saved.status).toBe(200);
		expect(secrets.read("sshPrivateKey")).toBe(`${key}\n`);
		expect(credentials.tests).toEqual([]);
	});

	test("lists, sets, and deletes secrets without ever returning values", async () => {
		const initial = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/settings/secrets"),
		);
		expect(await initial.json()).toEqual({
			secrets: { massedToken: false, sshPrivateKey: false, hfToken: false },
		});

		const set = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/massedToken", {
				value: "user_uuid.api_key",
			}),
		);
		expect(set.status).toBe(200);
		expect(secrets.read("massedToken")).toBe("user_uuid.api_key");

		const listed = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/settings/secrets"),
		);
		const listedText = await listed.text();
		expect(listedText).not.toContain("user_uuid.api_key");
		// The secret write also retries the control-plane key registration, which generates the key when the secrets store holds none.
		expect(JSON.parse(listedText)).toEqual({
			secrets: { massedToken: true, sshPrivateKey: true, hfToken: false },
		});

		const unknown = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/nope", { value: "x" }),
		);
		expect(unknown.status).toBe(400);

		const removed = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/settings/secrets/massedToken", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(removed.status).toBe(200);
		expect(secrets.has("massedToken")).toBe(false);
	});

	test("rejects a pasted SSH private key that is not a key and normalises the newline of one that is", async () => {
		const rejected = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/sshPrivateKey", {
				value: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpublic",
			}),
		);
		expect(rejected.status).toBe(400);
		expect(secrets.has("sshPrivateKey")).toBe(false);

		const key = [
			"-----BEGIN OPENSSH PRIVATE KEY-----",
			"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
			"-----END OPENSSH PRIVATE KEY-----",
		].join("\n");
		const saved = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/sshPrivateKey", { value: key }),
		);
		expect(saved.status).toBe(200);
		expect(secrets.read("sshPrivateKey")).toBe(`${key}\n`);
	});

	test("replaces the stored SSH private key with a freshly generated one when it is deleted", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		expect(settingsStore.get().ssh.keyOwner).toBe("control-plane");

		const removed = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/settings/secrets/sshPrivateKey", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(removed.status).toBe(200);
		const regenerated = secrets.read("sshPrivateKey");
		if (regenerated === null) throw new Error("expected the control plane to regenerate its key");
		expect(regenerated).not.toBe(pair.privateKeyPem);
		// The deleted marker belonged to the removed key, so the fresh key is recorded under its own line instead of claiming the old one.
		expect(settingsStore.controlKeyPublicLine()).toBe(publicKeyLineOf(regenerated));
		expect(settingsStore.get().ssh.keyOwner).toBe("control-plane");

		// A key the operator pastes back afterwards is theirs, not one the control plane claims to have generated.
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");
	});

	test("lists the registered SSH keys the extra-key dropdown offers", async () => {
		local.massed.sshKeysResult = [
			{ id: "key-1", name: "tela control", publicKey: "ssh-ed25519 AAAA" },
			{ id: "key-2", name: "laptop", publicKey: "ssh-ed25519 BBBB" },
		];

		const res = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings/ssh-keys"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			sshKeys: [
				{ id: "key-1", name: "tela control" },
				{ id: "key-2", name: "laptop" },
			],
			sshKeysRead: "ok",
			sshKeysReadReason: null,
		});

		const forbidden = await local.context.router.handle(authed(MEMBER_TOKEN, "/api/settings/ssh-keys"));
		expect(forbidden.status).toBe(403);
	});

	test("reads the dropdown SSH key listing with no retry", async () => {
		const listings: Array<{ retry?: boolean } | undefined> = [];
		local.massed.listSshKeys = async (options?: { retry?: boolean }) => {
			listings.push(options);
			return [];
		};
		const res = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings/ssh-keys"));
		expect(res.status).toBe(200);
		expect(listings).toEqual([{ retry: false }]);
	});

	test("reports a failed SSH key listing with the redacted vendor reason instead of failing the request", async () => {
		local.massed.listSshKeys = async () => {
			throw new MassedTransportError("connect ECONNREFUSED 203.0.113.9:443 (token=failed-listing-token)");
		};
		const failed = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings/ssh-keys"));
		expect(failed.status).toBe(200);
		const listing = await jsonRecord(failed);
		expect(listing.sshKeys).toEqual([]);
		expect(listing.sshKeysRead).toBe("failed");
		const reason = requireString(listing.sshKeysReadReason, "sshKeysReadReason");
		expect(reason).toContain("connect ECONNREFUSED 203.0.113.9:443");
		expect(reason).not.toContain("failed-listing-token");

		local.massed.listSshKeys = async () => {
			throw new TypeError("listing bug");
		};
		const crashed = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings/ssh-keys"));
		expect(crashed.status).toBe(500);
	});

	test("forbids non-admins", async () => {
		const res = await local.context.router.handle(authed(MEMBER_TOKEN, "/api/settings"));
		expect(res.status).toBe(403);
		const secretsRes = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/settings/secrets"),
		);
		expect(secretsRes.status).toBe(403);
	});

	test("re-runs the prerequisite probe on demand for admins", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		const forbidden = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbidden.status).toBe(403);
		expect(local.massed.sshKeyCreations).toHaveLength(0);

		const res = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		const prerequisites = requireRecord((await jsonRecord(res)).prerequisites, "prerequisites");
		// The on-demand re-check retries the control-plane key registration before it probes, so a key stored after boot reaches Massed and the probe that follows reports it usable.
		expect(local.massed.sshKeyCreations).toEqual([{ name: "tela control", publicKey: pair.publicKeyLine }]);
		const sshKey = prerequisiteItemOf(prerequisites, "ssh-key");
		expect(sshKey.ok).toBe(true);
		expect(sshKey.detail).toContain("tela control");
		expect(prerequisites.checkedAt).not.toBeNull();
		expect(requireArray(prerequisites.items, "items").length).toBeGreaterThan(0);
		const stored = local.context.prerequisites.current();
		if (stored === null) throw new Error("expected a stored prerequisite report");
		expect(prerequisites).toEqual({
			ok: stored.ok,
			checkedAt: stored.checkedAt,
			items: stored.items,
		});
	});

	test("re-probes automatically after settings and secrets are written", async () => {
		const beforeSettings = local.massed.validateTokenCalls;
		const settingsRes = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { massed: { extraSshKeyName: "laptop" } }),
		);
		expect(settingsRes.status).toBe(200);
		await waitFor(() => local.context.prerequisites.current() !== null);
		expect(local.massed.validateTokenCalls).toBeGreaterThan(beforeSettings);

		const beforeSecret = local.massed.validateTokenCalls;
		const secretRes = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/hfToken", { value: "hf_x" }),
		);
		expect(secretRes.status).toBe(200);
		await waitFor(() => local.massed.validateTokenCalls > beforeSecret);
	});

	test("answers the status read after a settings save with the report that save started", async () => {
		// The control plane owns the stored key here, so the ssh-key row waits on the vendor listing the probe reads rather than refusing before it.
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		// The vendor refuses the registration, so the probe that follows it still sees a key Massed does not list.
		local.massed.createSshKeyError = new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");
		const primed = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(primed.status).toBe(200);
		// The row refuses, names the key the control plane registers, and carries the vendor's own refusal; the sentence the report composes around those parts is not the contract.
		const refused = prerequisiteItemOf((await jsonRecord(primed)).prerequisites, "ssh-key");
		expect(refused.ok).toBe(false);
		expect(refused.detail).toContain("tela control");
		expect(refused.detail).toContain("token lacks ssh key scope");
		local.massed.createSshKeyError = null;

		// The vendor key listing the probe needs is held, so the read after the save can only report the new settings by waiting for the probe the save started.
		let listingReached: () => void = () => {};
		const listing = new Promise<void>((resolve) => {
			listingReached = resolve;
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		local.massed.listSshKeys = async () => {
			listingReached();
			await gate;
			return [
				{ id: "key-1", name: "tela control", publicKey: pair.publicKeyLine },
				{ id: "key-2", name: "laptop", publicKey: "ssh-ed25519 BBBB" },
			];
		};

		const saved = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { massed: { extraSshKeyName: "laptop" } }),
		);
		expect(saved.status).toBe(200);
		const read = local.context.router.handle(authed(SETTINGS_ADMIN, "/api/status"));
		await listing;
		release();

		expect(prerequisiteItemOf((await jsonRecord(await read)).prerequisites, "ssh-key")).toEqual({
			ok: true,
			detail: "tela control, laptop",
		});
	});

	test("registers the stored control key on a settings write so a following probe reports it usable", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		local.massed.sshKeysResult = [];

		const saved = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(saved.status).toBe(200);
		await waitFor(() => local.massed.sshKeyCreations.length === 1);

		expect(local.massed.sshKeyCreations).toEqual([{ name: "tela control", publicKey: pair.publicKeyLine }]);
		expect(secrets.read("sshPrivateKey")).toBe(pair.privateKeyPem);
		const probed = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(probed.status).toBe(200);
		expect(prerequisiteItemOf((await jsonRecord(probed)).prerequisites, "ssh-key")).toEqual({
			ok: true,
			detail: "tela control",
		});
	});

	test("attempts the control-plane key registration once per trigger without regenerating the stored key", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		local.massed.sshKeysResult = [];
		let attempts = 0;
		local.massed.createSshKey = async () => {
			attempts += 1;
		};

		const first = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(first.status).toBe(200);
		await waitFor(() => local.context.prerequisites.current() !== null);
		expect(attempts).toBe(1);
		expect(secrets.read("sshPrivateKey")).toBe(pair.privateKeyPem);

		const beforeProbes = local.massed.validateTokenCalls;
		const second = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings/secrets/massedToken", { value: "token-1" }),
		);
		expect(second.status).toBe(200);
		await waitFor(() => local.massed.validateTokenCalls > beforeProbes);
		expect(attempts).toBe(2);
		expect(secrets.read("sshPrivateKey")).toBe(pair.privateKeyPem);
	});

	test("coalesces concurrent registration triggers into one create-key call", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		local.massed.sshKeysResult = [];
		// The listing the registration reads is held, so the second trigger arrives while the first registration is still in flight.
		let listingReached: () => void = () => {};
		const listing = new Promise<void>((resolve) => {
			listingReached = resolve;
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		local.massed.listSshKeys = async () => {
			listingReached();
			await gate;
			return local.massed.sshKeysResult;
		};

		const first = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(first.status).toBe(200);
		await listing;
		const second = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(second.status).toBe(200);
		release();
		await waitFor(() => local.context.prerequisites.current() !== null);

		expect(local.massed.sshKeyCreations).toEqual([{ name: "tela control", publicKey: pair.publicKeyLine }]);
		expect(secrets.read("sshPrivateKey")).toBe(pair.privateKeyPem);
	});

	test("starts a fresh registration attempt when the stored Massed token changes while one is in flight", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		local.massed.sshKeysResult = [];
		// The first attempt's listing is held, so the second trigger arrives while the attempt the token-less state started is still in flight.
		let listingReached: () => void = () => {};
		const listing = new Promise<void>((resolve) => {
			listingReached = resolve;
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let listings = 0;
		local.massed.listSshKeys = async () => {
			listings += 1;
			if (listings === 1) {
				listingReached();
				await gate;
			}
			return local.massed.sshKeysResult;
		};

		const first = local.context.ensureControlKey();
		await listing;
		secrets.write("massedToken", "token-1");
		const second = local.context.ensureControlKey();
		release();
		await Promise.all([first, second]);

		expect(listings).toBe(2);
		expect(local.massed.sshKeyCreations).toHaveLength(1);
	});

	test("logs an unexpected re-check defect instead of letting it escape the background chain", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		const lines: string[] = [];
		const logged = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			settingsStore,
			secrets,
			logger: new Logger("debug", (line) => lines.push(line), null),
		});
		registerRoutes(logged.context.router);
		// A defect the vendor client never raises is not a Massed error, so it reaches the catch of the voided background chain.
		logged.massed.listSshKeys = async () => {
			throw new TypeError("listing defect");
		};

		const res = await logged.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(res.status).toBe(200);
		await waitFor(() => lines.some((entry) => entry.includes("prerequisite reprobe failed unexpectedly")));
		const line = lines.find((entry) => entry.includes("prerequisite reprobe failed unexpectedly"));
		if (line === undefined) throw new Error("no re-check failure log line");
		expect(line).toContain("\"level\":\"error\"");
		expect(line).toContain("listing defect");
		// The same defect rejected the registration, so the probe reaching its token row proves the rejection did not skip the probe.
		expect(logged.massed.validateTokenCalls).toBeGreaterThan(0);
		expect(lines.some((entry) => entry.includes("control-plane SSH key registration failed unexpectedly"))).toBe(true);
	});

	test("probes even when the registration rejects, so a status read sees a fresh report", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		const lines: string[] = [];
		const logged = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,

			settingsStore,
			secrets,
			logger: new Logger("debug", (line) => lines.push(line), null),
		});
		registerRoutes(logged.context.router);
		// Only the listing the registration reads fails, so the registration rejects while the probe that follows it still publishes a report.
		const listing = logged.massed.listSshKeys.bind(logged.massed);
		let calls = 0;
		logged.massed.listSshKeys = async () => {
			calls += 1;
			if (calls === 1) throw new TypeError("listing defect");
			return listing();
		};

		const res = await logged.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(res.status).toBe(200);
		await logged.context.probeSettled();
		const report = logged.context.prerequisites.current();
		if (report === null) throw new Error("expected a stored prerequisite report");
		const unregistered = prerequisiteItemOf(report, "ssh-key");
		expect(unregistered.ok).toBe(false);
		expect(unregistered.detail).toContain("tela control");
		expect(lines.some((entry) => entry.includes("control-plane SSH key registration failed unexpectedly"))).toBe(true);
	});

	test("keeps a settings write successful and the probe honest when Massed refuses the registration", async () => {
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);
		local.massed.sshKeysResult = [];
		local.massed.createSshKeyError = new MassedPermissionError(403, "forbidden", "token lacks ssh key scope");

		const saved = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(saved.status).toBe(200);
		await waitFor(() => local.context.prerequisites.current() !== null);
		const stored = local.context.prerequisites.current();
		if (stored === null) throw new Error("expected a stored prerequisite report");
		const refusedStored = prerequisiteItemOf(stored, "ssh-key");
		expect(refusedStored.ok).toBe(false);
		expect(refusedStored.detail).toContain("tela control");
		expect(refusedStored.detail).toContain("token lacks ssh key scope");
		expect(secrets.read("sshPrivateKey")).toBe(pair.privateKeyPem);
	});

	test("keeps a settings write successful and the probe honest when Massed cannot be reached", async () => {
		local.massed.listSshKeys = async () => {
			throw new MassedTransportError("connect ECONNREFUSED 203.0.113.9:443");
		};

		const saved = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { web: { publicOrigin: "https://control.example" } }),
		);
		expect(saved.status).toBe(200);
		await waitFor(() => local.context.prerequisites.current() !== null);
		const stored = local.context.prerequisites.current();
		if (stored === null) throw new Error("expected a stored prerequisite report");
		const sshKey = prerequisiteItemOf(stored, "ssh-key");
		expect(sshKey.ok).toBe(false);
		expect(sshKey.detail).toContain("connect ECONNREFUSED");
		expect(local.massed.sshKeyCreations).toHaveLength(0);
	});
});

describe("forced password change", () => {
	test("blocks other actions until the password is changed", async () => {
		const forced = await context.auth.createUser("forced", "initial-pw", false, true);
		grantSession(harness.sessions, forced.id, "forced-token");

		const blocked = await context.router.handle(authed("forced-token", "/api/status"));
		expect(blocked.status).toBe(403);
		await errorBodyOf(blocked);

		const session = await context.router.handle(authed("forced-token", "/api/auth/session"));
		expect(session.status).toBe(200);

		const wrong = await context.router.handle(
			jsonPost("forced-token", "/api/auth/change-password", {
				currentPassword: "nope",
				newPassword: "new-password",
			}),
		);
		expect(wrong.status).toBe(401);

		const changed = await context.router.handle(
			jsonPost("forced-token", "/api/auth/change-password", {
				currentPassword: "initial-pw",
				newPassword: "new-password",
			}),
		);
		expect(changed.status).toBe(200);
		expect(harness.accounts.getUser(forced.id)?.mustChangePassword).toBe(false);

		const allowed = await context.router.handle(authed("forced-token", "/api/status"));
		expect(allowed.status).toBe(200);
	});
});

describe("liveness", () => {
	test("serves /healthz without a session", async () => {
		const res = await context.router.handle(request("/healthz"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});
});

describe("control plane logs route", () => {
	test("forbids a member from reading the retained log lines", async () => {
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/logs"));

		expect(res.status).toBe(403);
	});

	test("returns the wired buffer's lines to an admin and matches what stdout received", async () => {
		const logs = createLogBuffer();
		const stdout: string[] = [];
		const logger = new Logger("info", (line) => stdout.push(line), (line) => logs.record(line));
		const wired = makeContext(jobs, { accounts: harness.accounts, sessions: harness.sessions,  logs, logger });
		registerRoutes(wired.context.router);

		wired.context.logger.warn("host push failed", { path: "/opt/tela-control", reason: "missing", token: "secret-token" });
		wired.context.logger.credential("initial admin password generated", { username: "admin", password: "generated-secret" });

		const res = await wired.context.router.handle(authed(ADMIN_TOKEN, "/api/logs"));
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = await jsonRecord(res);
		const lines = requireArray(body.lines, "lines").map((line) => requireString(line, "log line"));
		expect(stdout).toHaveLength(2);
		const stdoutLine = requireString(stdout[0], "stdout line");
		expect(lines).toEqual([stdoutLine.replace(/\n$/, "")]);
		expect(lines[0]).not.toContain("secret-token");
		expect(JSON.stringify(body)).not.toContain("generated-secret");
	});
});
