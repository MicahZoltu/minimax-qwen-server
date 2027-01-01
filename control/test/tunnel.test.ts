import { describe, expect, test } from "bun:test";
import { controlConstants } from "../src/constants.ts";
import type { SshSecurityOptions, Sleep } from "../src/remote/ssh.ts";
import type { SshTarget, SshTunnels } from "../src/types.ts";
import {
	MASTER_CHECK_ATTEMPTS,
	MASTER_CHECK_INTERVAL_MS,
	TunnelManager,
	tunnelManagerKey,
	type KillSignal,
	type ProcessSpawner,
	type SpawnedProcess,
} from "../src/remote/tunnel.ts";
import { immediateSleep } from "./fakes.ts";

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

const TUNNELS: SshTunnels = { tela: 8765 };

class FakeProcess implements SpawnedProcess {
	readonly pid: number | null = 4242;
	killed = false;
	stderrText = "";
	readonly killSignals: Array<KillSignal | undefined> = [];
	private resolveExit: (code: number) => void = () => {};

	readonly exited: Promise<number>;

	constructor() {
		this.exited = new Promise<number>((resolve) => {
			this.resolveExit = resolve;
		});
	}

	kill(signal?: KillSignal): void {
		this.killSignals.push(signal);
		this.killed = true;
		this.resolveExit(0);
	}

	exitWith(code: number): void {
		this.resolveExit(code);
	}

	async diagnostics(): Promise<string> {
		await this.exited;
		return this.stderrText;
	}
}

class FakeSpawner implements ProcessSpawner {
	readonly spawns: string[][] = [];
	readonly processes: FakeProcess[] = [];
	checkExitCodes: number[] = [];
	stderrTexts: string[] = [];

	spawn(argv: string[]): SpawnedProcess {
		this.spawns.push([...argv]);
		const proc = new FakeProcess();
		this.processes.push(proc);
		proc.stderrText = this.stderrTexts.shift() ?? "";
		if (argv.includes("-O")) proc.exitWith(this.checkExitCodes.shift() ?? 0);
		return proc;
	}

	argvFor(needle: string): string[] {
		const found = this.spawns.find((argv) => argv.includes(needle));
		if (found === undefined) throw new Error(`no spawn containing ${needle}`);
		return found;
	}

	processWithArgv(needle: string): FakeProcess {
		const index = this.spawns.findIndex((argv) => argv.includes(needle));
		const proc = this.processes[index];
		if (proc === undefined) throw new Error(`no spawn containing ${needle}`);
		return proc;
	}

	lastProcess(): FakeProcess {
		const proc = this.processes.at(-1);
		if (proc === undefined) throw new Error("no spawned process");
		return proc;
	}

	checkSpawns(): string[][] {
		return this.spawns.filter((argv) => argv.includes("-O"));
	}

	forwardTargets(): string[] {
		const targets: string[] = [];
		for (const argv of this.spawns) {
			const index = argv.indexOf("-L");
			if (index === -1) continue;
			const target = argv[index + 1];
			if (target === undefined) continue;
			targets.push(target);
		}
		return targets;
	}
}

// A master that ignores or defers SIGTERM leaves its exit unsettled, which is the case the bounded wait exists for.
class UnkillableProcess extends FakeProcess {
	override kill(signal?: KillSignal): void {
		this.killSignals.push(signal);
		this.killed = true;
	}
}

class StubbornMasterSpawner extends FakeSpawner {
	private stubborn: UnkillableProcess | null = null;

	override spawn(argv: string[]): SpawnedProcess {
		if (!argv.includes("-M")) return super.spawn(argv);
		this.spawns.push([...argv]);
		const proc = new UnkillableProcess();
		this.stubborn = proc;
		this.processes.push(proc);
		return proc;
	}

	stubbornMaster(): UnkillableProcess {
		if (this.stubborn === null) throw new Error("no master was spawned");
		return this.stubborn;
	}
}

