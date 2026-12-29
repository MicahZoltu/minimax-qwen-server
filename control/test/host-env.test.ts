import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TELA_BODY_BYTES, controlConstants } from "../src/constants.ts";
import { imageReferenceRefusal } from "../src/provisioner/launch-preconditions.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOST_ENV = readFileSync(join(REPO_ROOT, "host", "env.sh"), "utf8");

function hostEnvValue(name: string): string {
	for (const line of HOST_ENV.split("\n")) {
		const matched = /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line);
		if (matched === null) continue;
		if (matched[1] !== name) continue;
		const value = (matched[2] ?? "").trim();
		return value.replace(/^["']|["']$/g, "");
	}
	throw new Error(`host/env.sh does not set ${name}`);
}

describe("host env agreement", () => {
	test("the tunnel forwards to the engine port the host script listens on", () => {
		expect(hostEnvValue("TELA_PORT")).toBe(String(controlConstants.ssh.tunnels.tela));
	});

	test("the engine accepts request bodies at least as large as the façade cap", () => {
		const engineLimitMb = Number(hostEnvValue("TELA_MAX_BODY_MB"));
		expect(Number.isFinite(engineLimitMb)).toBe(true);
		expect(engineLimitMb * 1024 * 1024).toBeGreaterThanOrEqual(MAX_TELA_BODY_BYTES);
	});

	test("the engine image reference matches the pinned control-plane constant", () => {
		const reference = hostEnvValue("TELA_IMAGE");
		expect(reference).toBe(controlConstants.host.telaImage);
		expect(imageReferenceRefusal(reference)).toBeNull();
	});
});

type ServeArgsEnv = {
	loraDownload: string;
	loraStrength: string;
	sampler: string;
	sigmaKnots: string;
};

function serveArgs(overrides: Partial<ServeArgsEnv> = {}): string[] {
	const env = {
		...process.env,
		TELA_API_KEY: "test-key",
		TELA_LORA_DOWNLOAD: overrides.loraDownload ?? "",
		TELA_LORA_STRENGTH: overrides.loraStrength ?? "",
		TELA_SAMPLER: overrides.sampler ?? "",
		TELA_SIGMA_KNOTS: overrides.sigmaKnots ?? "",
	};
	const result = spawnSync(
		"bash",
		["-c", 'set -euo pipefail; source "$1/host/env.sh"; tela_serve_args', "_", REPO_ROOT],
		{ encoding: "utf8", env },
	);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	expect(result.stdout.endsWith("\n")).toBe(true);
	return result.stdout.slice(0, -1).split("\n");
}

describe("host engine serve arguments", () => {
	test("prints the base serve argv with block-sparse attention when no LoRA is set", () => {
		expect(serveArgs()).toEqual([
			"serve",
			"--checkpoint",
			hostEnvValue("TELA_CHECKPOINT"),
			"--api-key",
			"test-key",
			"--max-body-mb",
			hostEnvValue("TELA_MAX_BODY_MB"),
			"--spark",
			"on",
		]);
	});

	test("appends the LoRA trio with --spark on when a LoRA download is set", () => {
		expect(
			serveArgs({
				loraDownload: "Comfy-Org/MiniMax-H3|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|main",
				loraStrength: "1",
				sampler: "lcm",
				sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
			}),
		).toEqual([
			"serve",
			"--checkpoint",
			hostEnvValue("TELA_CHECKPOINT"),
			"--api-key",
			"test-key",
			"--max-body-mb",
			hostEnvValue("TELA_MAX_BODY_MB"),
			"--spark",
			"on",
			"--lora",
			"/models/loras/pika_h3_flex_ref2va_v1_bf16.safetensors:1:fold",
			"--sampler",
			"lcm",
			"--knots",
			"1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
		]);
	});
});

// The readiness decision for the engine's health document, which `status.sh` reports to the control plane's admission check, so a table of bodies exercises it without an engine.
function engineHealthReady(body: string): boolean {
	const result = spawnSync(
		"bash",
		["-c", 'set -euo pipefail; source "$1/host/health.sh"; engine_health_body_ready "$2"', "_", REPO_ROOT, body],
		{ encoding: "utf8" },
	);
	expect(result.stderr).toBe("");
	return result.status === 0;
}

describe("host engine readiness predicate", () => {
	const cases: Array<[name: string, body: string, ready: boolean]> = [
		["an ok status beside other fields", '{"status":"ok","ready":true,"models":[]}', true],
		["an ok status with spaces around the colon", '{"ready":true,"status" :  "ok"}', true],
		["a loading status", '{"status":"loading","ready":false}', false],
		["a draining status", '{"status":"draining","ready":false}', false],
		["an ok value beside the status key", '{"status":"starting","detail":"ok","ok":true}', false],
		["a status key spelled differently", '{"model_status":"ok","ready":true}', false],
		["a body that stops at the status key", '{"status":', false],
		["an empty body", "", false],
	];

	for (const [name, body, ready] of cases) {
		test(`${name} is ${ready ? "ready" : "not ready"}`, () => {
			expect(engineHealthReady(body)).toBe(ready);
		});
	}
});

type FakeAccount = {
	name: string;
	uid: number;
	keys?: string;
	mtimeSeconds?: number;
};

// A fabricated passwd file and home tree exercises the discovery rule, which only ever reads those two, without needing a multi-user host.
function discoverWithAccounts(accounts: FakeAccount[]): string {
	const root = mkdtempSync(join(tmpdir(), "host-login-user-"));
	try {
		const lines = accounts.map((account) => {
			const home = join(root, "home", account.name);
			mkdirSync(join(home, ".ssh"), { recursive: true });
			if (account.keys !== undefined) {
				const keys = join(home, ".ssh", "authorized_keys");
				writeFileSync(keys, account.keys);
				const seconds = account.mtimeSeconds ?? 1_700_000_000;
				utimesSync(keys, seconds, seconds);
			}
			return `${account.name}:x:${account.uid}:${account.uid}:${account.name}:${home}:/bin/bash`;
		});
		const passwd = join(root, "passwd");
		writeFileSync(passwd, `${lines.join("\n")}\n`);
		const result = spawnSync(
			"bash",
			[
				"-c",
				'set -euo pipefail; source "$1/host/env.sh"; discover_login_user "$2"',
				"_",
				REPO_ROOT,
				passwd,
			],
			{ encoding: "utf8" },
		);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		return result.stdout;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("host login user discovery", () => {
	test("takes the newest non-empty key file of a regular account, skipping root and the system accounts", () => {
		const discovered = discoverWithAccounts([
			{ name: "root", uid: 0, keys: "ssh-ed25519 AAAA root\n", mtimeSeconds: 1_700_009_000 },
			{ name: "Ubuntu", uid: 1000, keys: "ssh-ed25519 AAAA earlier\n", mtimeSeconds: 1_700_000_100 },
			{ name: "builder", uid: 1001, keys: "ssh-ed25519 AAAA newest\n", mtimeSeconds: 1_700_000_500 },
			{ name: "service", uid: 999, keys: "ssh-ed25519 AAAA system\n", mtimeSeconds: 1_700_009_500 },
			{ name: "nobody", uid: 65534, keys: "ssh-ed25519 AAAA nobody\n", mtimeSeconds: 1_700_009_600 },
			{ name: "emptykey", uid: 1002, keys: "", mtimeSeconds: 1_700_009_700 },
			{ name: "nokey", uid: 1003 },
		]);
		expect(discovered).toBe("builder");
	});

	test("settles an equal key-file modification time by byte order on the account name", () => {
		const discovered = discoverWithAccounts([
			{ name: "builder", uid: 1001, keys: "ssh-ed25519 AAAA one\n", mtimeSeconds: 1_700_000_500 },
			{ name: "Ubuntu", uid: 1000, keys: "ssh-ed25519 AAAA two\n", mtimeSeconds: 1_700_000_500 },
			{ name: "zeta", uid: 1002, keys: "ssh-ed25519 AAAA three\n", mtimeSeconds: 1_700_000_500 },
		]);
		expect(discovered).toBe("Ubuntu");
	});

	test("reports no account when nothing on the instance is eligible", () => {
		const discovered = discoverWithAccounts([
			{ name: "root", uid: 0, keys: "ssh-ed25519 AAAA root\n", mtimeSeconds: 1_700_009_000 },
			{ name: "service", uid: 999, keys: "ssh-ed25519 AAAA system\n", mtimeSeconds: 1_700_009_500 },
			{ name: "nobody", uid: 65534, keys: "ssh-ed25519 AAAA nobody\n", mtimeSeconds: 1_700_009_600 },
		]);
		expect(discovered).toBe("");
	});
});

// The login-user resolvers consult only `id` and the discovery rule, so the test substitutes both rather than needing a second account on the machine.
function runLoginUserScript(script: string): string {
	const result = spawnSync(
		"bash",
		["-c", `set -euo pipefail; source "$1/host/env.sh"; ${script}`, "_", REPO_ROOT],
		{ encoding: "utf8" },
	);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	return result.stdout;
}

// Only root and builder exist here; any other injected name fails to resolve, so login_user_name falls back to discovery.
const FAKE_ACCOUNTS = `id() {
	case "$*" in
	"-u") printf "0" ;;
	"-u -- builder") printf "1001" ;;
	"-g -- builder") printf "1001" ;;
	*) return 1 ;;
	esac
}
DISCOVERED=builder
discover_login_user() { printf "%s" "$DISCOVERED"; }
login_name_as() { ( HOST_LOGIN_USER="$1"; login_user_name ); printf "|"; }
owner_as() { ( HOST_LOGIN_USER="$1"; login_user_owner ); printf "|"; }
`;

describe("host login user selection", () => {
	test("accepts an injected non-root account and falls back to discovery for root or an unknown name", () => {
		const out = runLoginUserScript(`${FAKE_ACCOUNTS}
DISCOVERED=discovered
login_name_as builder
login_name_as root
login_name_as ghost`);
		expect(out).toBe("builder|discovered|discovered|");
	});

	test("resolves the owner of a resolved login user while this process is root", () => {
		const out = runLoginUserScript(`${FAKE_ACCOUNTS}
owner_as builder
DISCOVERED=
owner_as root`);
		expect(out).toBe("1001:1001||");
	});

	test("leaves the owner empty for a payload already running as a login user", () => {
		const out = runLoginUserScript(`id() { case "$*" in "-u") printf "1000" ;; *) return 1 ;; esac; }
owner_as() { ( HOST_LOGIN_USER="$1"; login_user_owner ); printf "|"; }
owner_as builder`);
		expect(out).toBe("|");
	});
});

// The guard's exit code is the only place the host says why it refused a job, so a stub nvidia-smi on PATH drives the real status script through both refusals.
function guardExit(output: string): { code: number | null; stderr: string } {
	const bin = mkdtempSync(join(tmpdir(), "host-guard-bin-"));
	try {
		writeFileSync(join(bin, "nvidia-smi"), `#!/usr/bin/env bash\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
		const result = spawnSync("bash", [join(REPO_ROOT, "host", "status.sh"), "--guard"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
		});
		return { code: result.status, stderr: result.stderr };
	} finally {
		rmSync(bin, { recursive: true, force: true });
	}
}

describe("host guard refusals", () => {
	test("answers an unreadable memory probe and a hot GPU with distinct exit codes", () => {
		const unreadable = guardExit("N/A");
		expect(unreadable.code).toBe(3);
		expect(unreadable.stderr).toContain("memory usage unavailable");
		const hot = guardExit("95000");
		expect(hot.code).toBe(1);
		expect(hot.stderr).toContain("95000");
	});
});

// The step's fail message carries a failed tool's own output, so the excerpt collapses and caps it through the shell helper the host scripts source.
function failureExcerpt(input: string): string {
	const result = spawnSync(
		"bash",
		[
			"-c",
			'set -euo pipefail; source "$1/host/env.sh"; failure_excerpt "$2"',
			"_",
			REPO_ROOT,
			input,
		],
		{ encoding: "utf8" },
	);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	return result.stdout;
}

describe("host failure excerpt", () => {
	test("collapses a multi-line tool message into one trimmed line", () => {
		expect(failureExcerpt("Error response from daemon:\n\tunauthorized: pull access denied\n\n")).toBe(
			"Error response from daemon: unauthorized: pull access denied",
		);
	});

	test("caps a long tool message at the configured length and marks the truncation", () => {
		const limit = Number(hostEnvValue("FAILURE_EXCERPT_CHARS"));
		const excerpt = failureExcerpt("x".repeat(limit + 50));
		expect(excerpt).toBe(`${"x".repeat(limit)}...`);
	});
});
