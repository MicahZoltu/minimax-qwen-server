import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { Store } from "../src/db.ts";
import type { AppContext } from "../src/context.ts";
import { createLaunchSecrets } from "../src/launch-secrets.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { DbSettingsStore, defaultRuntimeSettings } from "../src/settings.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { handleComfyProxy } from "../src/routes/tools.ts";
import { makeContext, grantSession, type Harness } from "./fakes.ts";

let dir: string;
let store: Store;
let harness: Harness;
let context: AppContext;
let adminId: number;
let memberId: number;
const ADMIN_TOKEN = "admin-token";
const MEMBER_TOKEN = "member-token";

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://localhost${path}`, init);
}

function hostRequest(path: string): Request {
	const token = context.launchSecrets.issue("host-session");
	return request(path, { headers: { authorization: `Bearer ${token}` } });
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

async function waitFor(predicate: () => boolean, max = 100): Promise<void> {
	for (let i = 0; i < max; i += 1) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	throw new Error("condition not met");
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "control-api-"));
	store = Store.open(join(dir, "test.sqlite"));
	harness = makeContext(store);
	context = harness.context;
	registerRoutes(context.router);
	const admin = await context.auth.createUser("admin", "secret", true);
	const member = await context.auth.createUser("member", "secret", false);
	adminId = admin.id;
	memberId = member.id;
	grantSession(store, adminId, ADMIN_TOKEN);
	grantSession(store, memberId, MEMBER_TOKEN);
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("auth gating and csrf", () => {
	test("rejects unauthenticated requests", async () => {
		const res = await context.router.handle(request("/api/status"));
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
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
				body: JSON.stringify({ model: "h3", kind: "t2va", params: {} }),
			}),
		);
		expect(noCsrf.status).toBe(403);

		const withCsrf = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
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
		const data = (await res.json()) as { user: { username: string; isAdmin: boolean } };
		expect(data.user.username).toBe("admin");
		expect(data.user.isAdmin).toBe(true);
		expect(res.headers.get("set-cookie")).toContain(`${COOKIE_NAME}=`);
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
});

describe("user management", () => {
	test("lists users without password hashes", async () => {
		const res = await context.router.handle(authed(ADMIN_TOKEN, "/api/users"));
		const data = (await res.json()) as { users: Array<Record<string, unknown>>; items: unknown[] };
		expect(data.users.length).toBe(2);
		expect(data.items.length).toBe(2);
		for (const user of data.users) expect("passwordHash" in user).toBe(false);
	});

	test("creates, patches, re-passwords, and soft-deletes users", async () => {
		const created = await context.router.handle(
			jsonPost(ADMIN_TOKEN, "/api/users", { username: "carol", password: "pw", isAdmin: false }),
		);
		expect(created.status).toBe(201);
		const carol = ((await created.json()) as { user: { id: number } }).user;

		const duplicate = await context.router.handle(
			jsonPost(ADMIN_TOKEN, "/api/users", { username: "carol", password: "pw" }),
		);
		expect(duplicate.status).toBe(409);

		const patched = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${carol.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ disabled: true, isAdmin: true }),
			}),
		);
		expect(patched.status).toBe(200);
		expect(await patched.json()).toMatchObject({ user: { disabled: true, isAdmin: true } });

		const password = await context.router.handle(
			jsonPost(ADMIN_TOKEN, `/api/users/${carol.id}/password`, { password: "newpw" }),
		);
		expect(password.status).toBe(200);

		const removed = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/users/${carol.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(removed.status).toBe(200);
		expect(store.getUser(carol.id)?.disabled).toBe(true);

		const missing = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/users/9999", {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(missing.status).toBe(404);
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
		expect(launched.status).toBe(200);
		expect(await launched.json()).toMatchObject({ instance: { status: "ready" } });
	});

	test("gates launch and terminate to admins", async () => {
		const forbidden = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/launch", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({}),
			}),
		);
		expect(forbidden.status).toBe(403);
	});

	test("reports availability and balance", async () => {
		const availability = await context.router.handle(
			authed(MEMBER_TOKEN, "/api/instance/availability"),
		);
		expect(await availability.json()).toMatchObject({
			availability: { productName: "gpu_1x_h200_nvl", capacityAvailable: true, priceCentsPerHour: 362 },
		});

		const balance = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/balance"));
		expect(await balance.json()).toMatchObject({ balance: { status: "unavailable" }, spendCents: null });

		const price = await context.router.handle(authed(MEMBER_TOKEN, "/api/instance/price"));
		expect(await price.json()).toMatchObject({
			productName: "gpu_1x_h200_nvl",
			priceCentsPerHour: 362,
		});
	});

	test("terminates through the exclusive-gated drainAndTeardown", async () => {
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
});

