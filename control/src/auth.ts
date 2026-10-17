import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Store, NewUser } from "./db.ts";
import type { SettingsProvider } from "./settings.ts";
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

export type AuthUser = Omit<User, "passwordHash" | "createdAt" | "updatedAt">;

export type LoginFailure = "invalid" | "locked";

export type LoginResult =
	| { token: string; user: AuthUser; expiresAt: string }
	| { error: LoginFailure };

export interface AuthConfig {
	sessionHours?: number;
	maxLoginAttempts?: number;
	lockoutMinutes?: number;
	maxConcurrentHashes?: number;
	now?: () => number;
	settingsProvider?: SettingsProvider;
}

export interface AdminBootstrap {
	user: AuthUser;
	password: string;
}

export class Semaphore {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly limit: number) {}

	get activeCount(): number {
		return this.active;
	}

	get waitingCount(): number {
		return this.waiters.length;
	}

	async acquire(): Promise<void> {
		while (this.active >= this.limit) {
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
		this.active += 1;
	}

	release(): void {
		if (this.active > 0) this.active -= 1;
		const next = this.waiters.shift();
		if (next !== undefined) next();
	}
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

export function generatePassword(): string {
	return randomBytes(18).toString("base64url");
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
	private readonly store: Store;
	private readonly config: AuthConfig;
	private readonly now: () => number;
	private readonly semaphore: Semaphore;

	constructor(store: Store, config: AuthConfig) {
		this.store = store;
		this.config = config;
		this.now = config.now ?? Date.now;
		this.semaphore = new Semaphore(config.maxConcurrentHashes ?? MAX_CONCURRENT_HASHES);
	}

	private sessionHours(): number {
		const live = this.config.settingsProvider?.get().web.sessionHours;
		return live ?? this.config.sessionHours ?? 168;
	}

	private maxLoginAttempts(): number {
		const live = this.config.settingsProvider?.get().security.maxLoginAttempts;
		return live ?? this.config.maxLoginAttempts ?? 5;
	}

	private lockoutMinutes(): number {
		const live = this.config.settingsProvider?.get().security.lockoutMinutes;
		return live ?? this.config.lockoutMinutes ?? 15;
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
		if (this.store.getUserByUsername(name) !== null) {
			throw new Error("username already exists");
		}
		const passwordHash = await this.withSlot(() => hashPassword(password));
		const input: NewUser = { username: name, passwordHash, isAdmin, mustChangePassword };
		return toAuthUser(this.store.createUser(input));
	}

	async bootstrapAdmin(password?: string): Promise<AdminBootstrap | null> {
		if (this.store.listUsers().length > 0) return null;
		const initial = password !== undefined && password.length > 0 ? password : generatePassword();
		const user = await this.createUser(ADMIN_USERNAME, initial, true, true);
		return { user, password: initial };
	}

	async changePassword(
		userId: number,
		currentPassword: string,
		newPassword: string,
	): Promise<{ ok: true } | { error: "invalid" | "weak" }> {
		if (newPassword.length < 8) return { error: "weak" };
		const user = this.store.getUser(userId);
		if (user === null || user.disabled) return { error: "invalid" };
		const valid = await this.withSlot(() => verifyPassword(currentPassword, user.passwordHash));
		if (!valid) return { error: "invalid" };
		const passwordHash = await this.withSlot(() => hashPassword(newPassword));
		this.store.updateUser(userId, { passwordHash, mustChangePassword: false });
		return { ok: true };
	}

	async verifyLogin(
		username: string,
		password: string,
		clientKey: string,
	): Promise<LoginResult> {
		const now = this.now();
		const attempts = this.store.getLoginAttempts(clientKey);
		if (attempts.lockedUntil !== null && Date.parse(attempts.lockedUntil) > now) {
			return { error: "locked" };
		}
		const user = this.store.getUserByUsername(username.trim());
		if (user === null || user.disabled) {
			this.store.recordLoginFailure(clientKey, this.maxLoginAttempts(), this.lockoutMinutes());
			return { error: "invalid" };
		}
		const valid = await this.withSlot(() => verifyPassword(password, user.passwordHash));
		if (!valid) {
			this.store.recordLoginFailure(clientKey, this.maxLoginAttempts(), this.lockoutMinutes());
			return { error: "invalid" };
		}
		this.store.clearLoginFailures(clientKey);
		this.store.deleteExpiredSessions(new Date(now).toISOString());
		const token = randomBytes(TOKEN_BYTES).toString("hex");
		const expiresAt = new Date(now + this.sessionHours() * 3_600_000).toISOString();
		this.store.createSession(hashToken(token), user.id, expiresAt);
		return { token, user: toAuthUser(user), expiresAt };
	}

	async validate(token: string | undefined): Promise<AuthUser | null> {
		if (token === undefined || token.length === 0) return null;
		const hashed = hashToken(token);
		const session = this.store.getSession(hashed);
		if (session === null) return null;
		if (Date.parse(session.expiresAt) <= this.now()) {
			this.store.deleteSession(hashed);
			return null;
		}
		const user = this.store.getUser(session.userId);
		if (user === null || user.disabled) {
			this.store.deleteSession(hashed);
			return null;
		}
		return toAuthUser(user);
	}

	expiry(token: string | undefined): string | null {
		if (token === undefined || token.length === 0) return null;
		const session = this.store.getSession(hashToken(token));
		if (session === null) return null;
		if (Date.parse(session.expiresAt) <= this.now()) return null;
		return session.expiresAt;
	}

	logout(token: string): void {
		this.store.deleteSession(hashToken(token));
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
