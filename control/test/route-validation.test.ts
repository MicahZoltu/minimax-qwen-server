import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { MassedTransportError } from "../src/massed/types.ts";
import { SshError } from "../src/remote/ssh.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { registerRoutes } from "../src/routes/index.ts";
import {
	grantSession,
	makeContext,
	makeInstanceRecord,
	requireRecord,
	requireString,
	type Harness,
} from "./fakes.ts";

let store: Store;
let harness: Harness;
let context: AppContext;
const ADMIN_TOKEN = "route-validation-admin";

function authed(path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("cookie", `${COOKIE_NAME}=${ADMIN_TOKEN}`);
	return new Request(`https://localhost${path}`, { ...init, headers });
}

function jsonMutate(path: string, method: string, body: unknown): Request {
	return authed(path, {
		method,
		headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
		body: JSON.stringify(body),
	});
}

async function submitJob(): Promise<string> {
	const created = await context.router.handle(
		jsonMutate("/api/queue", "POST", {
			model: "tela",
			kind: "workflow",
			params: { request: { prompt: "x" } },
		}),
	);
	const job = requireRecord(requireRecord(await created.json(), "response body").job, "job");
	return requireString(job.id, "job id");
}

beforeEach(async () => {
	store = Store.open(":memory:");
	harness = makeContext(store);
	context = harness.context;
	registerRoutes(context.router);
	const admin = await context.auth.createUser("admin", "secret", true);
	grantSession(store, admin.id, ADMIN_TOKEN);
});

afterEach(() => {
	store.close();
});

describe("queue reorder guards", () => {
	test("rejects reordering a job that is not queued", async () => {
		const id = await submitJob();
		context.queue.setStatus(id, "running");
		const res = await context.router.handle(
			jsonMutate(`/api/queue/${id}`, "PATCH", { position: 0 }),
		);
		expect(res.status).toBe(409);
	});

	test("rejects bumping a job that is not queued", async () => {
		const id = await submitJob();
		context.queue.setStatus(id, "running");
		const res = await context.router.handle(
			authed(`/api/queue/${id}/bump`, { method: "POST", headers: { [CSRF_HEADER]: "1" } }),
		);
		expect(res.status).toBe(409);
	});
});

describe("host status error classification", () => {
	test("reports the models the host status provider found", async () => {
		harness.provisioner.record = makeInstanceRecord();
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

		const res = await context.router.handle(authed("/api/status"));

		expect(res.status).toBe(200);
		expect(requireRecord(await res.json(), "status").models).toEqual([
			{
				name: "tela",
				container: "tela",
				port: 8765,
				running: true,
				health: "ok",
				vramUsedMb: 81920,
				vramUsedGb: 80,
			},
		]);
	});

	test("reports no models when the host status provider fails with an ssh error", async () => {
		harness.provisioner.record = makeInstanceRecord();
		harness.hostStatus.statusFailure = new SshError("ssh connection refused");

		const res = await context.router.handle(authed("/api/status"));

		expect(res.status).toBe(200);
		expect(requireRecord(await res.json(), "status").models).toEqual([]);
	});

	test("propagates a programming error from the host status provider instead of reporting no models", async () => {
		harness.provisioner.record = makeInstanceRecord();
		harness.hostStatus.statusFailure = new TypeError("bug");

		const res = await context.router.handle(authed("/api/status"));

		expect(res.status).toBe(500);
	});
});

describe("instance availability error classification", () => {
	test("reports a failed vendor inventory read instead of a product refusal", async () => {
		harness.massed.inventory = async () => {
			throw new MassedTransportError("inventory down");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			availability: {
				productName: null,
				launchable: false,
				refusal: null,
				inventoryRead: "failed",
			},
		});
	});

	test("propagates a programming error instead of masking it", async () => {
		harness.massed.inventory = async () => {
			throw new TypeError("bug");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(500);
	});
});
