export interface ResolvedSecrets {
	sessionId: string;
	secrets: Record<string, string>;
}

export interface LaunchSecrets {
	issue(sessionId: string): string;
	resolve(token: string): ResolvedSecrets | null;
	revoke(token: string): void;
	// A restart reboots the instance, whose startup command fetches the payload and secrets again with the pass the launch embedded in it, so renewing the pass gives that boot a fresh lifetime; it answers false for a token the control plane no longer holds.
	renew(token: string): boolean;
	telaApiKey(sessionId: string): string | null;
}

export interface LaunchSecretsOptions {
	hfToken?: string | null;
	hfTokenProvider?: () => string | null;
	loadTelaApiKey?: (sessionId: string) => string | null;
	saveTelaApiKey?: (sessionId: string, apiKey: string) => void;
	ttlMs: number;
	clock: () => number;
	randomToken: () => string;
}

// The lifetime is two boot allowances measured from `issue()`, which covers every payload fetch of the boot; the second window `awaitReady` allows opens only after the launch call and the restart, so the token expires before that window reaches its own deadline.
// It is the ceiling rather than the usual life: the write that settles a launch record in error or terminated revokes the token, so a launch that ends that way ends its token early, and a restart renews it rather than issuing a new one because the instance's startup command still carries this token.
export function launchTokenTtlMs(bootTimeoutSec: number): number {
	return bootTimeoutSec * 2 * 1_000;
}

// A pass renews at most a day past its issue, so a launch that keeps restarting cannot keep the token, and the secrets it fetches, alive for the whole control-plane process.
export const LAUNCH_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

interface Entry {
	sessionId: string;
	issuedAt: number;
	expiresAt: number;
}

interface SessionKey {
	apiKey: string;
	expiresAt: number;
}

export class TokenLaunchSecrets implements LaunchSecrets {
	private readonly hfToken: string | null;
	private readonly hfTokenProvider: (() => string | null) | null;
	private readonly loadTelaApiKey: ((sessionId: string) => string | null) | null;
	private readonly saveTelaApiKey: ((sessionId: string, apiKey: string) => void) | null;
	private readonly ttlMs: number;
	private readonly clock: () => number;
	private readonly randomToken: () => string;
	private readonly entries = new Map<string, Entry>();
	private readonly sessionKeys = new Map<string, SessionKey>();

	constructor(options: LaunchSecretsOptions) {
		this.hfToken = options.hfToken ?? null;
		this.hfTokenProvider = options.hfTokenProvider ?? null;
		this.loadTelaApiKey = options.loadTelaApiKey ?? null;
		this.saveTelaApiKey = options.saveTelaApiKey ?? null;
		this.ttlMs = options.ttlMs;
		this.clock = options.clock;
		this.randomToken = options.randomToken;
	}

	issue(sessionId: string): string {
		this.prune();
		const token = this.randomToken();
		const now = this.clock();
		const expiresAt = now + this.ttlMs;
		this.entries.set(token, { sessionId, issuedAt: now, expiresAt });
		const apiKey = this.randomToken();
		this.sessionKeys.set(sessionId, { apiKey, expiresAt });
		this.saveTelaApiKey?.(sessionId, apiKey);
		return token;
	}

	resolve(token: string): ResolvedSecrets | null {
		if (token.length === 0) return null;
		const entry = this.entries.get(token);
		if (entry === undefined) return null;
		// An expired pass answers nothing here while its entry stays until a later issue() prunes it or revoke() drops it, so a restart can still renew the pass of an instance that idled past it.
		if (this.clock() >= entry.expiresAt) return null;
		const hfToken = this.hfTokenProvider !== null ? this.hfTokenProvider() : this.hfToken;
		const secrets: Record<string, string> = {};
		if (hfToken !== null && hfToken.length > 0) secrets.HF_TOKEN = hfToken;
		const apiKey = this.telaApiKey(entry.sessionId);
		if (apiKey !== null) secrets.TELA_API_KEY = apiKey;
		return { sessionId: entry.sessionId, secrets };
	}

	// The token reaches the one response that carries the instance's secrets and the vendor's copy of the launch command, so a launch whose record settles in error or terminated gives up the one token that launched it rather than leaving it resolvable for the rest of the lifetime; another launch of the same session keeps its own token, and the session's engine API key stays because the engine it belongs to outlives the launch.
	revoke(token: string): void {
		this.entries.delete(token);
	}

	// The token lives in this process alone, so a restart of the control plane cannot renew a pass it no longer holds; an idled instance's pass is still held here past its lifetime, which is what keeps a restart of that instance able to fetch its payload, up to the fixed maximum age from issue.
	renew(token: string): boolean {
		const entry = this.entries.get(token);
		if (entry === undefined) return false;
		const now = this.clock();
		const ceiling = entry.issuedAt + LAUNCH_TOKEN_MAX_AGE_MS;
		if (now >= ceiling) return false;
		const expiresAt = Math.min(now + this.ttlMs, ceiling);
		entry.expiresAt = expiresAt;
		const sessionKey = this.sessionKeys.get(entry.sessionId);
		// This extends only that cache entry's lifetime; the key is reloaded from the store once the cache entry expires.
		if (sessionKey !== undefined) sessionKey.expiresAt = expiresAt;
		return true;
	}

	telaApiKey(sessionId: string): string | null {
		const now = this.clock();
		const entry = this.sessionKeys.get(sessionId);
		if (entry !== undefined) {
			if (now < entry.expiresAt) return entry.apiKey;
			this.sessionKeys.delete(sessionId);
		}
		const persisted = this.loadTelaApiKey?.(sessionId) ?? null;
		if (persisted === null || persisted.length === 0) return null;
		this.sessionKeys.set(sessionId, { apiKey: persisted, expiresAt: now + this.ttlMs });
		return persisted;
	}

	private prune(): void {
		const now = this.clock();
		for (const [token, entry] of this.entries) {
			if (now >= entry.expiresAt) this.entries.delete(token);
		}
		for (const [sessionId, entry] of this.sessionKeys) {
			if (now >= entry.expiresAt) this.sessionKeys.delete(sessionId);
		}
	}
}

export function createLaunchSecrets(options: LaunchSecretsOptions): LaunchSecrets {
	return new TokenLaunchSecrets(options);
}
