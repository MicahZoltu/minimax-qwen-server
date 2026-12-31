import { describe, expect, test } from "bun:test";
import type { ExecResult, SshTarget } from "../src/types.ts";
import {
	MAX_STDERR_EXCERPT_CHARS,
	SshCliTransport,
	SshError,
	appendRetainedStderr,
	hostScriptCommand,
	resolveSshUser,
	type CommandRunner,
	type CommandSpec,
	type SshTransportOptions,
} from "../src/remote/ssh.ts";

const TARGET: SshTarget = {
	host: "127.0.0.1",
	user: "root",
	port: 2222,
	privateKeyPath: "/keys/id_ed25519",
	hostKeyAlias: "instance-uuid-1",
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

	spec(index: number): CommandSpec {
		const found = this.specs[index];
		if (found === undefined) throw new Error(`no command recorded at index ${index}`);
		return found;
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
		const argv = runner.spec(0).argv;
		expect(argv[0]).toBe("ssh");
		expect(argv).toContain("-T");
		expect(argv).toContain("BatchMode=yes");
		expect(argv).toContain("PasswordAuthentication=no");
		expect(argv).toContain("KbdInteractiveAuthentication=no");
		expect(argv).toContain("PreferredAuthentications=publickey");
		expect(argv).toContain("IdentitiesOnly=yes");
		expect(argv).toContain("StrictHostKeyChecking=yes");
		expect(argv).toContain("UserKnownHostsFile=/etc/control/known_hosts");
		// The pin is keyed on the instance uuid, so the key Massed's next instance presents at the same address is never compared against this one's.
		expect(argv).toContain("HostKeyAlias=instance-uuid-1");
		expect(argv).toContain("ConnectTimeout=20");
		expect(argv).toContain("ServerAliveInterval=15");
		expect(argv).toContain("-i");
		expect(argv).toContain("/keys/id_ed25519");
		expect(argv).toContain("-p");
		expect(argv).toContain("2222");
		expect(argv).toContain("root@127.0.0.1");
		expect(argv.at(-1)).toBe("hostname");
	});

	test("connects as the login user the instance reports", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect({ ...TARGET, user: "Ubuntu" });
		await ssh.exec("hostname");
		const argv = runner.spec(0).argv;
		expect(argv).toContain("Ubuntu@127.0.0.1");
		expect(argv.some((arg) => arg.startsWith("root@"))).toBe(false);
	});

	test("records a new host key only when the caller allows it, and otherwise verifies the pin", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("true", { acceptNewHostKey: true });
		await ssh.exec("true");
		expect(runner.spec(0).argv).toContain("StrictHostKeyChecking=accept-new");
		expect(runner.spec(1).argv).toContain("StrictHostKeyChecking=yes");
	});

	// A connection carrying standard input carries a credential, so the transport never lets it record a host key even when its caller asked for that: the pin has to have been recorded by a secret-free connection first.
	test("verifies the pin on a connection that carries standard input", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		const bytes = new TextEncoder().encode("TELA_API_KEY='secret'\n");
		await ssh.exec("tee /tmp/delivered-file", { stdin: bytes, acceptNewHostKey: true });
		const spec = runner.spec(0);
		expect(spec.argv).toContain("StrictHostKeyChecking=yes");
		expect(spec.argv).not.toContain("StrictHostKeyChecking=accept-new");
		expect(spec.stdin).toEqual(bytes);
		expect(spec.argv.join(" ")).not.toContain("secret");
	});

	test("prefixes the remote command with cd when cwd is given", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("pwd", { cwd: "/opt/tela-control/host" });
		expect(runner.spec(0).argv.at(-1)).toBe("cd -- '/opt/tela-control/host' && pwd");
	});

	test("quotes single quotes in the remote cwd", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("pwd", { cwd: "/opt/it's here" });
		expect(runner.spec(0).argv.at(-1)).toBe("cd -- '/opt/it'\\''s here' && pwd");
	});

	test("forwards the exec timeout to the runner", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));
		await ssh.connect(TARGET);
		await ssh.exec("sleep 1", { timeoutMs: 500 });
		expect(runner.spec(0).timeoutMs).toBe(500);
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

describe("resolveSshUser", () => {
	test("prefers the user Massed reports for the instance", () => {
		expect(resolveSshUser("Ubuntu", "root")).toBe("Ubuntu");
	});

	test("falls back to the configured user when the record carries none", () => {
		expect(resolveSshUser(null, "root")).toBe("root");
		expect(resolveSshUser("   ", "root")).toBe("root");
	});
});

describe("hostScriptCommand", () => {
	test("runs a host script through an explicit shell with its arguments", () => {
		expect(hostScriptCommand("/opt/tela-control/host/status.sh", ["--json"])).toBe(
			"bash '/opt/tela-control/host/status.sh' '--json'",
		);
	});

	test("quotes a script path and an argument that carry shell characters", () => {
		expect(hostScriptCommand("/opt/it's here/up.sh", ["model;rm -rf /"])).toBe(
			"bash '/opt/it'\\''s here/up.sh' 'model;rm -rf /'",
		);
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
		const argv = runner.spec(0).argv;
		expect(argv).toContain("/keys/id_ed25519");
		expect(argv.some((arg) => arg.includes("PRIVATE KEY"))).toBe(false);
	});
});

describe("appendRetainedStderr", () => {
	test("bounds the retained stderr while keeping a login user straddling the excerpt cap whole", () => {
		const loginUser = "tela-operator-nine-01";
		const beforeCap = MAX_STDERR_EXCERPT_CHARS - 10;
		const written = beforeCap + loginUser.length + 200_000;
		const chunks = [" ".repeat(beforeCap), loginUser, "y".repeat(200_000)];
		let retained = "";
		for (const chunk of chunks) retained = appendRetainedStderr(retained, chunk);

		expect(retained).toContain(loginUser);
		expect(retained.length).toBeLessThan(written / 10);
		expect(appendRetainedStderr(retained, "z".repeat(1_000))).toBe(retained);
	});
});
