import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { AccountsStore, NewUser } from "./accounts.ts";
import type { LoginAttempts } from "./login-attempts.ts";
import { Semaphore } from "./semaphore.ts";
import type { SessionStore } from "./sessions.ts";
import type { User } from "./types.ts";

function deriveKey(
	password: string,
	salt: Buffer,
	keylen: number,
	options: { N: number; r: number; p: number },
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, keylen, options, (error, derivedKey) => {
			// Bun reports success with a nullish error rather than strictly null, so this mirrors util.promisify and treats any truthy error as failure.
			if (error) {
				reject(error);
				return;
			}
			resolve(derivedKey);
		});
	});
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;
const TOKEN_BYTES = 32;

export const MAX_CONCURRENT_HASHES = 4;

export type AuthUser = Omit<
	User,
	"passwordHash" | "telaSecretHash" | "telaSecretCreatedAt" | "createdAt" | "updatedAt"
>;

export type LoginFailure = "invalid" | "locked";

export type LoginResult =
	| { token: string; user: AuthUser; expiresAt: string }
	| { error: LoginFailure };

export interface AuthConfig {
	sessionHours: number;
	maxLoginAttempts: number;
	lockoutMinutes: number;
	maxConcurrentHashes?: number;
}

export interface AuthDeps {
	accounts: AccountsStore;
	sessions: SessionStore;
	loginAttempts: LoginAttempts;
	now: () => number;
	config: AuthConfig;
}

export interface AdminBootstrap {
	user: AuthUser;
	password: string;
}

export function toAuthUser(user: User): AuthUser {
	return {
		id: user.id,
		username: user.username,
		isAdmin: user.isAdmin,
		disabled: user.disabled,
		mustChangePassword: user.mustChangePassword,
	};
}

const ADMIN_USERNAME = "admin";

export const MIN_PASSWORD_LENGTH = 8;

export function generatePassword(): string {
	return randomBytes(18).toString("base64url");
}

// The admin password routes and the self change-password path read this one rule, so a password an admin sets on another account is held to the same minimum as one a user sets on their own.
export function weakPasswordMessage(password: string): string | null {
	if (password.length < MIN_PASSWORD_LENGTH) {
		return `password must be at least ${MIN_PASSWORD_LENGTH} characters`;
	}
	return null;
}

