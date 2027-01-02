import { ConfigurationError, createConfigDocument, type ConfigFileAccess } from "./config-files.ts";
import type { User } from "./types.ts";

export interface NewUser {
	username: string;
	passwordHash: string;
	isAdmin?: boolean;
	mustChangePassword?: boolean;
}

export interface UserPatch {
	passwordHash?: string;
	isAdmin?: boolean;
	disabled?: boolean;
	mustChangePassword?: boolean;
}

// The accounts document the users file holds: the accounts themselves and the next id to hand out, so an account removed from the document by hand cannot hand its id to a later account.
export interface AccountsDocument {
	nextId: number;
	users: User[];
}

export interface AccountsStoreOptions {
	path: string;
	files: ConfigFileAccess;
	now: () => number;
}

export interface AccountsStore {
	createUser(input: NewUser): User;
	getUser(id: number): User | null;
	getUserByUsername(username: string): User | null;
	listUsers(): User[];
	updateUser(id: number, patch: UserPatch): User | null;
	// Disables the account and drops its Tela secret; an account is never removed from the document, so its id keeps naming it and nothing keyed to that id passes to another account.
	disableUser(id: number): boolean;
	setTelaSecret(userId: number, secretHash: string): User | null;
	clearTelaSecret(userId: number): boolean;
	findUserByTelaSecretHash(secretHash: string): User | null;
	username(id: number): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
	if (!isRecord(value)) throw new ConfigurationError(`${where} must be an object`);
	return value;
}

function requireString(record: Record<string, unknown>, field: string, where: string): string {
	const value = record[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new ConfigurationError(`${where}.${field} must be a non-empty string`);
	}
	return value;
}

function requireNullableString(record: Record<string, unknown>, field: string, where: string): string | null {
	const value = record[field];
	if (value === null) return null;
	if (typeof value !== "string") throw new ConfigurationError(`${where}.${field} must be a string or null`);
	return value;
}

function requireBoolean(record: Record<string, unknown>, field: string, where: string): boolean {
	const value = record[field];
	if (typeof value !== "boolean") throw new ConfigurationError(`${where}.${field} must be a boolean`);
	return value;
}

function requirePositiveInteger(record: Record<string, unknown>, field: string, where: string): number {
	const value = record[field];
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new ConfigurationError(`${where}.${field} must be a positive whole number`);
	}
	return value;
}

function decodeUser(value: unknown, index: number): User {
	const where = `users[${index}]`;
	const record = requireRecord(value, where);
	return {
		id: requirePositiveInteger(record, "id", where),
		username: requireString(record, "username", where),
		passwordHash: requireString(record, "passwordHash", where),
		telaSecretHash: requireNullableString(record, "telaSecretHash", where),
		telaSecretCreatedAt: requireNullableString(record, "telaSecretCreatedAt", where),
		isAdmin: requireBoolean(record, "isAdmin", where),
		disabled: requireBoolean(record, "disabled", where),
		mustChangePassword: requireBoolean(record, "mustChangePassword", where),
		createdAt: requireString(record, "createdAt", where),
		updatedAt: requireString(record, "updatedAt", where),
	};
}

// The file is configuration an operator may edit, so a duplicate id or username, or a next id that would hand an id out twice, stops the boot instead of being repaired silently.
export function validateAccountsDocument(input: unknown): AccountsDocument {
	const record = requireRecord(input, "accounts");
	const nextId = requirePositiveInteger(record, "nextId", "accounts");
	const rawUsers = record.users;
	if (!Array.isArray(rawUsers)) throw new ConfigurationError("accounts.users must be an array");
	const users = rawUsers.map((entry, index) => decodeUser(entry, index));
	const seenIds = new Set<number>();
	const seenUsernames = new Set<string>();
	let highestId = 0;
	for (const [index, user] of users.entries()) {
		if (seenIds.has(user.id)) throw new ConfigurationError(`users[${index}].id repeats an earlier account's id`);
		if (seenUsernames.has(user.username)) throw new ConfigurationError(`users[${index}].username repeats an earlier account's username`);
		seenIds.add(user.id);
		seenUsernames.add(user.username);
		highestId = Math.max(highestId, user.id);
	}
	if (nextId <= highestId) {
		throw new ConfigurationError(`accounts.nextId must be greater than every account id, which reaches ${highestId}`);
	}
	return { nextId, users };
}

