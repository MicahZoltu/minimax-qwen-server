import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ConfigFileAccess } from "./config-files.ts";

export const SECRET_NAMES = ["massedToken", "sshPrivateKey", "hfToken"] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

const SECRET_FILES: Record<SecretName, string> = {
	massedToken: "massed.token",
	sshPrivateKey: "ssh_key",
	hfToken: "hf_token",
};

const PRIVATE_KEY_HEADER = /^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----$/;

export function isSecretName(value: string): value is SecretName {
	return SECRET_NAMES.some((name) => name === value);
}

export function secretPath(dir: string, name: SecretName): string {
	return join(dir, SECRET_FILES[name]);
}

// A private key's header and matching footer are what the PEM key flavours share, so a value without them is refused when it is saved rather than failing every SSH probe later.
export function secretValueProblem(name: SecretName, value: string): string | null {
	if (name !== "sshPrivateKey") return null;
	const lines = value.trim().split(/\r?\n/);
	const label = PRIVATE_KEY_HEADER.exec(lines[0] ?? "")?.[1] ?? null;
	if (label === null) {
		return "SSH private key must be a PEM key whose first line is a -----BEGIN ... PRIVATE KEY----- header";
	}
	const footer = `-----END ${label}PRIVATE KEY-----`;
	if (lines[lines.length - 1] !== footer) {
		return `SSH private key must end with its matching ${footer} footer line`;
	}
	if (lines.length < 3) {
		return "SSH private key has no key material between its header and footer";
	}
	return null;
}

// OpenSSH answers a private key file without its final newline with "error in libcrypto", and a value posted to the settings secrets route loses that newline easily, so a stored key always ends with exactly one newline.
function storedSecretValue(name: SecretName, value: string): string {
	if (name !== "sshPrivateKey") return value;
	const problem = secretValueProblem(name, value);
	if (problem !== null) throw new Error(problem);
	return `${value.trim()}\n`;
}

export interface SecretsStore {
	has(name: SecretName): boolean;
	read(name: SecretName): string | null;
	write(name: SecretName, value: string): void;
	remove(name: SecretName): void;
	list(): SecretName[];
}

export class FileSecretsStore implements SecretsStore {
	constructor(
		private readonly dir: string,
		private readonly files: ConfigFileAccess,
	) {}

	has(name: SecretName): boolean {
		return existsSync(secretPath(this.dir, name));
	}

	read(name: SecretName): string | null {
		const path = secretPath(this.dir, name);
		if (!existsSync(path)) return null;
		const value = readFileSync(path, "utf8").trim();
		return value.length > 0 ? value : null;
	}

	// A crash mid-write must leave the previous credential or the new one rather than a truncated file every engine and vendor call would present, so the value lands through the atomic writer the configuration files use.
	write(name: SecretName, value: string): void {
		this.files.writeTextAtomic(secretPath(this.dir, name), storedSecretValue(name, value));
	}

	remove(name: SecretName): void {
		rmSync(secretPath(this.dir, name), { force: true });
	}

	list(): SecretName[] {
		return SECRET_NAMES.filter((name) => this.has(name));
	}
}

export class MemorySecretsStore implements SecretsStore {
	private readonly values = new Map<SecretName, string>();

	has(name: SecretName): boolean {
		return this.values.has(name);
	}

	read(name: SecretName): string | null {
		return this.values.get(name) ?? null;
	}

	write(name: SecretName, value: string): void {
		this.values.set(name, storedSecretValue(name, value));
	}

	remove(name: SecretName): void {
		this.values.delete(name);
	}

	list(): SecretName[] {
		return SECRET_NAMES.filter((name) => this.values.has(name));
	}
}
