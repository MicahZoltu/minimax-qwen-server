import { describe, expect, test } from "bun:test";
import type { SshTarget, SshTunnels } from "../src/types.ts";
import {
	BunProcessSpawner,
	TunnelManager,
	type ProcessSpawner,
	type SpawnedProcess,
} from "../src/remote/tunnel.ts";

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

const TUNNELS: SshTunnels = { comfyui: 8188, h3: 30010, qwen: 30011 };

class FakeProcess implements SpawnedProcess {
	readonly pid: number | null = 4242;
	killed = false;
	private resolveExit: (code: number) => void = () => {};

	readonly exited: Promise<number>;

	constructor() {
		this.exited = new Promise<number>((resolve) => {
			this.resolveExit = resolve;
		});
	}

	kill(): void {
		this.killed = true;
		this.resolveExit(0);
	}

	exitWith(code: number): void {
		this.resolveExit(code);
	}
}

class FakeSpawner implements ProcessSpawner {
	readonly spawns: string[][] = [];
	readonly processes: FakeProcess[] = [];

	spawn(argv: string[]): SpawnedProcess {
		this.spawns.push([...argv]);
		const proc = new FakeProcess();
		this.processes.push(proc);
		if (argv.includes("-O")) proc.exitWith(0);
		return proc;
	}

	argvFor(needle: string): string[] {
		const found = this.spawns.find((argv) => argv.includes(needle));
		if (found === undefined) throw new Error(`no spawn containing ${needle}`);
		return found;
	}

	forwardTargets(): string[] {
		return this.spawns
			.filter((argv) => argv.includes("-L"))
			.map((argv) => argv[argv.indexOf("-L") + 1] as string);
	}
}

function manager(spawner: FakeSpawner): TunnelManager {
	return new TunnelManager({
		target: TARGET,
		security: SECURITY,
		tunnels: TUNNELS,
		spawner,
		controlPath: "/tmp/control-ssh-test",
		sleep: async () => {},
		masterCheckAttempts: 3,
		masterCheckIntervalMs: 1,
	});
}

describe("TunnelManager.start", () => {
	test("opens a single multiplexed master and a local forward", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("comfyui");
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
		expect(forward[forward.indexOf("-L") + 1]).toBe("127.0.0.1:8188:127.0.0.1:8188");
		expect(forward.at(-1)).toBe("root@127.0.0.1");
		expect(tunnels.health("comfyui")).toBe("up");
		expect(tunnels.health("h3")).toBe("down");
	});

	test("maps each named tunnel to its configured port on both ends", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("comfyui");
		await tunnels.start("h3");
		await tunnels.start("qwen");
		expect(spawner.forwardTargets()).toEqual([
			"127.0.0.1:8188:127.0.0.1:8188",
			"127.0.0.1:30010:127.0.0.1:30010",
			"127.0.0.1:30011:127.0.0.1:30011",
		]);
	});

	test("reuses one master across multiple tunnels", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("h3");
		await tunnels.start("qwen");
		const masters = spawner.spawns.filter((argv) => argv.includes("-M"));
		expect(masters).toHaveLength(1);
	});

	test("is idempotent for an already-open tunnel", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("h3");
		await tunnels.start("h3");
		const h3 = spawner.spawns.filter(
			(argv) => argv.includes("-L") && argv.includes("127.0.0.1:30010:127.0.0.1:30010"),
		);
		expect(h3).toHaveLength(1);
	});
});

describe("TunnelManager.stop", () => {
	test("kills the forward and reports down", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("comfyui");
		const forwardProcess = spawner.processes.find((proc) =>
			spawner.spawns[spawner.processes.indexOf(proc)]!.includes("-L"),
		);
		await tunnels.stop("comfyui");
		expect(tunnels.health("comfyui")).toBe("down");
		expect(forwardProcess?.killed).toBe(true);
	});

	test("stopping an unopened tunnel is a no-op", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.stop("qwen");
		expect(spawner.spawns).toHaveLength(0);
		expect(tunnels.health("qwen")).toBe("down");
	});
});

describe("TunnelManager.open", () => {
	test("returns a handle with the local port and closes the forward", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		const handle = await tunnels.open({ localPort: 18080, remotePort: 8080 });
		expect(handle.localPort).toBe(18080);
		expect(spawner.forwardTargets()).toEqual(["127.0.0.1:18080:127.0.0.1:8080"]);
		await handle.close();
		const forwardProcess = spawner.processes[spawner.processes.length - 1]!;
		expect(forwardProcess.killed).toBe(true);
	});
});

describe("TunnelManager.status", () => {
	test("reports the configured mapping and health per named tunnel", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("qwen");
		expect(tunnels.status()).toEqual([
			{ name: "comfyui", localPort: 8188, remotePort: 8188, health: "down" },
			{ name: "h3", localPort: 30010, remotePort: 30010, health: "down" },
			{ name: "qwen", localPort: 30011, remotePort: 30011, health: "up" },
		]);
	});
});

describe("TunnelManager.closeAll", () => {
	test("kills every forward and the master", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("h3");
		await tunnels.start("qwen");
		const masterIndex = spawner.spawns.findIndex((argv) => argv.includes("-M"));
		await tunnels.closeAll();
		expect(tunnels.health("h3")).toBe("down");
		expect(tunnels.health("qwen")).toBe("down");
		expect(spawner.processes[masterIndex]!.killed).toBe(true);
	});
});

describe("TunnelManager master liveness", () => {
	test("marks forwards down when the master exits", async () => {
		const spawner = new FakeSpawner();
		const tunnels = manager(spawner);
		await tunnels.start("h3");
		const masterIndex = spawner.spawns.findIndex((argv) => argv.includes("-M"));
		spawner.processes[masterIndex]!.exitWith(1);
		await Bun.sleep(0);
		expect(tunnels.health("h3")).toBe("down");
	});
});

const hasSh = Bun.which("sh") !== null;

describe("BunProcessSpawner", () => {
	test.skipIf(!hasSh)("exposes the pid and exit code", async () => {
		const spawner = new BunProcessSpawner();
		const proc = spawner.spawn(["sh", "-c", "exit 7"]);
		expect(proc.pid).toBeGreaterThan(0);
		expect(await proc.exited).toBe(7);
	});

	test.skipIf(!hasSh)("kills a long-running process", async () => {
		const spawner = new BunProcessSpawner();
		const proc = spawner.spawn(["sh", "-c", "sleep 5"]);
		proc.kill();
		expect(await proc.exited).not.toBe(0);
	});
});