describe("queue routes", () => {
	test("submits, lists, reorders, bumps, and cancels jobs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", {
				model: "qwen",
				kind: "t2i",
				params: { tag: "sunset", prompt: "hello" },
			}),
		);
		expect(created.status).toBe(201);
		const job = ((await created.json()) as { job: { id: string; owner: string; tag: string } }).job;
		expect(job.owner).toBe("member");
		expect(job.tag).toBe("sunset");

		const list = await context.router.handle(authed(MEMBER_TOKEN, "/api/queue"));
		const jobs = ((await list.json()) as { jobs: unknown[] }).jobs;
		expect(jobs).toHaveLength(1);

		const reorder = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${job.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ position: 0 }),
			}),
		);
		expect(reorder.status).toBe(200);

		const bump = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${job.id}/bump`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(bump.status).toBe(200);

		const cancelled = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${job.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(cancelled.status).toBe(200);
		expect(store.getJob(job.id)?.status).toBe("cancelled");
	});

	test("rejects invalid submissions and enforces max depth", async () => {
		const badModel = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "nope", kind: "x", params: {} }),
		);
		expect(badModel.status).toBe(400);

		const badParams = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "x", params: 5 }),
		);
		expect(badParams.status).toBe(400);

		context.settings.queue.maxDepth = 1;
		await context.router.handle(mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "x", params: {} }));
		const full = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "x", params: {} }),
		);
		expect(full.status).toBe(429);
	});

	test("only the owner or an admin may cancel", async () => {
		const job = await context.router.handle(
			mutate(ADMIN_TOKEN, "/api/queue", { model: "h3", kind: "x", params: {} }),
		);
		const id = ((await job.json()) as { job: { id: string } }).job.id;
		const forbidden = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(forbidden.status).toBe(403);
		const allowed = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/queue/${id}`, { method: "DELETE", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(allowed.status).toBe(200);
	});
});

