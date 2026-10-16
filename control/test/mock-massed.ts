import type {
	GpuInventoryWire,
	LaunchResponseWire,
	MassedInstanceWire,
	SshKeyWire,
	TokenValidationWire,
	VmImageWire,
} from "../src/massed/types.ts";

export interface MockResponse {
	status?: number;
	body?: unknown;
	headers?: Record<string, string>;
	delayMs?: number;
}

export interface MockRequestRecord {
	method: string;
	path: string;
	params: Record<string, string>;
	authorization: string | null;
	contentType: string | null;
	body: unknown;
	headers: Headers;
}

export type MockHandler = (
	request: MockRequestRecord,
	call: number,
) => MockResponse | Promise<MockResponse>;

interface Route {
	method: string;
	segments: string[];
	handler: MockHandler;
	calls: number;
}

export function defaultInventory(): GpuInventoryWire {
	return {
		gpu_1x_h200_nvl: {
			instance_type: {
				name: "gpu_1x_h200_nvl",
				description: "1x H200 NVL",
				price_cents_per_hour: 362,
				specs: {
					vcpu_count: 16,
					memory_gib: 180,
					storage_gb: 750,
				},
			},
			regions_with_capacity_available: [{ name: "any", description: "Any region" }],
			capacity_available: 1,
		},
	};
}

export function defaultInstance(uuid = "instance-uuid-1"): MassedInstanceWire {
	return {
		uuid,
		name: "h3-control-test",
		ip: "203.0.113.10",
		username: "root",
		password: "redacted-by-client",
		status: "running",
		os_booted: 1,
		active: 1,
		command_startup: "bash -lc bootstrap",
		image: { id: 7, name: "sglang-diffusion" },
		product: { name: "gpu_1x_h200_nvl", price_hr: "3.620000", final_price_hr: "3.620000" },
	};
}

export class MockMassed {
	readonly url: string;
	readonly requests: MockRequestRecord[] = [];

	inventory: GpuInventoryWire = defaultInventory();
	images: VmImageWire[] = [{ vm_image_id: 7, vm_image_name: "sglang-diffusion" }];
	instances: MassedInstanceWire[] = [];
	sshKeys: SshKeyWire[] = [{ id: "key-1", name: "control", public_key: "ssh-ed25519 AAAA" }];
	launch: { status: number; body: LaunchResponseWire } = {
		status: 202,
		body: { response: "instance-uuid-1" },
	};
	tokenValidation: { status: number; body: TokenValidationWire } = {
		status: 200,
		body: { message: "Valid Token" },
	};

	private readonly server: ReturnType<typeof Bun.serve>;
	private readonly defaults: Route[] = [];
	private readonly overrides: Route[] = [];

