import { describe, expect, test } from "bun:test";
import type { ExecResult, SshTarget } from "../src/types.ts";
import {
	BunCommandRunner,
	SshCliTransport,
	SshError,
	type CommandRunner,
	type CommandSpec,
	type SshTransportOptions,
} from "../src/remote/ssh.ts";

const TARGET: SshTarget = {
	host: "127.0.0.1",
	user: "root",
	port: 2222,
	privateKeyPath: "/keys/id_ed25519",
};

const SECURITY = {
	knownHostsPath: "/etc/control/known_hosts",
	connectTimeoutSec: 20,
	keepaliveSec: 15,
} as const;

class ScriptedRunner implements CommandRunner {
	readonly specs: CommandSpec[] = [];
	private readonly results: ExecResult[];

	constructor(results: ExecResult[] = []) {
		this.results = [...results];
	}

	async run(spec: CommandSpec): Promise<ExecResult> {
		this.specs.push(spec);
		return this.results.shift() ?? { code: 0, stdout: "", stderr: "" };
	}
}

class StreamingRunner implements CommandRunner {
	async run(spec: CommandSpec): Promise<ExecResult> {
		spec.onStdout?.("out-1");
		spec.onStderr?.("err-1");
		return { code: 0, stdout: "out-1", stderr: "err-1" };
	}
}

function options(
	overrides: Partial<SshTransportOptions> & { runner: CommandRunner },
): SshTransportOptions {
	return { ...SECURITY, sleep: async () => {}, ...overrides };
}

describe("SshCliTransport.exec", () => {
	test("builds ssh argv with pinned host key and public-key-only auth", async () => {
		const runner = new ScriptedRunner([{ code: 0, stdout: "ok\n", stderr: "" }]);
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		const result = await ssh.exec("hostname");
		expect(result).toEqual({ code: 0, stdout: "ok\n", stderr: "" });
		const argv = runner.specs[0]!.argv;
		expect(argv[0]).toBe("ssh");
		expect(argv).toContain("-T");
		expect(argv).toContain("BatchMode=yes");
		expect(argv).toContain("PasswordAuthentication=no");
		expect(argv).toContain("KbdInteractiveAuthentication=no");
		expect(argv).toContain("PreferredAuthentications=publickey");
		expect(argv).toContain("IdentitiesOnly=yes");
		expect(argv).toContain("StrictHostKeyChecking=yes");
		expect(argv).toContain("UserKnownHostsFile=/etc/control/known_hosts");
		expect(argv).toContain("ConnectTimeout=20");
		expect(argv).toContain("ServerAliveInterval=15");
		expect(argv).toContain("-i");
		expect(argv).toContain("/keys/id_ed25519");
		expect(argv).toContain("-p");
		expect(argv).toContain("2222");
		expect(argv).toContain("root@127.0.0.1");
		expect(argv.at(-1)).toBe("hostname");
	});

	test("falls back to accept-new when no known-hosts file is configured", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(
			options({ runner, knownHostsPath: null }),
		);
		await ssh.connect(TARGET);
		await ssh.exec("true");
		const argv = runner.specs[0]!.argv;
		expect(argv).toContain("StrictHostKeyChecking=accept-new");
		expect(argv.some((arg) => arg.startsWith("UserKnownHostsFile="))).toBe(false);
	});

	test("prefixes the remote command with cd when cwd is given", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("pwd", { cwd: "/opt/massed/host" });
		expect(runner.specs[0]!.argv.at(-1)).toBe("cd -- '/opt/massed/host' && pwd");
	});

	test("quotes single quotes in the remote cwd", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("pwd", { cwd: "/opt/it's here" });
		expect(runner.specs[0]!.argv.at(-1)).toBe("cd -- '/opt/it'\\''s here' && pwd");
	});

	test("forwards the exec timeout to the runner", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("sleep 1", { timeoutMs: 500 });
		expect(runner.specs[0]!.timeoutMs).toBe(500);
	});

	test("streams stdout and stderr through onOutput", async () => {
		const chunks: Array<[string, string]> = [];
		const ssh = new SshCliTransport(options({ runner: new StreamingRunner() }));
		await ssh.connect(TARGET);
		const result = await ssh.exec("run", {
			onOutput: (stream, chunk) => {
				chunks.push([stream, chunk]);
			},
		});
		expect(result.stdout).toBe("out-1");
		expect(result.stderr).toBe("err-1");
		expect(chunks).toEqual([
			["stdout", "out-1"],
			["stderr", "err-1"],
		]);
	});

	test("rejects before connect", async () => {
		const ssh = new SshCliTransport(options({ runner: new ScriptedRunner() }));
		await expect(ssh.exec("true")).rejects.toThrow(/not connected/);
	});

	test("rejects a connect target without a private key", async () => {
		const ssh = new SshCliTransport(options({ runner: new ScriptedRunner() }));
		await expect(ssh.connect({ ...TARGET, privateKeyPath: "" })).rejects.toThrow(
			/private key/,
		);
	});
});