function manager(
	spawner: FakeSpawner,
	target: SshTarget = TARGET,
	security: SshSecurityOptions = SECURITY,
	sleep: Sleep = async () => {},
): TunnelManager {
	return new TunnelManager({
		target,
		security,
		tunnels: TUNNELS,
		spawner,
		controlPath: "/tmp/control-ssh-test",
		sleep,
		masterCheckAttempts: 3,
		masterCheckIntervalMs: 1,
	});
}

describe("TunnelManager.start", () => {
	test("opens a single multiplexed master and a local forward", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("tela");
		const master = spawner.argvFor("-M");
		expect(master[0]).toBe("ssh");
		expect(master).toContain("-M");
		expect(master).toContain("-N");
		expect(master).toContain("-S");
		expect(master).toContain("/tmp/control-ssh-test");
		expect(master).toContain("StrictHostKeyChecking=yes");
		expect(master).toContain("/keys/id_ed25519");
		expect(master).toContain("-p");
		expect(master).toContain("2222");
		expect(master.at(-1)).toBe("root@127.0.0.1");

		const forward = spawner.argvFor("-L");
		expect(forward[0]).toBe("ssh");
		expect(forward).toContain("-N");
		expect(forward).toContain("ControlMaster=no");
		expect(forward).toContain("ExitOnForwardFailure=yes");
		expect(forward[forward.indexOf("-L") + 1]).toBe("127.0.0.1:8765:127.0.0.1:8765");
		expect(forward.at(-1)).toBe("root@127.0.0.1");
		expect(await tunnels.start("tela")).toMatchObject({ localPort: 8765 });
	});

	test("opens the master and the forward as the login user the instance reports", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner, { ...TARGET, user: "Ubuntu" });
		await tunnels.start("tela");
		expect(spawner.argvFor("-M").at(-1)).toBe("Ubuntu@127.0.0.1");
		expect(spawner.argvFor("-L").at(-1)).toBe("Ubuntu@127.0.0.1");
	});

	// The destination is one argv token on every ssh the manager spawns, so a login user beginning with `-` is refused before any of them runs and no master or forward is left behind.
	test("refuses a login user ssh would read as an option and spawns nothing", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner, { ...TARGET, user: "-oProxyCommand=/bin/true" });

		await expect(tunnels.start("tela")).rejects.toThrow(/read as an option/);
		expect(spawner.spawns).toEqual([]);
	});

	test("is idempotent for an already-open tunnel", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("tela");
		await tunnels.start("tela");
		const forwards = spawner.spawns.filter(
			(argv) => argv.includes("-L") && argv.includes("127.0.0.1:8765:127.0.0.1:8765"),
		);
		expect(forwards).toHaveLength(1);
	});
});

describe("TunnelManager.stop", () => {
	test("kills the forward and reopens it on the next start", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("tela");
		const forwardProcess = spawner.processWithArgv("-L");
		await tunnels.stop("tela");
		expect(forwardProcess.killed).toBe(true);
		await tunnels.start("tela");
		expect(spawner.forwardTargets()).toEqual([
			"127.0.0.1:8765:127.0.0.1:8765",
			"127.0.0.1:8765:127.0.0.1:8765",
		]);
	});

	test("stopping an unopened tunnel is a no-op", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.stop("tela");
		expect(spawner.spawns).toHaveLength(0);
	});
});

describe("TunnelManager.closeAll", () => {
	test("kills every forward and the master", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("tela");
		const master = spawner.processWithArgv("-M");
		const forward = spawner.processWithArgv("-L");
		await tunnels.closeAll();
		expect(master.killed).toBe(true);
		expect(forward.killed).toBe(true);
	});
});

describe("TunnelManager master liveness", () => {
	test("spawns a new master after the previous one exits", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("tela");
		spawner.processWithArgv("-M").exitWith(1);
		await immediateSleep(0);
		await tunnels.stop("tela");
		await tunnels.start("tela");
		expect(spawner.spawns.filter((argv) => argv.includes("-M"))).toHaveLength(2);
	});
});