	constructor() {
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => this.handle(request),
		});
		this.url = `http://127.0.0.1:${this.port}`;
		this.installDefaults();
	}

	get port(): number {
		return this.server.port ?? 0;
	}

	stop(): void {
		this.server.stop(true);
	}

	override(method: string, path: string, handler: MockHandler): void {
		this.overrides.unshift({
			method: method.toUpperCase(),
			segments: splitPath(path),
			handler,
			calls: 0,
		});
	}

	always(method: string, path: string, response: MockResponse): void {
		this.override(method, path, () => response);
	}

	fail(
		method: string,
		path: string,
		status: number,
		body: unknown = { message: "error", code: "error" },
	): void {
		this.override(method, path, () => ({ status, body }));
	}

	reset(): void {
		this.requests.length = 0;
		this.overrides.length = 0;
		for (const route of this.defaults) route.calls = 0;
	}

	private installDefaults(): void {
		this.defaults.push(
			route("GET", "/gpu-inventory", () => ({ body: { gpu_inventory: this.inventory } })),
			route("GET", "/images", () => ({ body: { images: this.images } })),
			route("GET", "/instance", () => ({ body: { runningInstances: this.instances } })),
			route("GET", "/instance/:uuid", (request) => {
				const found = this.instances.find((entry) => entry.uuid === request.params.uuid);
				if (found === undefined) {
					return { status: 404, body: { message: "instance not found", code: "not_found" } };
				}
				return { body: { runningInstance: found } };
			}),
			route("POST", "/instance/launch", () => ({
				status: this.launch.status,
				body: this.launch.body,
			})),
			route("POST", "/instance/restart", () => ({ status: 202, body: { response: [] } })),
			route("POST", "/instance/terminate", () => ({ status: 202, body: { response: {} } })),
			route("GET", "/ssh-keys", () => ({ body: { sshKeys: this.sshKeys } })),
			route("POST", "/ssh-keys", (request) => {
				const body = asRecord(request.body);
				const key: SshKeyWire = {
					id: `key-${this.sshKeys.length + 1}`,
					name: typeof body?.name === "string" ? body.name : "",
					public_key: typeof body?.publicKey === "string" ? body.publicKey : "",
				};
				this.sshKeys.push(key);
				return {
					status: 200,
					body: { sshKey: { id: key.id, name: key.name } },
				};
			}),
			route("DELETE", "/ssh-keys/:id", () => ({ status: 200, body: { result: {} } })),
			route("POST", "/account/token/validation", () => ({
				status: this.tokenValidation.status,
				body: this.tokenValidation.body,
			})),
			route("GET", "/account/billing", () => ({
				body: {
					billingMethod: "creditcard",
					rechargeThresholdCents: 1000,
					rechargeThreshold: 10,
					rechargeAmountCents: 2000,
					rechargeAmount: 20,
				},
			})),
			route("GET", "/storage-volumes", () => ({ body: { storageVolumes: [] } })),
			route("POST", "/storage-volumes", () => ({
				status: 201,
				body: { storageVolume: { id: "vol-1", name: "h3-artifacts", status: "creating" } },
			})),
			route("DELETE", "/storage-volumes/:id", () => ({
				status: 200,
				body: { result: { deleted: true } },
			})),
		);
	}

	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method.toUpperCase();
		const path = url.pathname;
		const body = await readBody(request);
		const match = this.match(method, path);
		const record: MockRequestRecord = {
			method,
			path,
			params: match?.params ?? {},
			authorization: request.headers.get("authorization"),
			contentType: request.headers.get("content-type"),
			body,
			headers: request.headers,
		};
		this.requests.push(record);
		if (match === null) {
			return json({ message: "not found", code: "not_found" }, 404);
		}
		const call = match.route.calls;
		match.route.calls += 1;
		const response = await match.route.handler(record, call);
		if (response.delayMs !== undefined && response.delayMs > 0) {
			await Bun.sleep(response.delayMs);
		}
		return json(response.body, response.status ?? 200, response.headers);
	}

	private match(
		method: string,
		path: string,
	): { route: Route; params: Record<string, string> } | null {
		const segments = splitPath(path);
		for (const route of this.overrides) {
			const params = matchRoute(route, method, segments);
			if (params !== null) return { route, params };
		}
		for (const route of this.defaults) {
			const params = matchRoute(route, method, segments);
			if (params !== null) return { route, params };
		}
		return null;
	}
}

function route(method: string, path: string, handler: MockHandler): Route {
	return { method: method.toUpperCase(), segments: splitPath(path), handler, calls: 0 };
}

function splitPath(path: string): string[] {
	return path.split("/").filter((segment) => segment.length > 0);
}

function matchRoute(
	route: Route,
	method: string,
	segments: string[],
): Record<string, string> | null {
	if (route.method !== method || route.segments.length !== segments.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < route.segments.length; i += 1) {
		const expected = route.segments[i] as string;
		const actual = segments[i] as string;
		if (expected.startsWith(":")) {
			params[expected.slice(1)] = decodeURIComponent(actual);
		} else if (expected !== actual) {
			return null;
		}
	}
	return params;
}

async function readBody(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text.length === 0) return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	if (body === undefined) return new Response(null, { status, headers });
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}