describe("SshCliTransport.push", () => {
	test("creates the remote directory then scp -r the contents", async () => {
		const runner = new ScriptedRunner([
			{ code: 0, stdout: "", stderr: "" },
			{ code: 0, stdout: "", stderr: "" },
		]);
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.push("/workspace/host", "/opt/massed/host");
		expect(runner.specs).toHaveLength(2);
		const mkdir = runner.specs[0]!;
		expect(mkdir.argv[0]).toBe("ssh");
		expect(mkdir.argv.at(-1)).toBe("mkdir -p -- '/opt/massed/host'");
		const scp = runner.specs[1]!;
		expect(scp.argv[0]).toBe("scp");
		expect(scp.argv).toContain("-r");
		expect(scp.argv).toContain("-p");
		expect(scp.argv).toContain("StrictHostKeyChecking=yes");
		expect(scp.argv).toContain("-P");
		expect(scp.argv).toContain("2222");
		expect(scp.argv).toContain("/workspace/host/.");
		expect(scp.argv.at(-1)).toBe("root@127.0.0.1:/opt/massed/host/");
	});

	test("throws when scp exits non-zero", async () => {
		const runner = new ScriptedRunner([
			{ code: 0, stdout: "", stderr: "" },
			{ code: 1, stdout: "", stderr: "permission denied\n" },
		]);
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await expect(ssh.push("/workspace/host", "/opt/massed/host")).rejects.toThrow(
			/scp push.*permission denied/s,
		);
	});
});

describe("SshCliTransport.copyFrom", () => {
	test("scp the remote path to a local path", async () => {
		const runner = new ScriptedRunner([{ code: 0, stdout: "", stderr: "" }]);
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.copyFrom("/scratch/out.mp4", "/workspace/outputs/out.mp4");
		const argv = runner.specs[0]!.argv;
		expect(argv[0]).toBe("scp");
		expect(argv).toContain("-P");
		expect(argv).toContain("2222");
		expect(argv).toContain("root@127.0.0.1:/scratch/out.mp4");
		expect(argv.at(-1)).toBe("/workspace/outputs/out.mp4");
	});

	test("throws when scp exits non-zero", async () => {
		const runner = new ScriptedRunner([
			{ code: 255, stdout: "", stderr: "no such file\n" },
		]);
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await expect(ssh.copyFrom("/nope", "/tmp/nope")).rejects.toThrow(/scp copy from/);
	});
});

describe("SshCliTransport.waitForSsh", () => {
	test("returns true once the probe exits zero", async () => {
		let calls = 0;
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				calls += 1;
				return calls < 3
					? { code: 255, stdout: "", stderr: "refused" }
					: { code: 0, stdout: "", stderr: "" };
			},
		};
		const ssh = new SshCliTransport(
			options({ runner, sleep: async () => {}, probeIntervalMs: 1 }),
		);
		await ssh.connect(TARGET);
		expect(await ssh.waitForSsh(1000)).toBe(true);
		expect(calls).toBe(3);
	});

	test("returns false after the timeout elapses", async () => {
		let calls = 0;
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				calls += 1;
				return { code: 255, stdout: "", stderr: "refused" };
			},
		};
		const ssh = new SshCliTransport(
			options({ runner, sleep: async () => {}, probeIntervalMs: 1 }),
		);
		await ssh.connect(TARGET);
		expect(await ssh.waitForSsh(20)).toBe(false);
		expect(calls).toBeGreaterThan(0);
	});

	test("treats a classified runner failure as not-yet-reachable", async () => {
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				throw new SshError("ssh binary missing");
			},
		};
		const ssh = new SshCliTransport(
			options({ runner, sleep: async () => {}, probeIntervalMs: 1 }),
		);
		await ssh.connect(TARGET);
		expect(await ssh.waitForSsh(20)).toBe(false);
	});

	test("propagates a programming error from the runner", async () => {
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				throw new TypeError("runner bug");
			},
		};
		const ssh = new SshCliTransport(
			options({ runner, sleep: async () => {}, probeIntervalMs: 1 }),
		);
		await ssh.connect(TARGET);
		await expect(ssh.waitForSsh(20)).rejects.toThrow("runner bug");
	});
});