describe("TunnelManager master readiness", () => {
	test("resolves once a check succeeds after two failures", async () => {
		const spawner = new FakeSpawner();
		spawner.checkExitCodes = [1, 1, 0];
		const tunnels = manager(spawner);

		const handle = await tunnels.start("tela");

		expect(handle.localPort).toBe(8765);
		expect(spawner.checkSpawns()).toHaveLength(3);
		expect(spawner.processWithArgv("-M").killed).toBe(false);
	});

	test("reports the stderr the master and the failing check wrote", async () => {
		const spawner = new FakeSpawner();
		spawner.stderrTexts = [
			"Warning: Permanently added '203.0.113.10' (ED25519) to the list of known hosts. root@203.0.113.10: Permission denied (publickey).",
			"",
			"",
			"control socket connect(/tmp/control-ssh-test): No such file or directory",
		];
		spawner.checkExitCodes = [255, 255, 255];
		const tunnels = manager(spawner);

		const started = tunnels.start("tela");

		await expect(started).rejects.toThrow("ssh control master did not become ready");
		await expect(started).rejects.toThrow("Permission denied (publickey).");
		await expect(started).rejects.toThrow("control socket connect(<control socket path>): No such file or directory");
		expect(spawner.processWithArgv("-M").killed).toBe(true);
	});

	test("keeps the operator's key path, control socket, known hosts file, and login user out of the failure message", async () => {
		const spawner = new FakeSpawner();
		spawner.stderrTexts = [
			"Load key \"/keys/id_ed25519\": invalid format.\r\nroot@203.0.113.10: Permission denied (publickey).\r\n",
			"",
			"",
			"Warning: Identity file /keys/id_ed25519 not accessible: No such file or directory.\r\nFailed to add the host to the list of known hosts (/etc/control/known_hosts).\r\ncontrol socket connect(/tmp/control-ssh-test): No such file or directory\r\n",
		];
		spawner.checkExitCodes = [255, 255, 255];
		const tunnels = manager(spawner);

		const message = await tunnels.start("tela").then(
			() => "the tunnel opened",
			(error: unknown) => String(error),
		);

		expect(message).toContain("Load key");
		expect(message).toContain("invalid format.");
		expect(message).toContain("<login user>@203.0.113.10: Permission denied (publickey).");
		expect(message).toContain("control socket connect(<control socket path>): No such file or directory");
		expect(message).not.toContain("/keys/id_ed25519");
		expect(message).not.toContain("/etc/control/known_hosts");
		expect(message).not.toContain("/tmp/control-ssh-test");
		expect(message).not.toContain("root@");
	});

	test("scrubs an operator path the stderr excerpt cap cut in half", async () => {
		const spawner = new FakeSpawner();
		const keyPath = "/var/lib/control/secrets/instances/primary/ssh_key";
		// A stderr excerpt cut mid-path leaves the manager a prefix of the key path that no configured-value match can find, so the path-shaped pass has to scrub it.
		const longStderr = `${"Permission denied (publickey). ".repeat(8)}Load key "${keyPath}": No such file or directory`;
		const capped = longStderr.slice(0, 300);
		spawner.stderrTexts = [capped, "", "", "No such file or directory"];
		spawner.checkExitCodes = [255, 255, 255];
		const tunnels = manager(spawner, { ...TARGET, privateKeyPath: keyPath });

		const message = await tunnels.start("tela").then(
			() => "the tunnel opened",
			(error: unknown) => String(error),
		);

		expect(capped).toContain(`Load key "/var/lib/control`);
		expect(capped).not.toContain(keyPath);
		expect(message).toContain("Permission denied (publickey).");
		expect(message).toContain("No such file or directory");
		expect(message).not.toContain("/var/lib/control");
		expect(message).not.toContain(keyPath);
	});

	test("scrubs a login user that ends exactly at the stderr excerpt cap", async () => {
		const spawner = new FakeSpawner();
		const loginUser = "tela-operator-nine-01";
		// The login user's last character is the three-hundredth and the line carries on past it, where a marker appended before the scrub would leave the value followed by a dot and out of the exact-value match.
		const stderr = `${"Permission denied (publickey). ".repeat(9)}${loginUser} Permission denied (publickey).`;
		spawner.stderrTexts = [stderr, "", "", "No such file or directory"];
		spawner.checkExitCodes = [255, 255, 255];
		const tunnels = manager(spawner, { ...TARGET, user: loginUser });

		const message = await tunnels.start("tela").then(
			() => "the tunnel opened",
			(error: unknown) => String(error),
		);

		expect(message).toContain("<login user>");
		expect(message).not.toContain("tela-operator");
	});

	test("stops checking as soon as the master exits", async () => {
		const spawner = new FakeSpawner();
		spawner.checkExitCodes = [1, 1, 1];
		const tunnels = manager(spawner, TARGET, SECURITY, async () => {
			spawner.processWithArgv("-M").exitWith(255);
		});

		const started = tunnels.start("tela");

		await expect(started).rejects.toThrow("exit 255");
		expect(spawner.checkSpawns()).toHaveLength(1);
	});

	test("gives up on a master that will not exit instead of waiting for it", async () => {
		const spawner = new StubbornMasterSpawner();
		spawner.checkExitCodes = [1, 1, 1];
		const tunnels = manager(spawner);

		// The fallback branch only wins when the manager never stops waiting for the master exit, so an unbounded wait fails here instead of hanging.
		const settled = await Promise.race([
			tunnels.start("tela").then(
				() => "the tunnel opened",
				(error: unknown) => String(error),
			),
			immediateSleep(0).then(() => "the wait for the master exit never ended"),
		]);

		expect(settled).toContain("ssh control master did not exit after SIGTERM");
		expect(spawner.processWithArgv("-M").killed).toBe(true);
		// The master reference is dropped before the wait, so a master that outlives it is escalated to SIGKILL rather than left running where closeAll can no longer reach it.
		expect(spawner.stubbornMaster().killSignals.at(-1)).toBe("SIGKILL");
	});
});

