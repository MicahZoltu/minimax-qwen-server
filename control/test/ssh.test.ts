import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { ExecResult, SshTarget } from "../src/types.ts";
import {
	MAX_STDERR_EXCERPT_CHARS,
	SshCliTransport,
	SshDestinationError,
	SshError,
	appendRetainedStderr,
	hostScriptCommand,
	knownHostsHasPin,
	resolveSshUser,
	stderrExcerpt,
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
	return { ...SECURITY, ...overrides };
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
		// No ssh configuration file takes part, so nothing `/etc/ssh/ssh_config` or the per-user `~/.ssh/config` names — a known-hosts file, a proxy command, a login user, or host-key algorithms — can admit, refuse, or re-route an instance in the control plane's place.
		const configurationFileAt = argv.indexOf("-F");
		expect(configurationFileAt).toBeGreaterThan(-1);
		expect(argv[configurationFileAt + 1]).toBe("/dev/null");
		expect(argv).toContain("BatchMode=yes");
		expect(argv).toContain("PasswordAuthentication=no");
		expect(argv).toContain("KbdInteractiveAuthentication=no");
		expect(argv).toContain("PreferredAuthentications=publickey");
		expect(argv).toContain("IdentitiesOnly=yes");
		expect(argv).toContain("StrictHostKeyChecking=yes");
		expect(argv).toContain("UserKnownHostsFile=/etc/control/known_hosts");
		// An ambient global known-hosts file holds keys the operator never pinned for this instance, which would admit or refuse one in the control plane's place, so the connection reads none.
		expect(argv).toContain("GlobalKnownHostsFile=/dev/null");
		// The known-hosts file the check reads is written literal whatever the image's ssh configuration says about hashing, or every launch reports that no pin is recorded.
		expect(argv).toContain("HashKnownHosts=no");
		// A client that updates the known-hosts file from the keys a server offers would write keys the control plane never pinned beside the pin it recorded.
		expect(argv).toContain("UpdateHostKeys=no");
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

	// The alias keys the connection's host-key pin, so a target without one would verify another instance's entry instead of its own.
	test("rejects a connect target without a host key alias", async () => {
		const ssh = new SshCliTransport(options({ runner: new ScriptedRunner() }));
		await expect(ssh.connect({ ...TARGET, hostKeyAlias: "" })).rejects.toThrow(
			/host key alias/,
		);
	});

	// The destination is one argv token, so a login user beginning with `-` would be read by ssh as another option rather than as the host to reach: the target is refused when it is accepted, so a successful connect always means a usable destination, and no command runs.
	test("refuses a connect target ssh would read as an option", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));

		const failure = await ssh.connect({ ...TARGET, user: "-oProxyCommand=/bin/true" }).then(
			() => new Error("expected the connect to refuse the target"),
			(error: unknown) => error,
		);

		if (!(failure instanceof SshError)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(failure.message).toContain("read as an option");
		expect(runner.specs).toEqual([]);
	});

	// An empty host or login user names no destination any more than one carrying `@` does, and it is refused with the token's own typed error rather than a plain one, so the boot chain's probe fold settles the launch on the refusal instead of rethrowing an unclassified error out of the chain.
	test("refuses a connect target with an empty host or login user as a destination refusal", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));

		for (const target of [{ ...TARGET, host: "" }, { ...TARGET, user: "" }]) {
			const failure = await ssh.connect(target).then(
				() => new Error("expected the connect to refuse the target"),
				(error: unknown) => error,
			);

			if (!(failure instanceof SshDestinationError)) {
				throw new Error(`expected an SshDestinationError, got ${String(failure)}`);
			}
			expect(failure.message).toContain("must be a non-empty value");
		}
		expect(runner.specs).toEqual([]);
	});

	// ssh splits the destination at its last `@`, so an address carrying one would re-point the login user at a host the caller never named, and the probe the transport lets record a host key would pin that host under this instance's uuid.
	test("refuses a connect target whose address carries an at sign", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));

		const failure = await ssh.connect({ ...TARGET, host: "evil@203.0.113.10" }).then(
			() => new Error("expected the connect to refuse the target"),
			(error: unknown) => error,
		);

		if (!(failure instanceof SshError)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(failure.message).toContain("host");
		expect(failure.message).toContain("evil@203.0.113.10");
		expect(runner.specs).toEqual([]);
	});

	// A value carrying whitespace or a control character splits the argv token it lands in, so a login user carrying one is refused with the field and the value named.
	test("refuses a connect target whose login user carries a control character", async () => {
		const runner = new ScriptedRunner();
		const ssh = new SshCliTransport(options({ runner }));

		const failure = await ssh.connect({ ...TARGET, user: "root\n-oProxyCommand=/bin/true" }).then(
			() => new Error("expected the connect to refuse the target"),
			(error: unknown) => error,
		);

		if (!(failure instanceof SshError)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(failure.message).toContain("user");
		expect(failure.message).toContain("\\n");
		expect(runner.specs).toEqual([]);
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

// ssh hashes a known-hosts entry as the HMAC of the host name under a random salt, so the alias's own hashed pin is written here the way a client that hashed it would have written it.
function hashedHostEntry(host: string): string {
	const salt = new Uint8Array(20).fill(0x5a);
	const hash = createHmac("sha1", salt).update(host).digest();
	return `|1|${Buffer.from(salt).toString("base64")}|${hash.toString("base64")}`;
}

describe("knownHostsHasPin", () => {
	test("finds the entry keyed on the instance uuid and not another instance's", () => {
		const file = [
			"instance-uuid-1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIone",
			"instance-uuid-2 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItwo",
		].join("\n");

		expect(knownHostsHasPin(file, "instance-uuid-1")).toBe(true);
		expect(knownHostsHasPin(file, "instance-uuid-2")).toBe(true);
		expect(knownHostsHasPin(file, "instance-uuid-3")).toBe(false);
	});

	// The file holds an entry for every instance the deployment has launched, and an ssh client that hashed the entries it wrote writes the HMAC of the host name under a salt rather than the name itself: a hashed pin of the alias answers for nothing the check looks up, which is why the connection passes HashKnownHosts=no.
	test("does not take an address entry or a hashed entry for a uuid pin", () => {
		const hashedAlias = hashedHostEntry("instance-uuid-1");
		const file = [
			"203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIone",
			`${hashedAlias} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItwo`,
			"",
		].join("\n");

		// Each entry answers for the text its own host field holds, so the address answers for the address and the hashed line only for its own hash, never for the alias.
		expect(knownHostsHasPin(file, "203.0.113.10")).toBe(true);
		expect(knownHostsHasPin(file, hashedAlias)).toBe(true);
		expect(knownHostsHasPin(file, "instance-uuid-1")).toBe(false);
		expect(knownHostsHasPin(file, "")).toBe(false);
		expect(knownHostsHasPin("", "instance-uuid-1")).toBe(false);
	});
});

describe("stderrExcerpt", () => {
	const OPERATOR_VALUES = {
		privateKeyPath: "/keys/id_ed25519",
		controlPath: null,
		knownHostsPath: "/data/known_hosts",
		loginUser: "root",
	};

	// Every stderr excerpt that reaches lastError runs through here, so a host that wrote a credential and an operator path into its own stderr leaves neither standing.
	test("scrubs the operator-local values and secret-shaped text and collapses the lines", () => {
		const excerpt = stderrExcerpt(
			"Load key '/keys/id_ed25519': invalid format.\nroot@203.0.113.10: TELA_API_KEY='leaked-engine-key'\n",
			OPERATOR_VALUES,
		);

		expect(excerpt).toContain("Load key '<private key path>': invalid format.");
		expect(excerpt).toContain("<login user>@203.0.113.10");
		expect(excerpt).toContain("TELA_API_KEY=[redacted]");
		expect(excerpt).not.toContain("leaked-engine-key");
		expect(excerpt.includes("\n")).toBe(false);
	});

	test("caps the excerpt and marks the truncation", () => {
		const excerpt = stderrExcerpt("x".repeat(MAX_STDERR_EXCERPT_CHARS + 50), OPERATOR_VALUES);
		expect(excerpt).toBe(`${"x".repeat(MAX_STDERR_EXCERPT_CHARS)}...`);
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
