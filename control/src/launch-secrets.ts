export interface ResolvedSecrets {
	sessionId: string;
	secrets: Record<string, string>;
}

export interface LaunchSecrets {
	issue(sessionId: string): string;
	resolve(token: string): ResolvedSecrets | null;
	telaApiKey(sessionId: string): string | null;
}

export interface LaunchSecretsOptions {
	hfToken?: string | null;
	hfTokenProvider?: () => string | null;
	ttlMs?: number;
	clock: () => number;
	randomToken: () => string;
}

const DEFAULT_TTL_MS = 30 * 60_000;

interface Entry {
	sessionId: string;
	expiresAt: number;
}

export class TokenLaunchSecrets implements LaunchSecrets {
	private readonly hfToken: string | null;
	private readonly hfTokenProvider: (() => string | null) | null;
	private readonly ttlMs: number;
	private readonly clock: () => number;
	private readonly randomToken: () => string;
	private readonly entries = new Map<string, Entry>();
	private readonly sessionKeys = new Map<string, string>();

	constructor(options: LaunchSecretsOptions) {
		this.hfToken = options.hfToken ?? null;
		this.hfTokenProvider = options.hfTokenProvider ?? null;
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.clock = options.clock;
		this.randomToken = options.randomToken;
	}

	issue(sessionId: string): string {
		this.prune();
		const token = this.randomToken();
		this.entries.set(token, { sessionId, expiresAt: this.clock() + this.ttlMs });
		this.sessionKeys.set(sessionId, this.randomToken());
		return token;
	}

	resolve(token: string): ResolvedSecrets | null {
		if (token.length === 0) return null;
		const entry = this.entries.get(token);
		if (entry === undefined) return null;
		if (this.clock() >= entry.expiresAt) {
			this.entries.delete(token);
			return null;
		}
		const hfToken = this.hfTokenProvider !== null ? this.hfTokenProvider() : this.hfToken;
		const secrets: Record<string, string> = {};
		if (hfToken !== null && hfToken.length > 0) secrets.HF_TOKEN = hfToken;
		const apiKey = this.sessionKeys.get(entry.sessionId);
		if (apiKey !== undefined) secrets.TELA_API_KEY = apiKey;
		return { sessionId: entry.sessionId, secrets };
	}

	telaApiKey(sessionId: string): string | null {
		return this.sessionKeys.get(sessionId) ?? null;
	}

	private prune(): void {
		const now = this.clock();
		for (const [token, entry] of this.entries) {
			if (now >= entry.expiresAt) this.entries.delete(token);
		}
	}
}

export function createLaunchSecrets(options: LaunchSecretsOptions): LaunchSecrets {
	return new TokenLaunchSecrets(options);
}
