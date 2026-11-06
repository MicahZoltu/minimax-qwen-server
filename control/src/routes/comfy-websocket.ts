import type { AuthUser } from "../auth.ts";
import { errorResponse } from "./shared.ts";
import { authenticateComfySession, comfyWebSocketTarget } from "./tools.ts";

export const COMFY_WEBSOCKET_PATH = "/comfy/ws";

const MAX_PENDING_FRAMES = 64;
const MAX_PENDING_BYTES = 1024 * 1024;
const textEncoder = new TextEncoder();

export type ComfyWebSocketMessage = string | Uint8Array;

export interface ComfyRelayClient {
	readonly readyState: number;
	send(data: ComfyWebSocketMessage): void;
	close(): void;
}

export interface ComfyUpstreamSocket {
	readonly readyState: number;
	send(data: ComfyWebSocketMessage): void;
	close(): void;
	onOpen(listener: () => void): void;
	onMessage(listener: (data: unknown) => void): void;
	onClose(listener: () => void): void;
	onError(listener: () => void): void;
}

export type ComfyUpstreamConnector = (url: string) => ComfyUpstreamSocket;

export interface ComfyWebSocketRelay {
	open(client: ComfyRelayClient): void;
	message(client: ComfyRelayClient, message: ComfyWebSocketMessage): void;
	close(client: ComfyRelayClient): void;
}

interface ComfyWebSocketRelayState {
	upstream: ComfyUpstreamSocket | null;
	upstreamOpen: boolean;
	closed: boolean;
	pending: ComfyWebSocketMessage[];
	pendingBytes: number;
}

export interface ComfyWebSocketData {
	upstreamUrl: string;
	relay: ComfyWebSocketRelay | null;
}

export type ComfyWebSocketAuthorization =
	| { kind: "upgrade"; data: ComfyWebSocketData; user: AuthUser }
	| { kind: "reject"; response: Response };

export function isComfyWebSocketPath(pathname: string): boolean {
	return pathname === COMFY_WEBSOCKET_PATH;
}

function isComfyWebSocketOriginAllowed(
	origin: string | null,
	publicOrigin: string,
): boolean {
	return origin !== null && origin === publicOrigin;
}

export async function authorizeComfyWebSocket(
	req: Request,
	url: URL,
	dependencies: {
		validate(token: string | undefined): Promise<AuthUser | null>;
		publicOrigin: string;
		comfyPort: number;
	},
): Promise<ComfyWebSocketAuthorization> {
	const session = await authenticateComfySession(req, { validate: dependencies.validate });
	if (session.kind === "unauthorized") {
		return { kind: "reject", response: errorResponse("unauthorized", 401) };
	}
	if (session.kind === "password-change-required") {
		return { kind: "reject", response: errorResponse("password change required", 403) };
	}
	if (!isComfyWebSocketOriginAllowed(req.headers.get("origin"), dependencies.publicOrigin)) {
		return { kind: "reject", response: errorResponse("forbidden", 403) };
	}
	return {
		kind: "upgrade",
		user: session.user,
		data: {
			upstreamUrl: comfyWebSocketTarget(url, dependencies.comfyPort),
			relay: null,
		},
	};
}

function toComfyWebSocketMessage(data: unknown): ComfyWebSocketMessage | null {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (data instanceof Uint8Array) return data;
	return null;
}

function comfyWebSocketMessageByteLength(message: ComfyWebSocketMessage): number {
	if (typeof message === "string") return textEncoder.encode(message).byteLength;
	return message.byteLength;
}

export function createComfyWebSocketRelay(
	connectUpstream: ComfyUpstreamConnector,
	upstreamUrl: string,
): ComfyWebSocketRelay {
	const state: ComfyWebSocketRelayState = {
		upstream: null,
		upstreamOpen: false,
		closed: false,
		pending: [],
		pendingBytes: 0,
	};

	function closeUpstream(): void {
		const upstream = state.upstream;
		state.upstream = null;
		state.upstreamOpen = false;
		state.pending.length = 0;
		state.pendingBytes = 0;
		if (upstream === null) return;
		if (
			upstream.readyState === WebSocket.CONNECTING ||
			upstream.readyState === WebSocket.OPEN
		) {
			upstream.close();
		}
	}

	function closeBoth(client: ComfyRelayClient): void {
		if (!state.closed) {
			state.closed = true;
			if (
				client.readyState === WebSocket.CONNECTING ||
				client.readyState === WebSocket.OPEN
			) {
				client.close();
			}
		}
		closeUpstream();
	}

	return {
		open(client) {
			if (state.closed) return;
			const upstream = connectUpstream(upstreamUrl);
			state.upstream = upstream;
			upstream.onOpen(() => {
				if (state.closed) {
					closeUpstream();
					return;
				}
				state.upstreamOpen = true;
				const pending = state.pending.splice(0);
				state.pendingBytes = 0;
				for (const message of pending) upstream.send(message);
			});
			upstream.onMessage((data) => {
				if (state.closed) return;
				const message = toComfyWebSocketMessage(data);
				if (message === null) {
					closeBoth(client);
					return;
				}
				client.send(message);
			});
			upstream.onError(() => closeBoth(client));
			upstream.onClose(() => closeBoth(client));
		},
		message(client, message) {
			if (state.closed) return;
			if (state.upstreamOpen && state.upstream !== null) {
				state.upstream.send(message);
				return;
			}
			const frameBytes = comfyWebSocketMessageByteLength(message);
			if (
				state.pending.length >= MAX_PENDING_FRAMES ||
				state.pendingBytes + frameBytes > MAX_PENDING_BYTES
			) {
				closeBoth(client);
				return;
			}
			state.pending.push(message);
			state.pendingBytes += frameBytes;
		},
		close(client) {
			closeBoth(client);
		},
	};
}

function createWebSocketUpstream(url: string): ComfyUpstreamSocket {
	const socket = new WebSocket(url);
	socket.binaryType = "arraybuffer";
	return {
		get readyState() {
			return socket.readyState;
		},
		send: (data) => socket.send(data),
		close: () => socket.close(),
		onOpen: (listener) => socket.addEventListener("open", () => listener()),
		onMessage: (listener) =>
			socket.addEventListener("message", (event) => listener(event.data)),
		onClose: (listener) => socket.addEventListener("close", () => listener()),
		onError: (listener) => socket.addEventListener("error", () => listener()),
	};
}

export function createComfyWebSocketHandler(dependencies: {
	connectUpstream: ComfyUpstreamConnector;
}): Bun.WebSocketHandler<ComfyWebSocketData> {
	return {
		open(ws) {
			const relay = createComfyWebSocketRelay(
				dependencies.connectUpstream,
				ws.data.upstreamUrl,
			);
			ws.data.relay = relay;
			relay.open(ws);
		},
		message(ws, message) {
			const relay = ws.data.relay;
			if (relay === null) return;
			relay.message(ws, message);
		},
		close(ws) {
			const relay = ws.data.relay;
			if (relay === null) return;
			relay.close(ws);
		},
	};
}

export const comfyWebSocketHandler = createComfyWebSocketHandler({
	connectUpstream: createWebSocketUpstream,
});
