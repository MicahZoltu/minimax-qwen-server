import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface TlsPaths {
	cert: string;
	key: string;
}

function isIp(host: string): boolean {
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
	return host.includes(":");
}

function subjectAltName(host: string): string {
	const entries = ["DNS:localhost", "IP:127.0.0.1"];
	if (host.length > 0 && host !== "localhost" && host !== "127.0.0.1") {
		entries.push(isIp(host) ? `IP:${host}` : `DNS:${host}`);
	}
	return entries.join(",");
}

export async function ensureTls(secretsDir: string, host: string): Promise<TlsPaths> {
	const cert = join(secretsDir, "tls.crt");
	const key = join(secretsDir, "tls.key");
	if (existsSync(cert) && existsSync(key)) return { cert, key };
	mkdirSync(secretsDir, { recursive: true });
	const args = [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		key,
		"-out",
		cert,
		"-days",
		"825",
		"-subj",
		`/CN=${host}`,
		"-addext",
		`subjectAltName=${subjectAltName(host)}`,
	];
	const proc = Bun.spawn(["openssl", ...args], { stdout: "ignore", stderr: "pipe" });
	const stderrPromise = new Response(proc.stderr).text();
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		const stderr = await stderrPromise;
		throw new Error(`openssl failed (exit ${exitCode}): ${stderr.trim()}`);
	}
	chmodSync(key, 0o600);
	return { cert, key };
}
