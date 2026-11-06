import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { MassedTransportError } from "../src/massed/types.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { registerRoutes } from "../src/routes/index.ts";
import { parseModelStatuses } from "../src/routes/status.ts";
import { grantSession, makeContext, requireRecord, requireString, type Harness } from "./fakes.ts";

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
		jsonMutate("/api/queue", "POST", { model: "comfy", kind: "workflow", params: { graph: {} } }),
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

describe("parseModelStatuses", () => {
	test("returns no models for malformed payloads", () => {
		expect(parseModelStatuses("not json")).toEqual([]);
		expect(parseModelStatuses("[]")).toEqual([]);
		expect(parseModelStatuses('{"models": 5}')).toEqual([]);
		expect(parseModelStatuses("{}")).toEqual([]);
	});

	test("skips malformed entries and normalizes valid ones", () => {
		const models = parseModelStatuses(
			JSON.stringify({ models: [null, 5, { name: 7 }, { name: "comfy", health: "weird" }] }),
		);
		expect(models).toEqual([
			{
				name: "comfy",
				container: "comfy",
				port: 0,
				running: false,
				health: "down",
				vramUsedMb: 0,
				vramUsedGb: 0,
			},
		]);
	});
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

describe("instance availability error classification", () => {
	test("reports unavailable capacity for a typed massed failure", async () => {
		harness.massed.inventory = async () => {
			throw new MassedTransportError("inventory down");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ availability: { capacityAvailable: false } });
	});

	test("propagates a programming error instead of masking it", async () => {
		harness.massed.inventory = async () => {
			throw new TypeError("bug");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(500);
	});
});
