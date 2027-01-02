import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppContext } from "../src/context.ts";
import { Store } from "../src/db.ts";
import { createJobStore, type JobStore } from "../src/jobs.ts";
import { Logger } from "../src/logger.ts";
import { MassedTransportError } from "../src/massed/types.ts";
import { SshError } from "../src/remote/ssh.ts";
import { COOKIE_NAME, CSRF_HEADER } from "../src/router.ts";
import { registerRoutes } from "../src/routes/index.ts";
import {
	grantSession,
	makeContext,
	makeInstanceRecord,
	requireArray,
	requireRecord,
	requireString,
	type Harness,
} from "./fakes.ts";

let store: Store;
let jobs: JobStore;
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
	jobs = createJobStore({ now: () => Date.now() });
	harness = makeContext(store, jobs);
	context = harness.context;
	registerRoutes(context.router);
	const admin = await context.auth.createUser("admin", "secret", true);
	grantSession(harness.sessions, admin.id, ADMIN_TOKEN);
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

	test("names the failed host status read in the snapshot and the log instead of reporting no models silently", async () => {
		const lines: string[] = [];
		const logged = makeContext(store, jobs, {
			accounts: harness.accounts,
			sessions: harness.sessions,
			logger: new Logger("warn", (line) => lines.push(line), null),
		});
		registerRoutes(logged.context.router);
		logged.provisioner.record = makeInstanceRecord();
		logged.hostStatus.statusFailure = new SshError("ssh handshake failed: token=host-status-token");

		const res = await logged.context.router.handle(authed("/api/status"));

		expect(res.status).toBe(200);
		const snapshot = requireRecord(await res.json(), "status");
		expect(snapshot.models).toEqual([]);
		const reason = requireString(snapshot.modelsReadReason, "modelsReadReason");
		expect(reason).toContain("ssh handshake failed");
		expect(reason).not.toContain("host-status-token");
		expect(lines.some((line) => line.includes("host status read failed"))).toBe(true);
	});

	test("propagates a programming error from the host status provider instead of reporting no models", async () => {
		harness.provisioner.record = makeInstanceRecord();
		harness.hostStatus.statusFailure = new TypeError("bug");

		const res = await context.router.handle(authed("/api/status"));

		expect(res.status).toBe(500);
	});
});

describe("instance availability error classification", () => {
	test("reports a failed vendor inventory read with the redacted vendor reason instead of a product refusal", async () => {
		harness.massed.inventory = async () => {
			throw new MassedTransportError("inventory down: token=inventory-read-token");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(200);
		const availability = requireRecord(
			requireRecord(await res.json(), "availability response").availability,
			"availability",
		);
		expect(availability.productName).toBeNull();
		expect(availability.launchable).toBe(false);
		expect(availability.refusal).toBeNull();
		expect(availability.inventoryRead).toBe("failed");
		const reason = requireString(availability.inventoryReadReason, "inventoryReadReason");
		expect(reason).toContain("inventory down");
		expect(reason).not.toContain("inventory-read-token");
	});

	test("carries the redacted vendor reason on the price route too", async () => {
		harness.massed.inventory = async () => {
			throw new MassedTransportError("inventory down for Authorization: Bearer price-read-token");
		};
		const res = await context.router.handle(authed("/api/instance/price"));
		expect(res.status).toBe(200);
		const price = requireRecord(await res.json(), "price response");
		expect(price.productName).toBeNull();
		const reason = requireString(price.inventoryReadReason, "inventoryReadReason");
		expect(reason).toContain("inventory down");
		expect(reason).not.toContain("price-read-token");
	});

	test("propagates a programming error instead of masking it", async () => {
		harness.massed.inventory = async () => {
			throw new TypeError("bug");
		};
		const res = await context.router.handle(authed("/api/instance/availability"));
		expect(res.status).toBe(500);
	});
});

describe("log route response shape", () => {
	test("answers an admin with only a lines array of strings and no-store caching", async () => {
		context.logs.record("{\"message\":\"control-plane-line\"}");

		const res = await context.router.handle(authed("/api/logs"));

		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = requireRecord(await res.json(), "logs response");
		expect(Object.keys(body)).toEqual(["lines"]);
		const lines = requireArray(body.lines, "lines");
		expect(lines).toEqual(["{\"message\":\"control-plane-line\"}"]);
		expect(lines.every((line) => typeof line === "string")).toBe(true);
	});
});

describe("settings route tela validation", () => {
	test("rejects a LoRA link outside huggingface.co with the field path in the error", async () => {
		const res = await context.router.handle(
			jsonMutate("/api/settings", "PUT", {
				web: { publicOrigin: "https://control.example" },
				tela: { loraUrl: "https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors" },
			}),
		);

		expect(res.status).toBe(400);
		const body = requireRecord(await res.json(), "response body");
		expect(requireString(body.error, "error")).toContain("settings.tela.loraUrl");
	});

	test("rejects steps beside a sigma schedule with both field paths in the error", async () => {
		const res = await context.router.handle(
			jsonMutate("/api/settings", "PUT", {
				web: { publicOrigin: "https://control.example" },
				tela: { steps: 28, sigmaKnots: "1.0,0.0" },
			}),
		);

		expect(res.status).toBe(400);
		const body = requireRecord(await res.json(), "response body");
		const error = requireString(body.error, "error");
		expect(error).toContain("settings.tela.steps");
		expect(error).toContain("settings.tela.sigmaKnots");
	});
});