export function accountsDocumentText(document: AccountsDocument): string {
	return `${JSON.stringify(document, null, "\t")}\n`;
}

function byUsername(left: User, right: User): number {
	if (left.username < right.username) return -1;
	if (left.username > right.username) return 1;
	return 0;
}

export function createAccountsStore(options: AccountsStoreOptions): AccountsStore {
	const document = createConfigDocument<AccountsDocument>(
		{
			path: options.path,
			label: "accounts",
			seed: () => ({ nextId: 1, users: [] }),
			validate: validateAccountsDocument,
			serialize: accountsDocumentText,
		},
		options.files,
	);
	let accounts = document.load();
	const write = (next: AccountsDocument): void => {
		document.save(next);
		accounts = next;
	};
	const timestamp = (): string => new Date(options.now()).toISOString();
	const findUser = (id: number): User | null => accounts.users.find((user) => user.id === id) ?? null;
	const replaceUser = (next: User): void => {
		write({
			nextId: accounts.nextId,
			users: accounts.users.map((user) => (user.id === next.id ? next : user)),
		});
	};
	return {
		createUser(input) {
			if (accounts.users.some((user) => user.username === input.username)) {
				throw new Error(`username "${input.username}" already exists`);
			}
			const now = timestamp();
			const user: User = {
				id: accounts.nextId,
				username: input.username,
				passwordHash: input.passwordHash,
				telaSecretHash: null,
				telaSecretCreatedAt: null,
				isAdmin: input.isAdmin === true,
				disabled: false,
				mustChangePassword: input.mustChangePassword === true,
				createdAt: now,
				updatedAt: now,
			};
			write({ nextId: accounts.nextId + 1, users: [...accounts.users, user] });
			return { ...user };
		},
		getUser(id) {
			const user = findUser(id);
			return user === null ? null : { ...user };
		},
		getUserByUsername(username) {
			const user = accounts.users.find((entry) => entry.username === username) ?? null;
			return user === null ? null : { ...user };
		},
		listUsers() {
			return accounts.users.map((user) => ({ ...user })).sort(byUsername);
		},
		updateUser(id, patch) {
			const current = findUser(id);
			if (current === null) return null;
			const changed =
				patch.passwordHash !== undefined ||
				patch.isAdmin !== undefined ||
				patch.disabled !== undefined ||
				patch.mustChangePassword !== undefined;
			if (!changed) return { ...current };
			// A disabled account keeps no Tela secret, so a later re-enable cannot restore a link the disable revoked.
			const revokeTelaSecret = patch.disabled === true;
			const next: User = {
				...current,
				passwordHash: patch.passwordHash ?? current.passwordHash,
				isAdmin: patch.isAdmin ?? current.isAdmin,
				disabled: patch.disabled ?? current.disabled,
				mustChangePassword: patch.mustChangePassword ?? current.mustChangePassword,
				telaSecretHash: revokeTelaSecret ? null : current.telaSecretHash,
				telaSecretCreatedAt: revokeTelaSecret ? null : current.telaSecretCreatedAt,
				updatedAt: timestamp(),
			};
			replaceUser(next);
			return { ...next };
		},
		disableUser(id) {
			const current = findUser(id);
			if (current === null) return false;
			replaceUser({
				...current,
				disabled: true,
				telaSecretHash: null,
				telaSecretCreatedAt: null,
				updatedAt: timestamp(),
			});
			return true;
		},
		setTelaSecret(userId, secretHash) {
			const current = findUser(userId);
			if (current === null || current.disabled) return null;
			const now = timestamp();
			const next: User = {
				...current,
				telaSecretHash: secretHash,
				telaSecretCreatedAt: now,
				updatedAt: now,
			};
			replaceUser(next);
			return { ...next };
		},
		clearTelaSecret(userId) {
			const current = findUser(userId);
			if (current === null) return false;
			replaceUser({
				...current,
				telaSecretHash: null,
				telaSecretCreatedAt: null,
				updatedAt: timestamp(),
			});
			return true;
		},
		findUserByTelaSecretHash(secretHash) {
			if (secretHash.length === 0) return null;
			const found = accounts.users.find((user) => !user.disabled && user.telaSecretHash === secretHash);
			return found === undefined ? null : { ...found };
		},
		// A record whose owner id the accounts document does not hold still names that id, so a job or an output is never left without an owner.
		username(id) {
			return findUser(id)?.username ?? `user-${id}`;
		},
	};
}
