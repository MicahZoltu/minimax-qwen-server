import type { Session } from "./types.ts";

// Sessions live in memory only: a control-plane restart signs everyone out, so nothing about a session is written to the control plane's disk.
export interface SessionStore {
	create(tokenHash: string, userId: number, expiresAt: string): Session;
	get(tokenHash: string): Session | null;
	delete(tokenHash: string): void;
	// Ends every session the account holds except the one whose stored hash the caller names, which is the session a password change keeps for the person who made it.
	deleteUserSessions(userId: number, keepTokenHash: string | null): void;
	deleteExpired(): number;
}

export function createSessionStore(options: { now: () => number }): SessionStore {
	const sessions = new Map<string, Session>();
	const timestamp = (): string => new Date(options.now()).toISOString();
	return {
		create(tokenHash, userId, expiresAt) {
			const now = timestamp();
			const session: Session = { tokenHash, userId, expiresAt, createdAt: now, lastSeenAt: now };
			sessions.set(tokenHash, session);
			return { ...session };
		},
		get(tokenHash) {
			const session = sessions.get(tokenHash);
			return session === undefined ? null : { ...session };
		},
		delete(tokenHash) {
			sessions.delete(tokenHash);
		},
		deleteUserSessions(userId, keepTokenHash) {
			for (const [tokenHash, session] of sessions) {
				if (session.userId !== userId || tokenHash === keepTokenHash) continue;
				sessions.delete(tokenHash);
			}
		},
		deleteExpired() {
			const now = options.now();
			let removed = 0;
			for (const [tokenHash, session] of sessions) {
				if (Date.parse(session.expiresAt) <= now) {
					sessions.delete(tokenHash);
					removed += 1;
				}
			}
			return removed;
		},
	};
}
