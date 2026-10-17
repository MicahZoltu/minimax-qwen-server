import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SECRET_NAMES = ["massedToken", "sshPrivateKey", "hfToken"] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

const SECRET_FILES: Record<SecretName, string> = {
	massedToken: "massed.token",
	sshPrivateKey: "ssh_key",
	hfToken: "hf_token",
};

export function isSecretName(value: string): value is SecretName {
	return SECRET_NAMES.some((name) => name === value);
}

export function secretPath(dir: string, name: SecretName): string {
	return join(dir, SECRET_FILES[name]);
}

export interface SecretsStore {
	has(name: SecretName): boolean;
	read(name: SecretName): string | null;
	write(name: SecretName, value: string): void;
	remove(name: SecretName): void;
	list(): SecretName[];
}

export class FileSecretsStore implements SecretsStore {
	constructor(private readonly dir: string) {}

	has(name: SecretName): boolean {
		return existsSync(secretPath(this.dir, name));
	}

	read(name: SecretName): string | null {
		const path = secretPath(this.dir, name);
		if (!existsSync(path)) return null;
		const value = readFileSync(path, "utf8").trim();
		return value.length > 0 ? value : null;
	}

	write(name: SecretName, value: string): void {
		mkdirSync(this.dir, { recursive: true });
		const path = secretPath(this.dir, name);
		writeFileSync(path, value, { mode: 0o600 });
		chmodSync(path, 0o600);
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
		this.values.set(name, value);
	}

	remove(name: SecretName): void {
		this.values.delete(name);
	}

	list(): SecretName[] {
		return SECRET_NAMES.filter((name) => this.values.has(name));
	}
}
