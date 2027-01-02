import type { LoginAttempt } from "./types.ts";

export interface LoginAttempts {
	get(clientKey: string): LoginAttempt;
	recordFailure(clientKey: string, maxAttempts: number, lockoutMinutes: number): void;
	clear(clientKey: string): void;
}

interface AttemptEntry {
	count: number;
	lockedUntil: string | null;
	// When the window the last failure opened ends: past it the entry is dropped, so a lockout that is over and a failure count older than the window no longer count and a long-running process holds no entry for a client key it once saw.
	expiresAt: number;
}

// A failed login is unauthenticated input, so a sweep over every held key on every attempt would cost more as an attacker spreads attempts across keys; the sweep runs at most this often.
const PRUNE_INTERVAL_MS = 60_000;

export function createLoginAttempts(options: { now: () => number }): LoginAttempts {
	const entries = new Map<string, AttemptEntry>();
	let nextSweepAt = 0;
	const sweep = (now: number): void => {
		if (now < nextSweepAt) return;
		nextSweepAt = now + PRUNE_INTERVAL_MS;
		for (const [clientKey, entry] of entries) {
			if (entry.expiresAt <= now) entries.delete(clientKey);
		}
	};
	const current = (clientKey: string, now: number): AttemptEntry | null => {
		const entry = entries.get(clientKey);
		if (entry === undefined) return null;
		if (entry.expiresAt <= now) {
			entries.delete(clientKey);
			return null;
		}
		return entry;
	};
	return {
		get(clientKey) {
			const entry = current(clientKey, options.now());
			if (entry === null) return { clientKey, count: 0, lockedUntil: null };
			return { clientKey, count: entry.count, lockedUntil: entry.lockedUntil };
		},
		recordFailure(clientKey, maxAttempts, lockoutMinutes) {
			const now = options.now();
			sweep(now);
			const existing = current(clientKey, now);
			// A failure while the lockout still runs neither grows the count nor moves the lockout.
			if (existing !== null && existing.lockedUntil !== null) return;
			const count = (existing === null ? 0 : existing.count) + 1;
			const windowMs = lockoutMinutes * 60_000;
			entries.set(clientKey, {
				count,
				lockedUntil: count >= maxAttempts ? new Date(now + windowMs).toISOString() : null,
				expiresAt: now + windowMs,
			});
		},
		clear(clientKey) {
			entries.delete(clientKey);
		},
	};
}