// The master-check wait has to outrun the SSH connect timeout, so a connection that genuinely fails arrives as ssh's own stderr instead of a bare master-check timeout.
describe("TunnelManager master readiness budget", () => {
	test("waits longer for the master than the ssh connect timeout allows", () => {
		const budgetMs = MASTER_CHECK_ATTEMPTS * MASTER_CHECK_INTERVAL_MS;
		expect(budgetMs).toBeGreaterThan(controlConstants.ssh.connectTimeoutSec * 1000);
	});
});

// A manager closes over the target it was built for, so a manager held under a key that omits the pin identity would verify the next instance at the same address against the previous instance's entry.
describe("tunnel manager identity", () => {
	test("keys a manager on every field it closes over, including the host-key pin", () => {
		const base = tunnelManagerKey(TARGET);

		expect(tunnelManagerKey({ ...TARGET })).toBe(base);
		expect(tunnelManagerKey({ ...TARGET, hostKeyAlias: "instance-uuid-2" })).not.toBe(base);
		expect(tunnelManagerKey({ ...TARGET, privateKeyPath: "/keys/other_ed25519" })).not.toBe(base);
		expect(tunnelManagerKey({ ...TARGET, user: "ubuntu" })).not.toBe(base);
		expect(tunnelManagerKey({ ...TARGET, host: "203.0.113.11" })).not.toBe(base);
	});
});

describe("TunnelManager host key handling", () => {
	test("verifies the instance's pinned host key in the shared known-hosts file", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner, TARGET, {
			knownHostsPath: "/data/known_hosts",
			connectTimeoutSec: 20,
			keepaliveSec: 15,
		});

		await tunnels.start("tela");

		expect(spawner.spawns.length).toBeGreaterThan(0);
		for (const argv of spawner.spawns) {
			expect(argv).toContain("StrictHostKeyChecking=yes");
			expect(argv).toContain("UserKnownHostsFile=/data/known_hosts");
			expect(argv).toContain("HostKeyAlias=instance-uuid-1");
			expect(argv).not.toContain("StrictHostKeyChecking=accept-new");
		}
	});
});
