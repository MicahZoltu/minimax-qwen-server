import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { isIP } from "node:net";
import { dirname } from "node:path";

export interface TlsPaths {
	cert: string;
	key: string;
}

export function publicOriginHost(publicOrigin: string): string | null {
	try {
		return new URL(publicOrigin).hostname;
	} catch {
		return null;
	}
}

function subjectAltName(host: string): string {
	const entries = ["DNS:localhost", "IP:127.0.0.1"];
	if (host.length > 0 && host !== "localhost" && host !== "127.0.0.1") {
		entries.push(isIP(host) !== 0 ? `IP:${host}` : `DNS:${host}`);
	}
	return entries.join(",");
}

function spawnOpenssl(args: string[]): ReturnType<typeof Bun.spawn> {
	try {
		return Bun.spawn(["openssl", ...args], { stdout: "ignore", stderr: "pipe" });
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(`failed to run openssl (is it installed and on PATH?): ${detail}`);
	}
}

export async function ensureTls(cert: string, key: string, host: string): Promise<TlsPaths> {
	if (existsSync(cert) && existsSync(key)) return { cert, key };
	mkdirSync(dirname(cert), { recursive: true });
	mkdirSync(dirname(key), { recursive: true });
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
	const proc = spawnOpenssl(args);
	const stderrPromise = new Response(proc.stderr).text();
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		const stderr = await stderrPromise;
		throw new Error(`openssl failed (exit ${exitCode}): ${stderr.trim()}`);
	}
	chmodSync(key, 0o600);
	return { cert, key };
}