export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(SALT_BYTES);
	const derived = await deriveKey(password, salt, SCRYPT_KEYLEN, {
		N: SCRYPT_N,
		r: SCRYPT_R,
		p: SCRYPT_P,
	});
	return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [scheme, nText, rText, pText, saltHex, expectedHex] = stored.split("$");
	if (
		scheme !== "scrypt" ||
		nText === undefined ||
		rText === undefined ||
		pText === undefined ||
		saltHex === undefined ||
		expectedHex === undefined
	) {
		return false;
	}
	const n = Number(nText);
	const r = Number(rText);
	const p = Number(pText);
	const salt = Buffer.from(saltHex, "hex");
	const expected = Buffer.from(expectedHex, "hex");
	if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
	if (salt.length === 0 || expected.length === 0) return false;
	let derived: Buffer;
	try {
		derived = await deriveKey(password, salt, expected.length, { N: n, r, p });
	} catch (error) {
		// scrypt reports malformed stored parameters only by throwing a RangeError, so that failure returns false; any other exception is a programming error and propagates.
		if (error instanceof RangeError) return false;
		throw error;
	}
	return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export class Auth {
	private readonly accounts: AccountsStore;
	private readonly sessions: SessionStore;
	private readonly loginAttempts: LoginAttempts;
	private readonly config: AuthConfig;
	private readonly now: () => number;
	private readonly semaphore: Semaphore;

	constructor(deps: AuthDeps) {
		this.accounts = deps.accounts;
		this.sessions = deps.sessions;
		this.loginAttempts = deps.loginAttempts;
		this.config = deps.config;
		this.now = deps.now;
		this.semaphore = new Semaphore(deps.config.maxConcurrentHashes ?? MAX_CONCURRENT_HASHES);
	}

	private sessionHours(): number {
		return this.config.sessionHours;
	}

	private maxLoginAttempts(): number {
		return this.config.maxLoginAttempts;
	}

	private lockoutMinutes(): number {
		return this.config.lockoutMinutes;
	}

	get activeHashes(): number {
		return this.semaphore.activeCount;
	}

	async createUser(
		username: string,
		password: string,
		isAdmin = false,
		mustChangePassword = false,
	): Promise<AuthUser> {
		const name = username.trim();
		if (name.length === 0) throw new Error("username must not be empty");
		if (password.length === 0) throw new Error("password must not be empty");
		if (this.accounts.getUserByUsername(name) !== null) {
			throw new Error("username already exists");
		}
		const passwordHash = await this.withSlot(() => hashPassword(password));
		const input: NewUser = { username: name, passwordHash, isAdmin, mustChangePassword };
		return toAuthUser(this.accounts.createUser(input));
	}

	async bootstrapAdmin(password?: string): Promise<AdminBootstrap | null> {
		if (this.accounts.listUsers().length > 0) return null;
		const initial = password !== undefined && password.length > 0 ? password : generatePassword();
		const user = await this.createUser(ADMIN_USERNAME, initial, true, true);
		return { user, password: initial };
	}

	// A password change keeps the session that made it — the caller just proved the current password and the page continues into the app view — and ends every other session of the account, so a live session a leaked password opened does not outlive the change the way an administrator's reset evicts it; the Tela link ends with them, because it authenticates without a session at all.
	async changePassword(
		userId: number,
		currentPassword: string,
		newPassword: string,
		currentSessionToken: string,
	): Promise<{ ok: true } | { error: "invalid" | "weak" }> {
		if (weakPasswordMessage(newPassword) !== null) return { error: "weak" };
		const user = this.accounts.getUser(userId);
		if (user === null || user.disabled) return { error: "invalid" };
		const valid = await this.withSlot(() => verifyPassword(currentPassword, user.passwordHash));
		if (!valid) return { error: "invalid" };
		const passwordHash = await this.withSlot(() => hashPassword(newPassword));
		this.accounts.updateUser(userId, { passwordHash, mustChangePassword: false });
		this.sessions.deleteUserSessions(userId, hashToken(currentSessionToken));
		this.accounts.clearTelaSecret(userId);
		return { ok: true };
	}

	async verifyLogin(
		username: string,
		password: string,
		clientKey: string,
	): Promise<LoginResult> {
		const now = this.now();
		const attempts = this.loginAttempts.get(clientKey);
		if (attempts.lockedUntil !== null && Date.parse(attempts.lockedUntil) > now) {
			return { error: "locked" };
		}
		const user = this.accounts.getUserByUsername(username.trim());
		if (user === null || user.disabled) {
			this.loginAttempts.recordFailure(clientKey, this.maxLoginAttempts(), this.lockoutMinutes());
			return { error: "invalid" };
		}
		const valid = await this.withSlot(() => verifyPassword(password, user.passwordHash));
		if (!valid) {
			this.loginAttempts.recordFailure(clientKey, this.maxLoginAttempts(), this.lockoutMinutes());
			return { error: "invalid" };
		}
		this.loginAttempts.clear(clientKey);
		this.sessions.deleteExpired(now);
		const token = randomBytes(TOKEN_BYTES).toString("hex");
		const expiresAt = new Date(now + this.sessionHours() * 3_600_000).toISOString();
		this.sessions.create(hashToken(token), user.id, expiresAt);
		return { token, user: toAuthUser(user), expiresAt };
	}

	async validate(token: string | undefined): Promise<AuthUser | null> {
		return this.liveSession(token);
	}

	// The one reading of whether a token still authenticates, synchronous so the event stream can re-check it on every write: the session exists, has not expired, and its account still exists and is not disabled.
	liveSession(token: string | undefined): AuthUser | null {
		if (token === undefined || token.length === 0) return null;
		const hashed = hashToken(token);
		const session = this.sessions.get(hashed);
		if (session === null) return null;
		if (Date.parse(session.expiresAt) <= this.now()) {
			this.sessions.delete(hashed);
			return null;
		}
		const user = this.accounts.getUser(session.userId);
		if (user === null || user.disabled) {
			this.sessions.delete(hashed);
			return null;
		}
		return toAuthUser(user);
	}

	expiry(token: string | undefined): string | null {
		if (token === undefined || token.length === 0) return null;
		const session = this.sessions.get(hashToken(token));
		if (session === null) return null;
		if (Date.parse(session.expiresAt) <= this.now()) return null;
		return session.expiresAt;
	}

	logout(token: string): void {
		this.sessions.delete(hashToken(token));
	}

	// A password written over an account's old one ends every session that old password opened, so a stolen session does not outlive the reset meant to evict it.
	deleteUserSessions(userId: number): void {
		this.sessions.deleteUserSessions(userId, null);
	}

	private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
		await this.semaphore.acquire();
		try {
			return await fn();
		} finally {
			this.semaphore.release();
		}
	}
}
