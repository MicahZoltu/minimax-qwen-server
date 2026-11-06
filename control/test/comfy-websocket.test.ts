import { describe, expect, test } from "bun:test";
import type { AuthUser } from "../src/auth.ts";
import {
	authorizeComfyWebSocket,
	createComfyWebSocketRelay,
	isComfyWebSocketPath,
	type ComfyRelayClient,
	type ComfyUpstreamSocket,
	type ComfyWebSocketMessage,
} from "../src/routes/comfy-websocket.ts";
import { comfyWebSocketTarget } from "../src/routes/tools.ts";
import { COOKIE_NAME } from "../src/router.ts";

const PUBLIC_ORIGIN = "https://control.example";
const UPSTREAM_URL = "ws://127.0.0.1:8188/ws?clientId=abc";
const MEMBER: AuthUser = {
	id: 7,
	username: "member",
	isAdmin: false,
	disabled: false,
	mustChangePassword: false,
};
const FORCED: AuthUser = { ...MEMBER, id: 8, username: "forced", mustChangePassword: true };

function upgradeRequest(token: string | null, origin: string | null): Request {
	const headers = new Headers();
	if (token !== null) headers.set("cookie", `${COOKIE_NAME}=${token}`);
	if (origin !== null) headers.set("origin", origin);
	return new Request(`${PUBLIC_ORIGIN}/comfy/ws?clientId=abc`, { headers });
}

function authorizationDependencies(
	user: AuthUser | null,
	acceptedToken: string | null = null,
): {
	validate(token: string | undefined): Promise<AuthUser | null>;
	publicOrigin: string;
	comfyPort: number;
} {
	return {
		validate: async (token) => {
			if (acceptedToken !== null && token !== acceptedToken) return null;
			return user;
		},
		publicOrigin: PUBLIC_ORIGIN,
		comfyPort: 8188,
	};
}

class FakeClient implements ComfyRelayClient {
	readyState: number = WebSocket.OPEN;
	sent: ComfyWebSocketMessage[] = [];
	closed = false;

	send(data: ComfyWebSocketMessage): void {
		this.sent.push(data);
	}

	close(): void {
		this.closed = true;
		this.readyState = WebSocket.CLOSED;
	}
}

class FakeUpstream implements ComfyUpstreamSocket {
	readyState: number = WebSocket.CONNECTING;
	sent: ComfyWebSocketMessage[] = [];
	closed = false;
	private readonly openListeners: Array<() => void> = [];
	private readonly messageListeners: Array<(data: unknown) => void> = [];
	private readonly closeListeners: Array<() => void> = [];
	private readonly errorListeners: Array<() => void> = [];

	onOpen(listener: () => void): void {
		this.openListeners.push(listener);
	}

	onMessage(listener: (data: unknown) => void): void {
		this.messageListeners.push(listener);
	}

	onClose(listener: () => void): void {
		this.closeListeners.push(listener);
	}

	onError(listener: () => void): void {
		this.errorListeners.push(listener);
	}

	send(data: ComfyWebSocketMessage): void {
		this.sent.push(data);
	}

	close(): void {
		this.closed = true;
		this.readyState = WebSocket.CLOSED;
	}

	emitOpen(): void {
		this.readyState = WebSocket.OPEN;
		for (const listener of this.openListeners) listener();
	}

	emitMessage(data: unknown): void {
		for (const listener of this.messageListeners) listener(data);
	}

	emitClose(): void {
		this.closed = true;
		this.readyState = WebSocket.CLOSED;
		for (const listener of this.closeListeners) listener();
	}

	emitError(): void {
		for (const listener of this.errorListeners) listener();
	}
}

function fakeRelay(): {
	upstream: FakeUpstream;
	urls: string[];
	relay: ReturnType<typeof createComfyWebSocketRelay>;
} {
	const upstream = new FakeUpstream();
	const urls: string[] = [];
	const relay = createComfyWebSocketRelay((url) => {
		urls.push(url);
		return upstream;
	}, UPSTREAM_URL);
	return { upstream, urls, relay };
}

describe("comfy websocket target", () => {
	test("keeps the /ws path and query string", () => {
		const url = new URL("https://control.example/comfy/ws?clientId=abc&side=left");
		expect(comfyWebSocketTarget(url, 8188)).toBe(
			"ws://127.0.0.1:8188/ws?clientId=abc&side=left",
		);
	});

	test("matches only the exact websocket path", () => {
		expect(isComfyWebSocketPath("/comfy/ws")).toBe(true);
		expect(isComfyWebSocketPath("/comfy/ws/")).toBe(false);
		expect(isComfyWebSocketPath("/comfy/")).toBe(false);
	});
});