describe("job routes", () => {
	test("lists, details, and logs jobs", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
		);
		const id = ((await created.json()) as { job: { id: string } }).job.id;

		const list = await context.router.handle(authed(MEMBER_TOKEN, "/api/jobs?model=h3"));
		expect(((await list.json()) as { jobs: unknown[] }).jobs).toHaveLength(1);

		const detail = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${id}`));
		expect(await detail.json()).toMatchObject({ id, outputs: [] });

		const log = await context.router.handle(authed(MEMBER_TOKEN, `/api/jobs/${id}/log`));
		const lines = ((await log.json()) as { lines: unknown[] }).lines;
		expect(lines.length).toBeGreaterThan(0);

		const missing = await context.router.handle(authed(MEMBER_TOKEN, "/api/jobs/nope"));
		expect(missing.status).toBe(404);
	});

	test("cancels a job via the dispatcher", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
		);
		const id = ((await created.json()) as { job: { id: string } }).job.id;

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/cancel`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		expect(harness.dispatcher.cancelled).toContain(id);
		expect(store.getJob(id)?.status).toBe("cancelled");
	});

	test("requeues an interrupted job and increments the attempt", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
		);
		const id = ((await created.json()) as { job: { id: string } }).job.id;
		context.queue.setStatus(id, "interrupted", { attempt: 1 });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		expect(store.getJob(id)?.status).toBe("queued");
		expect(store.getJob(id)?.attempt).toBe(2);
	});

	test("fails a requeue at the attempt cap", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
		);
		const id = ((await created.json()) as { job: { id: string } }).job.id;
		context.queue.setStatus(id, "interrupted", { attempt: context.settings.queue.maxAttempts - 1 });

		const res = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/jobs/${id}/requeue`, {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(409);
		expect(store.getJob(id)?.status).toBe("failed");
	});

	test("rejects requeueing a queued job", async () => {
		const created = await context.router.handle(
			mutate(MEMBER_TOKEN, "/api/queue", { model: "h3", kind: "t2va", params: {} }),
		);
		const id = ((await created.json()) as { job: { id: string } }).job.id;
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
	function seedOutput(): number {
		const filePath = join(dir, "out.png");
		writeFileSync(filePath, "PNGDATA", "utf8");
		const output = store.createOutput({
			jobId: null,
			ownerUserId: memberId,
			model: "qwen",
			filename: "out.png",
			mime: "image/png",
			sizeBytes: 7,
			state: "available",
			localPath: filePath,
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		return output.id;
	}

	test("lists with filters and cross-user visibility", async () => {
		const id = seedOutput();
		const all = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs"));
		const outputs = ((await all.json()) as { outputs: Array<{ id: number; owner: string }> }).outputs;
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.owner).toBe("member");

		const byUser = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?user=member"));
		expect(((await byUser.json()) as { outputs: unknown[] }).outputs).toHaveLength(1);

		const byModel = await context.router.handle(authed(ADMIN_TOKEN, "/api/outputs?model=h3"));
		expect(((await byModel.json()) as { outputs: unknown[] }).outputs).toHaveLength(0);

		const detail = await context.router.handle(authed(ADMIN_TOKEN, `/api/outputs/${id}`));
		expect(await detail.json()).toMatchObject({ id, owner: "member" });
	});

	test("deletes an output for the owner or an admin", async () => {
		const id = seedOutput();
		const forbiddenRes = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/outputs/${id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbiddenRes.status).toBe(200);
		expect(store.getOutput(id)).toBeNull();

		const other = seedOutput();
		const adminRes = await context.router.handle(
			authed(ADMIN_TOKEN, `/api/outputs/${other}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(adminRes.status).toBe(200);
		expect(store.getOutput(other)).toBeNull();
	});

	test("rejects deleting an output owned by another non-admin", async () => {
		const res = await context.router.handle(
			authed(ADMIN_TOKEN, "/api/queue", {
				method: "POST",
				headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
				body: JSON.stringify({ model: "h3", kind: "x", params: {} }),
			}),
		);
		expect(res.status).toBe(201);
		const output = store.createOutput({
			jobId: null,
			ownerUserId: adminId,
			model: "h3",
			filename: "admin.mp4",
			mime: "video/mp4",
			sizeBytes: null,
			state: "available",
			localPath: null,
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		const forbiddenRes = await context.router.handle(
			authed(MEMBER_TOKEN, `/api/outputs/${output.id}`, {
				method: "DELETE",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbiddenRes.status).toBe(403);
		expect(store.getOutput(output.id)).not.toBeNull();
	});

	test("streams available content and rejects unavailable output", async () => {
		const id = seedOutput();
		const content = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${id}/content`));
		expect(content.status).toBe(200);
		expect(content.headers.get("content-type")).toBe("image/png");
		expect(await content.text()).toBe("PNGDATA");

		const lost = store.createOutput({
			jobId: null,
			ownerUserId: memberId,
			model: "h3",
			filename: "gone.mp4",
			mime: "video/mp4",
			sizeBytes: null,
			state: "lost",
			localPath: null,
			persistentPath: null,
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		const res = await context.router.handle(authed(MEMBER_TOKEN, `/api/outputs/${lost.id}/content`));
		expect(res.status).toBe(410);
	});
});

describe("tools and status", () => {
	test("lists tools", async () => {
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/tools"));
		const tools = ((await res.json()) as { tools: Array<{ id: string }> }).tools;
		expect(tools.some((tool) => tool.id === "comfyui")).toBe(true);
	});

	test("returns a status snapshot", async () => {
		harness.ssh.statusJson = JSON.stringify({
			models: [
				{
					name: "h3",
					container: "h3",
					port: 30010,
					running: true,
					health: "ok",
					vram_used_mb: 81920,
					vram_used_gb: 80,
				},
			],
		});
		harness.provisioner.record = makeReady();
		context.prerequisites.set({
			ok: false,
			checkedAt: "2026-01-01T00:00:00.000Z",
			items: [{ name: "token", ok: false, detail: "rejected" }],
		});
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/status"));
		const snapshot = (await res.json()) as {
			instance: { status: string };
			models: unknown[];
			queueDepth: number;
			prerequisites: { ok: boolean; items: unknown[] } | null;
		};
		expect(snapshot.instance.status).toBe("ready");
		expect(snapshot.models).toHaveLength(1);
		expect(snapshot.queueDepth).toBe(0);
		expect(snapshot.prerequisites?.ok).toBe(false);
		expect(snapshot.prerequisites?.items).toHaveLength(1);
	});

	test("surfaces the host volume state for first-run progress", async () => {
		harness.provisioner.record = makeReady();
		harness.provisioner.hostStateValue = {
			phase: "bootstrapping",
			ready: false,
			error: null,
			models: [],
			volume: {
				name: "h3-artifacts",
				mounted: true,
				populated: false,
				state: "populating",
				populatedAt: null,
				syncedAt: null,
				progress: { step: "models", index: 1, total: 4 },
			},
		};
		const res = await context.router.handle(authed(MEMBER_TOKEN, "/api/status"));
		const snapshot = (await res.json()) as {
			volume: { state: string; progress: { step: string; index: number; total: number } | null } | null;
		};
		expect(snapshot.volume?.state).toBe("populating");
		expect(snapshot.volume?.progress).toEqual({ step: "models", index: 1, total: 4 });
	});
});

function makeReady() {
	return {
		uuid: "uuid-1",
		name: "h3-control-test",
		productName: "gpu_1x_h200_nvl",
		region: "any",
		imageId: 7,
		ip: "203.0.113.10",
		sshUser: "root",
		status: "ready" as const,
		osBooted: true,
		active: true,
		degraded: false,
		priceCentsPerHour: 362,
		volumeIds: [],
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

describe("host payload routes", () => {
	test("requires a launch token for the host payload", async () => {
		expect((await context.router.handle(request("/host/payload.tar.gz"))).status).toBe(401);

		const res = await context.router.handle(hostRequest("/host/payload.tar.gz"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/gzip");
		const bytes = new Uint8Array(await res.arrayBuffer());
		expect(bytes.length).toBeGreaterThan(0);
		expect(bytes[0]).toBe(0x1f);
		expect(bytes[1]).toBe(0x8b);
	});

	test("requires a launch token for bootstrap.sh", async () => {
		expect((await context.router.handle(request("/host/bootstrap.sh"))).status).toBe(401);
		const res = await context.router.handle(hostRequest("/host/bootstrap.sh"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("shellscript");
	});

	test("includes the comfy tooling in the payload", async () => {
		const res = await context.router.handle(hostRequest("/host/payload.tar.gz"));
		const archive = new Bun.Archive(new Uint8Array(await res.arrayBuffer()));
		const names = [...(await archive.files()).keys()];
		expect(names).toContain("host/bootstrap.sh");
		expect(names.some((name) => name.startsWith("tools/comfy/"))).toBe(true);
	});

	test("includes the example cases in the payload", async () => {
		const res = await context.router.handle(hostRequest("/host/payload.tar.gz"));
		const archive = new Bun.Archive(new Uint8Array(await res.arrayBuffer()));
		const names = [...(await archive.files()).keys()];
		expect(names.some((name) => name.startsWith("examples/"))).toBe(true);
	});
});

describe("artifact routes", () => {
	test("requires a launch token", async () => {
		context.settings.storage.artifactsDir = join(dir, "artifacts");
		expect((await context.router.handle(request("/artifacts/models.tar"))).status).toBe(401);
	});

	test("serves a configured artifact over HTTP", async () => {
		const artifactsDir = join(dir, "artifacts");
		mkdirSync(artifactsDir, { recursive: true });
		writeFileSync(join(artifactsDir, "models.tar"), "MODELDATA", "utf8");
		context.settings.storage.artifactsDir = artifactsDir;

		const res = await context.router.handle(hostRequest("/artifacts/models.tar"));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("MODELDATA");
	});

	test("serves a kind-prefixed artifact path", async () => {
		const artifactsDir = join(dir, "artifacts");
		mkdirSync(join(artifactsDir, "images"), { recursive: true });
		writeFileSync(join(artifactsDir, "images", "runtime.tar"), "IMAGEDATA", "utf8");
		context.settings.storage.artifactsDir = artifactsDir;

		const res = await context.router.handle(hostRequest("/artifacts/images/runtime.tar"));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("IMAGEDATA");
	});

	test("rejects traversal outside the artifacts directory", async () => {
		context.settings.storage.artifactsDir = join(dir, "artifacts");
		const res = await context.router.handle(hostRequest("/artifacts/%2e%2e%2fsettings.json"));
		expect(res.status).toBe(404);
	});
});

describe("launch secret endpoint", () => {
	test("rejects a missing or invalid token", async () => {
		const missing = await context.router.handle(request("/host/secrets"));
		expect(missing.status).toBe(401);
		const invalid = await context.router.handle(
			request("/host/secrets", { headers: { authorization: "Bearer nope" } }),
		);
		expect(invalid.status).toBe(401);
	});

	test("serves HF_TOKEN over a short-lived tokenized endpoint", async () => {
		const local = makeContext(store, {
			launchSecrets: createLaunchSecrets({
				hfToken: "hf-secret",
				clock: () => Date.now(),
				randomToken: () => "launch-token",
			}),
		});
		registerRoutes(local.context.router);
		const token = local.context.launchSecrets.issue("session-1");
		const res = await local.context.router.handle(
			request("/host/secrets", { headers: { authorization: `Bearer ${token}` } }),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ HF_TOKEN: "hf-secret" });
	});
});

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

	test("rejects unauthenticated streams", async () => {
		const res = await context.router.handle(request("/api/events"));
		expect(res.status).toBe(401);
	});
});

describe("comfy proxy", () => {
	test("requires a session and csrf on mutating methods", async () => {
		const unauthorized = await handleComfyProxy(request("/comfy/"), context);
		expect(unauthorized.status).toBe(401);

		const noCsrf = await handleComfyProxy(
			authed(MEMBER_TOKEN, "/comfy/queue", { method: "POST" }),
			context,
		);
		expect(noCsrf.status).toBe(403);
	});

	test("forwards requests to the comfy tunnel", async () => {
		const res = await handleComfyProxy(authed(MEMBER_TOKEN, "/comfy/queue?x=1"), context);
		expect(res.status).toBe(200);
		expect(harness.fetch.calls).toHaveLength(1);
		expect(harness.fetch.calls[0]?.url).toBe("http://127.0.0.1:8188/queue?x=1");
	});
});

describe("settings and secrets routes", () => {
	let local: Harness;
	let settingsStore: DbSettingsStore;
	let secrets: MemorySecretsStore;
	const SETTINGS_ADMIN = "settings-admin-token";

	beforeEach(async () => {
		secrets = new MemorySecretsStore();
		settingsStore = new DbSettingsStore(
			store,
			{ host: "127.0.0.1", port: 8080, trustProxy: false },
			secrets,
			join(dir, "secrets"),
			defaultRuntimeSettings(join(dir, "artifacts")),
		);
		local = makeContext(store, { settingsStore, secrets });
		registerRoutes(local.context.router);
		const admin = await local.context.auth.createUser("settings-admin", "secret", true);
		grantSession(store, admin.id, SETTINGS_ADMIN);
	});

	test("returns deployment and runtime settings for admins", async () => {
		const res = await local.context.router.handle(authed(SETTINGS_ADMIN, "/api/settings"));
		expect(res.status).toBe(200);
		const data = (await res.json()) as {
			deployment: { host: string; port: number; trustProxy: boolean };
			runtime: { massed: { volumeName: string } };
		};
		expect(data.deployment).toEqual({ host: "127.0.0.1", port: 8080, trustProxy: false });
		expect(data.runtime.massed.volumeName).toBe("h3-artifacts");
	});

	test("updates runtime settings and rejects invalid patches", async () => {
		const ok = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", {
				massed: { productName: "gpu_1x_h200_nvl" },
				queue: { maxDepth: 10 },
			}),
		);
		expect(ok.status).toBe(200);
		expect(settingsStore.runtime().massed.productName).toBe("gpu_1x_h200_nvl");
		expect(settingsStore.runtime().queue.maxDepth).toBe(10);

		const bad = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { queue: { concurrency: 2 } }),
		);
		expect(bad.status).toBe(400);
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
		expect(JSON.parse(listedText)).toEqual({
			secrets: { massedToken: true, sshPrivateKey: false, hfToken: false },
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

	test("forbids non-admins", async () => {
		const res = await local.context.router.handle(authed(MEMBER_TOKEN, "/api/settings"));
		expect(res.status).toBe(403);
		const secretsRes = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/settings/secrets"),
		);
		expect(secretsRes.status).toBe(403);
	});

	test("re-runs the prerequisite probe on demand for admins", async () => {
		const forbidden = await local.context.router.handle(
			authed(MEMBER_TOKEN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(forbidden.status).toBe(403);

		const res = await local.context.router.handle(
			authed(SETTINGS_ADMIN, "/api/prerequisites", {
				method: "POST",
				headers: { [CSRF_HEADER]: "1" },
			}),
		);
		expect(res.status).toBe(200);
		const data = (await res.json()) as {
			prerequisites: {
				ok: boolean;
				checkedAt: string | null;
				items: { name: string; ok: boolean; detail: string }[];
			};
		};
		expect(data.prerequisites.checkedAt).not.toBeNull();
		expect(data.prerequisites.items.length).toBeGreaterThan(0);
		expect(local.context.prerequisites.current()).toEqual(data.prerequisites);
	});

	test("re-probes automatically after settings and secrets are written", async () => {
		const beforeSettings = local.massed.validateTokenCalls;
		const settingsRes = await local.context.router.handle(
			jsonSend(SETTINGS_ADMIN, "PUT", "/api/settings", { queue: { maxDepth: 7 } }),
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
});

describe("forced password change", () => {
	test("blocks other actions until the password is changed", async () => {
		const forced = await context.auth.createUser("forced", "initial-pw", false, true);
		grantSession(store, forced.id, "forced-token");

		const blocked = await context.router.handle(authed("forced-token", "/api/status"));
		expect(blocked.status).toBe(403);
		expect(await blocked.json()).toEqual({ error: "password change required" });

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
		expect(store.getUser(forced.id)?.mustChangePassword).toBe(false);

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
