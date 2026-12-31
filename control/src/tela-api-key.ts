// The engine API key is the one credential the control plane keeps in its own store instead of in `/secrets`: the engine is started with it, every adapter presents it over the tunnel, and both must be the same value across a control-plane restart, so it is stored per session and handed out from one place.
export interface TelaApiKeys {
	// The stored key for a session, or null when this control plane holds none, so a caller deciding whether a running instance can still be used reads the answer that was stored rather than minting a key the engine never saw.
	telaApiKey(sessionId: string): string | null;
	// The stored key for a session, generating and storing one when there is none.
	ensureTelaApiKey(sessionId: string): string;
}

export interface TelaApiKeyOptions {
	load: (sessionId: string) => string | null;
	save: (sessionId: string, apiKey: string) => void;
	randomKey: () => string;
}

class StoredTelaApiKeys implements TelaApiKeys {
	private readonly load: (sessionId: string) => string | null;
	private readonly save: (sessionId: string, apiKey: string) => void;
	private readonly randomKey: () => string;
	private readonly cache = new Map<string, string>();

	constructor(options: TelaApiKeyOptions) {
		this.load = options.load;
		this.save = options.save;
		this.randomKey = options.randomKey;
	}

	telaApiKey(sessionId: string): string | null {
		const cached = this.cache.get(sessionId);
		if (cached !== undefined) return cached;
		const stored = this.load(sessionId);
		if (stored === null || stored.length === 0) return null;
		this.cache.set(sessionId, stored);
		return stored;
	}

	ensureTelaApiKey(sessionId: string): string {
		const stored = this.telaApiKey(sessionId);
		if (stored !== null) return stored;
		const apiKey = this.randomKey();
		this.save(sessionId, apiKey);
		this.cache.set(sessionId, apiKey);
		return apiKey;
	}
}

export function createTelaApiKeys(options: TelaApiKeyOptions): TelaApiKeys {
	return new StoredTelaApiKeys(options);
}