describe("comfy websocket authorization", () => {
	const url = new URL(`${PUBLIC_ORIGIN}/comfy/ws?clientId=abc`);

	test("rejects missing and expired session cookies before upgrading", async () => {
		const dependencies = authorizationDependencies(MEMBER, "active-token");
		const missing = await authorizeComfyWebSocket(
			upgradeRequest(null, PUBLIC_ORIGIN),
			url,
			dependencies,
		);
		expect(missing.kind).toBe("reject");
		if (missing.kind !== "reject") throw new Error("expected a rejection");
		expect(missing.response.status).toBe(401);

		const expired = await authorizeComfyWebSocket(
			upgradeRequest("expired-token", PUBLIC_ORIGIN),
			url,
			dependencies,
		);
		expect(expired.kind).toBe("reject");
		if (expired.kind !== "reject") throw new Error("expected a rejection");
		expect(expired.response.status).toBe(401);
	});

	test("enforces the forced-password-change gate", async () => {
		const result = await authorizeComfyWebSocket(
			upgradeRequest("token", PUBLIC_ORIGIN),
			url,
			authorizationDependencies(FORCED),
		);
		expect(result.kind).toBe("reject");
		if (result.kind !== "reject") throw new Error("expected a rejection");
		expect(result.response.status).toBe(403);
		expect(await result.response.json()).toEqual({ error: "password change required" });
	});

	test("rejects a missing or mismatched origin", async () => {
		const origins: Array<string | null> = [
			null,
			"https://elsewhere.example",
			"http://control.example",
			"https://control.example/",
			"https://control.example.evil",
		];
		for (const origin of origins) {
			const result = await authorizeComfyWebSocket(
				upgradeRequest("token", origin),
				url,
				authorizationDependencies(MEMBER),
			);
			expect(result.kind).toBe("reject");
			if (result.kind !== "reject") throw new Error("expected a rejection");
			expect(result.response.status).toBe(403);
		}
	});

	test("authorizes an authenticated same-origin upgrade with the tunnel target", async () => {
		const result = await authorizeComfyWebSocket(
			upgradeRequest("token", PUBLIC_ORIGIN),
			url,
			authorizationDependencies(MEMBER),
		);
		expect(result.kind).toBe("upgrade");
		if (result.kind !== "upgrade") throw new Error("expected an upgrade");
		expect(result.user).toEqual(MEMBER);
		expect(result.data.upstreamUrl).toBe(UPSTREAM_URL);
		expect(result.data.relay).toBeNull();
	});
});

describe("comfy websocket relay", () => {
	test("opens the upstream with only the target URL and relays both directions", () => {
		const { upstream, urls, relay } = fakeRelay();
		const client = new FakeClient();

		relay.open(client);
		expect(urls).toEqual([UPSTREAM_URL]);
		upstream.emitOpen();

		relay.message(client, "hello");
		expect(upstream.sent).toEqual(["hello"]);

		upstream.emitMessage("world");
		upstream.emitMessage(new Uint8Array([1, 2, 3]));
		expect(client.sent[0]).toBe("world");
		const binary = client.sent[1];
		if (!(binary instanceof Uint8Array)) throw new Error("expected a binary frame");
		expect(Array.from(binary)).toEqual([1, 2, 3]);

		relay.close(client);
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});

	test("buffers client frames until the upstream opens", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();

		relay.open(client);
		relay.message(client, "first");
		relay.message(client, new Uint8Array([4, 5]));
		expect(upstream.sent).toEqual([]);

		upstream.emitOpen();
		expect(upstream.sent[0]).toBe("first");
		const binary = upstream.sent[1];
		if (!(binary instanceof Uint8Array)) throw new Error("expected a binary frame");
		expect(Array.from(binary)).toEqual([4, 5]);
	});

	test("closes both peers when the client closes", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();
		relay.open(client);

		relay.close(client);
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});

	test("closes both peers when the upstream closes", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();
		relay.open(client);

		upstream.emitClose();
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});

	test("closes both peers when the upstream errors", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();
		relay.open(client);

		upstream.emitError();
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});

	test("closes both peers when the pending frame cap overflows", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();
		relay.open(client);

		for (let index = 0; index < 64; index += 1) relay.message(client, "x");
		expect(client.closed).toBe(false);

		relay.message(client, "overflow");
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});

	test("closes both peers when the pending byte cap overflows", () => {
		const { upstream, relay } = fakeRelay();
		const client = new FakeClient();
		const halfMiB = "x".repeat(512 * 1024);
		relay.open(client);

		relay.message(client, halfMiB);
		relay.message(client, halfMiB);
		expect(client.closed).toBe(false);

		relay.message(client, "y");
		expect(client.closed).toBe(true);
		expect(upstream.closed).toBe(true);
	});
});
