import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureTls, publicOriginHost } from "../src/tls.ts";

const hasOpenssl = Bun.which("openssl") !== null;

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-tls-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("ensureTls", () => {
	test.skipIf(!hasOpenssl)("generates a cert and key and locks down the key", async () => {
		const paths = await ensureTls(
			join(dir, "tls.crt"),
			join(dir, "tls.key"),
			"control.example.test",
		);
		expect(paths.cert).toBe(join(dir, "tls.crt"));
		expect(paths.key).toBe(join(dir, "tls.key"));
		expect(statSync(paths.cert).size).toBeGreaterThan(0);
		expect(statSync(paths.key).size).toBeGreaterThan(0);
		const mode = statSync(paths.key).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	test.skipIf(!hasOpenssl)("reuses an existing cert and key", async () => {
		const cert = join(dir, "tls.crt");
		const key = join(dir, "tls.key");
		const first = await ensureTls(cert, key, "control.example.test");
		const before = statSync(first.cert).mtimeMs;
		const second = await ensureTls(cert, key, "control.example.test");
		expect(second).toEqual(first);
		expect(statSync(second.cert).mtimeMs).toBe(before);
	});

	test("derives the SAN host from the public origin", () => {
		expect(publicOriginHost("https://control.example.test:8443")).toBe("control.example.test");
		expect(publicOriginHost("https://203.0.113.5")).toBe("203.0.113.5");
		expect(publicOriginHost("not a url")).toBeNull();
	});

	test.skipIf(!hasOpenssl)("accepts an IP host in the subject alt names", async () => {
		const paths = await ensureTls(
			join(dir, "tls.crt"),
			join(dir, "tls.key"),
			"203.0.113.5",
		);
		const proc = Bun.spawnSync(["openssl", "x509", "-in", paths.cert, "-noout", "-text"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const text = proc.stdout.toString();
		expect(text).toContain("IP Address:203.0.113.5");
	});
});