describe("SshCliTransport lifecycle", () => {
	test("emits close and reports disconnected after close", async () => {
		const ssh = new SshCliTransport(options({ runner: new ScriptedRunner() }));
		await ssh.connect(TARGET);
		expect(ssh.isConnected()).toBe(true);
		let closed = 0;
		ssh.on("close", () => {
			closed += 1;
		});
		await ssh.close();
		expect(closed).toBe(1);
		expect(ssh.isConnected()).toBe(false);
		await ssh.close();
		expect(closed).toBe(1);
	});

	test("fires close after repeated connection failures", async () => {
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				return { code: 255, stdout: "", stderr: "connection refused" };
			},
		};
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		let closed = 0;
		ssh.on("close", () => {
			closed += 1;
		});
		for (let i = 0; i < 3; i += 1) {
			await ssh.exec("true");
		}
		expect(closed).toBe(1);
		expect(ssh.isConnected()).toBe(false);
		await expect(ssh.exec("true")).rejects.toThrow(/not connected/);
	});

	test("resets the failure count after a successful command", async () => {
		let calls = 0;
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				calls += 1;
				return calls === 2
					? { code: 0, stdout: "", stderr: "" }
					: { code: 255, stdout: "", stderr: "refused" };
			},
		};
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		let closed = 0;
		ssh.on("close", () => {
			closed += 1;
		});
		await ssh.exec("a");
		await ssh.exec("b");
		await ssh.exec("c");
		expect(closed).toBe(0);
		expect(ssh.isConnected()).toBe(true);
	});

	test("does not treat boot-time probe failures as loss", async () => {
		const runner: CommandRunner = {
			async run(): Promise<ExecResult> {
				return { code: 255, stdout: "", stderr: "refused" };
			},
		};
		const ssh = new SshCliTransport(
			options({ runner, sleep: async () => {}, probeIntervalMs: 1 }),
		);
		await ssh.connect(TARGET);
		let closed = 0;
		ssh.on("close", () => {
			closed += 1;
		});
		expect(await ssh.waitForSsh(20)).toBe(false);
		expect(closed).toBe(0);
		expect(ssh.isConnected()).toBe(true);
	});

	test("never exposes the private key contents", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("true");
		const argv = runner.specs[0]!.argv;
		expect(argv).toContain("/keys/id_ed25519");
		expect(argv.some((arg) => arg.includes("PRIVATE KEY"))).toBe(false);
	});
});

const hasSh = Bun.which("sh") !== null;

describe("BunCommandRunner", () => {
	test.skipIf(!hasSh)("captures stdout, stderr, and the exit code", async () => {
		const runner = new BunCommandRunner();
		const result = await runner.run({
			argv: ["sh", "-c", "printf out; printf err >&2; exit 3"],
		});
		expect(result.stdout).toBe("out");
		expect(result.stderr).toBe("err");
		expect(result.code).toBe(3);
	});

	test.skipIf(!hasSh)("streams chunks to the callbacks", async () => {
		const runner = new BunCommandRunner();
		const out: string[] = [];
		const err: string[] = [];
		await runner.run({
			argv: ["sh", "-c", "printf a; printf b >&2"],
			onStdout: (chunk) => out.push(chunk),
			onStderr: (chunk) => err.push(chunk),
		});
		expect(out.join("")).toBe("a");
		expect(err.join("")).toBe("b");
	});

	test.skipIf(!hasSh)("kills the command and returns 124 on timeout", async () => {
		const runner = new BunCommandRunner();
		const result = await runner.run({ argv: ["sh", "-c", "sleep 5"], timeoutMs: 50 });
		expect(result.code).toBe(124);
	});
});
