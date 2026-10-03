import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "05-harden-ssh.sh");

const PASSWD = [
	"root:x:0:0:root:/root:/bin/bash",
	"daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
	"bin:x:2:2:bin:/bin:/usr/sbin/nologin",
	"ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash",
	"coder:x:1001:1001::/home/coder:/bin/bash",
	"nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
	"edge:x:60000:60000::/home/edge:/bin/bash",
].join("\n") + "\n";

let dir: string;
let passwdFile: string;

function runList(env: Record<string, string> = {}): {
	stdout: Promise<string>;
	stderr: Promise<string>;
	exitCode: Promise<number>;
} {
	const proc = Bun.spawn(["bash", SCRIPT, "--list"], {
		env: { ...process.env, H3BENCH_PASSWD_FILE: passwdFile, H3BENCH_SSH_USER: "ubuntu", ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		stdout: new Response(proc.stdout).text(),
		stderr: new Response(proc.stderr).text(),
		exitCode: proc.exited,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "h3bench-harden-"));
	passwdFile = join(dir, "passwd");
	writeFileSync(passwdFile, PASSWD, "utf8");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("05-harden-ssh.sh --list", () => {
	test("lists only human non-target accounts", async () => {
		const proc = runList();
		const [stdout, exitCode] = await Promise.all([proc.stdout, proc.exitCode]);
		expect(exitCode).toBe(0);
		expect(stdout).toBe("coder\n");
	});

	test("excludes a different target and its uid band edges", async () => {
		const proc = runList({ H3BENCH_SSH_USER: "coder" });
		const [stdout, exitCode] = await Promise.all([proc.stdout, proc.exitCode]);
		expect(exitCode).toBe(0);
		expect(stdout).toBe("ubuntu\n");
	});

	test("does not require root", async () => {
		const proc = runList();
		const [stderr, exitCode] = await Promise.all([proc.stderr, proc.exitCode]);
		expect(exitCode).toBe(0);
		expect(stderr).not.toContain("must run as root");
	});
});
