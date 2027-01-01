import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { controlConstants } from "../src/constants.ts";
import type { HostStateRecord } from "../src/host-status.ts";
import { Logger } from "../src/logger.ts";
import { SshError } from "../src/remote/ssh.ts";
import { buildLaunchCommand } from "../src/provisioner/instance.ts";
import {
	createHostDelivery,
	hostPayloadArchivePath,
	hostSecretsPath,
} from "../src/provisioner/host-delivery.ts";
import { createTar } from "../src/tar.ts";
import type { ExecOptions, ExecResult, SshTransport } from "../src/types.ts";
import { FakeFileAccess } from "./fakes.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOST_ENV = readFileSync(join(REPO_ROOT, "host", "env.sh"), "utf8");
const BOOTSTRAP = readFileSync(join(REPO_ROOT, "host", "bootstrap.sh"), "utf8");
const UP_SH = readFileSync(join(REPO_ROOT, "host", "up.sh"), "utf8");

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

// Every child runs on an environment the harness builds, so a name the developer happens to have exported cannot reach a host script: host/env.sh binds TELA_API_KEY, HF_TOKEN, and the tuning names from the environment with a default.
function childEnvironment(overrides: Record<string, string> = {}): Record<string, string> {
	return { PATH: "/usr/bin:/bin", ...overrides };
}

type ServeArgsEnv = {
	loraDownload: string;
	loraStrength: string;
	sampler: string;
	sigmaKnots: string;
	steps: string;
	shift: string;
	cfg: string;
};

// The --lora argument the engine is served with: the models root and the placement mode are host/env.sh values the way the checkpoint and body cap below are, while the destination and the strength come from the link.
function loraArg(destPath: string, strength: string): string {
	return `${hostEnvValue("TELA_MODELS")}/${destPath}:${strength}:${hostEnvValue("TELA_LORA_MODE")}`;
}

// The serve-argument child and the environment it binds are built here once; the two readers below differ only in what they make of the result.
function runServeArgs(overrides: Partial<ServeArgsEnv> = {}): { status: number | null; stdout: string; stderr: string } {
	const env = childEnvironment({
		TELA_API_KEY: "test-key",
		TELA_LORA_DOWNLOAD: overrides.loraDownload ?? "",
		TELA_LORA_STRENGTH: overrides.loraStrength ?? "",
		TELA_SAMPLER: overrides.sampler ?? "",
		TELA_SIGMA_KNOTS: overrides.sigmaKnots ?? "",
		TELA_STEPS: overrides.steps ?? "",
		TELA_SHIFT: overrides.shift ?? "",
		TELA_CFG: overrides.cfg ?? "",
	});
	return spawnSync(
		"bash",
		["-c", 'set -euo pipefail; source "$1/host/env.sh"; tela_serve_args', "_", REPO_ROOT],
		{ encoding: "utf8", env },
	);
}

function serveArgs(overrides: Partial<ServeArgsEnv> = {}): string[] {
	const result = runServeArgs(overrides);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	expect(result.stdout.endsWith("\n")).toBe(true);
	return result.stdout.slice(0, -1).split("\n");
}

function serveArgsFailure(overrides: Partial<ServeArgsEnv> = {}): { status: number | null; stderr: string } {
	const { status, stderr } = runServeArgs(overrides);
	return { status, stderr };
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
			hostEnvValue("TELA_SPARK"),
		]);
	});

	test("refuses a malformed quadruple or an empty strength before printing serve args", () => {
		const valid: Partial<ServeArgsEnv> = {
			loraStrength: "1",
			sampler: "lcm",
			sigmaKnots: "1.0,0.0",
		};
		for (const loraDownload of [
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main|extra",
			"|loras/x.safetensors|loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3||loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors||main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|other/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/../x.safetensors|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/pika..v2.safetensors|main",
			"Comfy-Org/../evil|loras/x.safetensors|loras/x.safetensors|main",
			"/Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|../x.safetensors|loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|/etc/passwd|loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|/loras/x.safetensors|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/|main",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|--api-key",
			"Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|-",
		]) {
			const refused = serveArgsFailure({ ...valid, loraDownload });
			expect(refused.status).not.toBe(0);
			expect(refused.stderr).toContain("TELA_LORA_DOWNLOAD");
		}
		const refused = serveArgsFailure({
			...valid,
			loraDownload: "Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main",
			loraStrength: "",
		});
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toContain("TELA_LORA_STRENGTH");
	});

	test("refuses a malformed LoRA quadruple without echoing the operator's field values", () => {
		const valid: Partial<ServeArgsEnv> = {
			loraStrength: "1",
			sampler: "lcm",
			sigmaKnots: "1.0,0.0",
		};
		// The refusal reaches stderr and, through the boot failure, the instance record every signed-in member reads, so it names the variable and the reason instead of the field value.
		for (const loraDownload of [
			"/secret-repo|loras/x.safetensors|loras/x.safetensors|main",
			"secret-repo/..|loras/x.safetensors|loras/x.safetensors|main",
			"Comfy-Org|/secret-repo/x.safetensors|loras/x.safetensors|main",
			"Comfy-Org|secret-repo/..|loras/x.safetensors|main",
			"Comfy-Org|loras/x.safetensors|/secret-repo/x.safetensors|main",
			"Comfy-Org|loras/x.safetensors|loras/secret-repo..safetensors|main",
			"Comfy-Org|loras/x.safetensors|other/secret-repo.safetensors|main",
			"Comfy-Org|loras/x.safetensors|loras/x.safetensors|-secret-repo",
		]) {
			const refused = serveArgsFailure({ ...valid, loraDownload });
			expect(refused.status).not.toBe(0);
			expect(refused.stderr).toContain("TELA_LORA_DOWNLOAD");
			expect(refused.stderr).not.toContain("secret-repo");
		}
	});

	test("refuses a serve value that carries a newline or reads as an option", () => {
		const valid: Partial<ServeArgsEnv> = {
			loraDownload: "Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main",
			loraStrength: "1",
			sampler: "lcm",
			sigmaKnots: "1.0,0.0",
		};
		for (const [overrides, named] of [
			[{ sampler: "lcm\n--api-key" }, "TELA_SAMPLER"],
			[{ sampler: "--api-key" }, "TELA_SAMPLER"],
			[{ sigmaKnots: "1.0,\n0.0" }, "TELA_SIGMA_KNOTS"],
			[{ sigmaKnots: "-1.0,0.0" }, "TELA_SIGMA_KNOTS"],
			[{ steps: "28\n--api-key" }, "TELA_STEPS"],
			[{ steps: "--api-key" }, "TELA_STEPS"],
			[{ shift: "12/3\n--api-key" }, "TELA_SHIFT"],
			[{ shift: "--api-key" }, "TELA_SHIFT"],
			[{ cfg: "3\n--api-key" }, "TELA_CFG"],
			[{ cfg: "-3" }, "TELA_CFG"],
			[{ loraStrength: "1\n--spark" }, "TELA_LORA_STRENGTH"],
			[{ loraStrength: "-1" }, "TELA_LORA_STRENGTH"],
		] as const) {
			const refused = serveArgsFailure({ ...valid, ...overrides });
			expect(refused.status).not.toBe(0);
			expect(refused.stderr).toContain(named);
		}
	});

	test("refuses a serve value carrying a control character other than a newline", () => {
		const valid: Partial<ServeArgsEnv> = {
			loraDownload: "Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main",
			loraStrength: "1",
			sampler: "lcm",
			sigmaKnots: "1.0,0.0",
		};
		for (const [overrides, named] of [
			[{ sampler: "lcm\r" }, "TELA_SAMPLER"],
			[{ sampler: "lcm\tx" }, "TELA_SAMPLER"],
			[{ sigmaKnots: "1.0,\t0.0" }, "TELA_SIGMA_KNOTS"],
			[{ steps: "28\u0007" }, "TELA_STEPS"],
			[{ shift: "12/3\r" }, "TELA_SHIFT"],
			[{ cfg: "3\t0" }, "TELA_CFG"],
			[{ loraStrength: "1\u0007" }, "TELA_LORA_STRENGTH"],
			[{ loraDownload: "Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x\r.safetensors|main" }, "TELA_LORA_DOWNLOAD"],
			[{ loraDownload: "Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|ma\tin" }, "TELA_LORA_DOWNLOAD"],
		] as const) {
			const refused = serveArgsFailure({ ...valid, ...overrides });
			expect(refused.status).not.toBe(0);
			expect(refused.stderr).toContain(named);
		}
		// A space is not a control character and the settings validators accept one around the knots, so this refusal stays limited to control characters.
		expect(serveArgs({ ...valid, sigmaKnots: "1.0, 0.0" }).at(-1)).toBe("1.0, 0.0");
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
			hostEnvValue("TELA_SPARK"),
			"--lora",
			loraArg("loras/pika_h3_flex_ref2va_v1_bf16.safetensors", "1"),
			"--sampler",
			"lcm",
			"--knots",
			"1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
		]);
	});

	test("omits --sampler and --knots when both are blank beside a LoRA link", () => {
		expect(
			serveArgs({
				loraDownload: "Comfy-Org/MiniMax-H3|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|main",
				loraStrength: "1",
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
			hostEnvValue("TELA_SPARK"),
			"--lora",
			loraArg("loras/pika_h3_flex_ref2va_v1_bf16.safetensors", "1"),
		]);
	});

	test("appends --sampler and --steps without --knots for a non-distilled recipe", () => {
		expect(
			serveArgs({
				loraDownload: "Comfy-Org/MiniMax-H3|loras/style.safetensors|loras/style.safetensors|main",
				loraStrength: "1",
				sampler: "euler",
				steps: "28",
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
			hostEnvValue("TELA_SPARK"),
			"--lora",
			loraArg("loras/style.safetensors", "1"),
			"--sampler",
			"euler",
			"--steps",
			"28",
		]);
	});

	test("appends --shift and --cfg when both are set", () => {
		expect(
			serveArgs({
				loraDownload: "Comfy-Org/MiniMax-H3|loras/style.safetensors|loras/style.safetensors|main",
				loraStrength: "1",
				sampler: "euler",
				steps: "28",
				shift: "12/3",
				cfg: "3.5",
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
			hostEnvValue("TELA_SPARK"),
			"--lora",
			loraArg("loras/style.safetensors", "1"),
			"--sampler",
			"euler",
			"--steps",
			"28",
			"--shift",
			"12/3",
			"--cfg",
			"3.5",
		]);
	});

	test("refuses to pass --steps and --knots together", () => {
		const refused = serveArgsFailure({
			loraDownload: "Comfy-Org/MiniMax-H3|loras/style.safetensors|loras/style.safetensors|main",
			loraStrength: "1",
			sigmaKnots: "1.0,0.0",
			steps: "28",
		});
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toContain("TELA_STEPS");
		expect(refused.stderr).toContain("TELA_SIGMA_KNOTS");
		expect(refused.stderr).not.toContain("1.0,0.0");
		expect(refused.stderr).not.toContain("28");
	});

	test("refuses to pass --steps and --knots together even with no LoRA link set", () => {
		const refused = serveArgsFailure({ sigmaKnots: "1.0,0.0", steps: "28" });
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toContain("TELA_STEPS");
		expect(refused.stderr).toContain("TELA_SIGMA_KNOTS");
	});

	test("passes none of the tuning flags when no LoRA link is set", () => {
		expect(serveArgs({ sampler: "euler", steps: "28", shift: "12/3", cfg: "3.5" })).toEqual([
			"serve",
			"--checkpoint",
			hostEnvValue("TELA_CHECKPOINT"),
			"--api-key",
			"test-key",
			"--max-body-mb",
			hostEnvValue("TELA_MAX_BODY_MB"),
			"--spark",
			hostEnvValue("TELA_SPARK"),
		]);
	});
});

// up.sh runs start_tela at the bottom of the file, so the function body is extracted and run with the payload's own docker functions — docker_cmd, remove_container, and assert_running — overridden to record the calls instead of reaching a container.
function upFunction(name: string): string {
	const out: string[] = [];
	let capturing = false;
	for (const line of UP_SH.split("\n")) {
		if (line === `${name}() {`) capturing = true;
		if (capturing) out.push(line);
		if (capturing && line === "}") capturing = false;
	}
	if (out.length === 0) throw new Error(`host/up.sh does not define ${name}`);
	return `${out.join("\n")}\n`;
}

function startTela(loraDownload: string): { status: number | null; dockerCall: string; stderr: string } {
	const root = mkdtempSync(join(tmpdir(), "host-start-tela-"));
	try {
		const functionsFile = join(root, "up-functions.sh");
		writeFileSync(functionsFile, upFunction("start_tela"));
		const dockerLog = join(root, "docker.log");
		const script = `
set -euo pipefail
source "$1/host/env.sh"
source "$2"
DOCKER_LOG="$4"
TELA_API_KEY=test-key
TELA_LORA_DOWNLOAD="$3"
TELA_LORA_STRENGTH=1
TELA_SAMPLER=lcm
TELA_SIGMA_KNOTS=1.0,0.0
remove_container() { :; }
docker_cmd() { printf '%s\\n' "$@" >> "$DOCKER_LOG"; }
assert_running() { :; }
start_tela
`;
		const result = spawnSync(
			"bash",
			["-c", script, "_", REPO_ROOT, functionsFile, loraDownload, dockerLog],
			{ encoding: "utf8", env: childEnvironment() },
		);
		return {
			status: result.status,
			dockerCall: existsSync(dockerLog) ? readFileSync(dockerLog, "utf8") : "",
			stderr: result.stderr,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("host engine start", () => {
	test("aborts before docker run when tela_serve_args refuses a malformed LoRA quadruple", () => {
		const refused = startTela("Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors");

		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("TELA_LORA_DOWNLOAD");
		expect(refused.dockerCall).toBe("");
	});

	test("passes the serve argv to docker run when tela_serve_args succeeds", () => {
		const started = startTela("");

		expect(started.status).toBe(0);
		const argv = started.dockerCall.slice(0, -1).split("\n");
		expect(argv.slice(0, 3)).toEqual(["run", "-d", "--name"]);
		expect(argv).toContain("serve");
		expect(argv).toContain("test-key");
	});
});

// The readiness decision for the engine's health document, which `status.sh` reports to the control plane's admission check, so a table of bodies exercises it without an engine.
function engineHealthReady(body: string): boolean {
	const result = spawnSync(
		"bash",
		["-c", 'set -euo pipefail; source "$1/host/health.sh"; engine_health_body_ready "$2"', "_", REPO_ROOT, body],
		{ encoding: "utf8", env: childEnvironment() },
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

describe("host bootstrap step", () => {
	function runBootstrap(body: string, workDir: string, stateDir: string): { status: number | null; stderr: string } {
		const root = mkdtempSync(join(tmpdir(), "host-bootstrap-step-"));
		try {
			const functionsFile = join(root, "bootstrap-functions.sh");
			writeFileSync(functionsFile, bootstrapFunctions());
			const exitCodes = BOOTSTRAP.split("\n").filter((line) => /^EXIT_[A-Z_]+=\d+$/.test(line));
			const script = `
set -euo pipefail
source "$1/host/env.sh"
source "$2"
${exitCodes.join("\n")}
WORK_DIR="${workDir}"
HOST_STATE_DIR="${stateDir}"
MODEL_DIR="$WORK_DIR/models"
SCRATCH_DIR="$WORK_DIR/scratch"
${body}
`;
			const result = spawnSync("bash", ["-c", script, "_", REPO_ROOT, functionsFile], {
				encoding: "utf8",
				env: childEnvironment(),
			});
			return { status: result.status, stderr: result.stderr };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	// The state record is the one reading the control plane gets of a boot, so a write that fails ends the boot with that reason instead of leaving a phase the probe reads as frozen for as long as the instance lives.
	test("ends the boot with the reason when the state record cannot be written", () => {
		const workDir = mkdtempSync(join(tmpdir(), "host-work-root-"));
		try {
			const result = runBootstrap(
				`STATE_FILE="$WORK_DIR/host.env"
STATUS_FILE="$WORK_DIR/status.json"
signal_status() { :; }
write_host_state() { return 1; }
step fetch-models`,
				workDir,
				join(workDir, "state"),
			);

			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("fetch-models");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});
});

// The guard's exit code is the only place the host says why it refused a job, so the real status script runs with nvidia-smi reporting the reading under test, docker refusing, and id naming a login user; it also sources the instance's own state record, which is not this machine's to hold, so the child shell sources only what the payload ships.
function guardExit(output: string): number | null {
	const root = mkdtempSync(join(tmpdir(), "host-guard-"));
	try {
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "nvidia-smi"), `#!/usr/bin/env bash\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
		writeFileSync(join(bin, "docker"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
		writeFileSync(join(bin, "id"), "#!/usr/bin/env bash\nprintf '%s\\n' 1000\n", { mode: 0o755 });
		const shellEnv = join(root, "guard-shell.sh");
		writeFileSync(
			shellEnv,
			`source() {
	case "$1" in
	/scratch/*) return 0 ;;
	esac
	builtin source "$@"
}
.() { source "$@"; }
`,
		);
		const result = spawnSync("bash", [join(REPO_ROOT, "host", "status.sh"), "--guard"], {
			encoding: "utf8",
			cwd: root,
			env: childEnvironment({ PATH: `${bin}:/usr/bin:/bin`, BASH_ENV: shellEnv }),
		});
		return result.status;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("host guard refusals", () => {
	// The probes sit either side of the threshold the script itself carries, so retuning GPU_WARN_MB moves them with it; the exit codes are the contract the control plane's admission reads.
	test("answers an unreadable memory probe and a hot GPU with distinct exit codes", () => {
		const warnMb = Number(hostEnvValue("GPU_WARN_MB"));
		expect(guardExit("N/A")).toBe(3);
		expect(guardExit(String(warnMb + 1))).toBe(1);
		expect(guardExit(String(warnMb - 1))).toBe(0);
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
		{ encoding: "utf8", env: childEnvironment() },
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

// The reload reads only the env file and touches no container, so a temporary state file exercises it directly.
function reloadEngineValues(caller: Record<string, string>, stateLines: string): string[] {
	const root = mkdtempSync(join(tmpdir(), "host-reload-"));
	try {
		const stateFile = join(root, "host.env");
		writeFileSync(stateFile, stateLines);
		const env = childEnvironment();
		for (const name of [
			"TELA_API_KEY",
			"TELA_LORA_DOWNLOAD",
			"TELA_LORA_STRENGTH",
			"TELA_SAMPLER",
			"TELA_SIGMA_KNOTS",
			"TELA_STEPS",
			"TELA_SHIFT",
			"TELA_CFG",
		]) {
			env[name] = caller[name] ?? "";
		}
		const script = `
set -euo pipefail
source "$1/host/state.sh"
reload_host_state_engine_values "$2"
printf '%s\n' "$TELA_API_KEY" "$TELA_LORA_DOWNLOAD" "$TELA_LORA_STRENGTH" "$TELA_SAMPLER" "$TELA_SIGMA_KNOTS" "$TELA_STEPS" "$TELA_SHIFT" "$TELA_CFG"
`;
		const result = spawnSync("bash", ["-c", script, "_", REPO_ROOT, stateFile], { encoding: "utf8", env });
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		return result.stdout.slice(0, -1).split("\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("host state reload", () => {
	const STATE = [
		"TELA_API_KEY=file-key",
		"TELA_LORA_DOWNLOAD='Comfy-Org/MiniMax-H3|loras/old.safetensors|loras/old.safetensors|main'",
		"TELA_LORA_STRENGTH=0.5",
		"TELA_SAMPLER=old-sampler",
		"TELA_SIGMA_KNOTS='1.0,0.0'",
		"TELA_STEPS=28",
		"TELA_SHIFT='12/3'",
		"TELA_CFG=0.75",
		"",
	].join("\n");

	test("takes all launch values from the state file when the caller passed no link, and fills an empty engine key", () => {
		const out = reloadEngineValues({}, STATE);
		expect(out).toEqual([
			"file-key",
			"Comfy-Org/MiniMax-H3|loras/old.safetensors|loras/old.safetensors|main",
			"0.5",
			"old-sampler",
			"1.0,0.0",
			"28",
			"12/3",
			"0.75",
		]);
	});

	test("keeps all of the caller's launch values when the caller passed a link, and still fills the engine key", () => {
		const out = reloadEngineValues(
			{
				TELA_LORA_DOWNLOAD: "Comfy-Org/MiniMax-H3|loras/new.safetensors|loras/new.safetensors|main",
				TELA_LORA_STRENGTH: "1",
				TELA_SAMPLER: "euler",
				TELA_SIGMA_KNOTS: "1.0,0.5,0.0",
				TELA_STEPS: "24",
				TELA_SHIFT: "12/4",
				TELA_CFG: "2",
			},
			STATE,
		);
		expect(out).toEqual([
			"file-key",
			"Comfy-Org/MiniMax-H3|loras/new.safetensors|loras/new.safetensors|main",
			"1",
			"euler",
			"1.0,0.5,0.0",
			"24",
			"12/4",
			"2",
		]);
	});

	test("takes no launch value from a state file holding none, even for a lone sampler the caller set, and keeps a caller engine key", () => {
		const blankState = [
			"TELA_API_KEY=file-key",
			"TELA_LORA_DOWNLOAD=''",
			"TELA_LORA_STRENGTH=''",
			"TELA_SAMPLER=''",
			"TELA_SIGMA_KNOTS=''",
			"TELA_STEPS=''",
			"TELA_SHIFT=''",
			"TELA_CFG=''",
			"",
		].join("\n");
		const out = reloadEngineValues({ TELA_API_KEY: "passed-key", TELA_SAMPLER: "euler" }, blankState);
		expect(out).toEqual(["passed-key", "", "", "", "", "", "", ""]);
	});
});

// Only the function definitions are sourced, so the boot flow itself never runs and the fetch helpers can be exercised against a stub CLI.
function bootstrapFunctions(): string {
	const out: string[] = [];
	let capturing = false;
	for (const line of BOOTSTRAP.split("\n")) {
		if (/^[A-Za-z_][A-Za-z0-9_]*\(\) \{$/.test(line)) capturing = true;
		if (capturing) out.push(line);
		if (capturing && line === "}") capturing = false;
	}
	return `${out.join("\n")}\n`;
}

interface FetchHarness {
	root: string;
	modelDir: string;
	logFile: string;
	run(
		loraDownload: string,
		failWith?: string,
		extraEnv?: Record<string, string>,
	): { status: number | null; modelsFailure: string; stderr: string };
	runModels(
		downloads: readonly string[],
		failWith?: string,
	): { status: number | null; modelsFailure: string; stderr: string };
}

// The stub hf CLI logs each invocation, fails with HF_STUB_STDERR where that is set, and otherwise writes a stub download into the --local-dir it was given.
function writeHfStub(bin: string, logFile: string): void {
	writeFileSync(
		join(bin, "hf"),
		`#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$HF_STUB_LOG"
if [ -n "\${HF_STUB_STDERR:-}" ]; then
	printf '%s\\n' "$HF_STUB_STDERR" >&2
	exit 1
fi
repo="$2"
repo_path="$3"
shift 3
local_dir=""
while [ "$#" -gt 0 ]; do
	case "$1" in
	--local-dir)
		local_dir="$2"
		shift 2
		;;
	--revision)
		shift 2
		;;
	*)
		shift
		;;
	esac
done
mkdir -p "$local_dir/$(dirname "$repo_path")"
printf 'stub %s %s\\n' "$repo" "$repo_path" >"$local_dir/$repo_path"
`,
		{ mode: 0o755 },
	);
}

function makeFetchHarness(): FetchHarness {
	const root = mkdtempSync(join(tmpdir(), "host-fetch-"));
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	const logFile = join(root, "hf.log");
	const functionsFile = join(root, "bootstrap-functions.sh");
	writeFileSync(functionsFile, bootstrapFunctions());
	writeHfStub(bin, logFile);
	const runCommand = (
		body: string,
		failWith: string,
		extraEnv: Record<string, string>,
	): { status: number | null; modelsFailure: string; stderr: string } => {
		const command = `set -euo pipefail; source "$1/host/env.sh"; source "$2"; MODEL_DIR="$3/models"; SCRATCH_DIR="$3/scratch"; HF_VENV_DIR="$3/no-venv"; MODELS_FAILURE=""; status=0; ${body}; printf "%s" "$MODELS_FAILURE"; exit "$status"`;
		const result = spawnSync("bash", ["-c", command, "_", REPO_ROOT, functionsFile, root], {
			encoding: "utf8",
			env: childEnvironment({
				PATH: `${bin}:/usr/bin:/bin`,
				HF_STUB_LOG: logFile,
				HF_STUB_STDERR: failWith,
				...extraEnv,
			}),
		});
		return { status: result.status, modelsFailure: result.stdout, stderr: result.stderr };
	};
	return {
		root,
		modelDir: join(root, "models"),
		logFile,
		run: (loraDownload, failWith = "", extraEnv = {}) =>
			runCommand("fetch_tela_lora || status=$?", failWith, { TELA_LORA_DOWNLOAD: loraDownload, ...extraEnv }),
		runModels: (downloads, failWith = "") =>
			// TELA_HF_DOWNLOADS is a bash array in host/env.sh and cannot travel in the environment, so the harness assigns it after sourcing that file.
			runCommand(
				`TELA_HF_DOWNLOADS=(${downloads.map((triple) => `'${triple}'`).join(" ")}); fetch_tela_models || status=$?`,
				failWith,
				{},
			),
	};
}

describe("host LoRA fetch", () => {
	test("downloads the quadruple file at its revision into loras/ and skips the download on a second boot", () => {
		const harness = makeFetchHarness();
		try {
			const quadruple = "Comfy-Org/MiniMax-H3|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|loras/pika_h3_flex_ref2va_v1_bf16.safetensors|main";
			const first = harness.run(quadruple);

			expect(first.status).toBe(0);
			expect(first.modelsFailure).toBe("");
			const downloaded = join(harness.modelDir, "loras", "pika_h3_flex_ref2va_v1_bf16.safetensors");
			expect(readFileSync(downloaded, "utf8")).toContain("MiniMax-H3");
			const invocations = readFileSync(harness.logFile, "utf8").trim().split("\n");
			expect(invocations).toHaveLength(1);
			expect(invocations[0]).toContain("--revision main");

			const second = harness.run(quadruple);

			expect(second.status).toBe(0);
			expect(readFileSync(harness.logFile, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("downloads again when another repository, path, or revision names the same destination", () => {
		const harness = makeFetchHarness();
		try {
			const first = harness.run("Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main");
			expect(first.status).toBe(0);

			const second = harness.run("ideogram-ai/Ideogram-4.6-dev-Comfy|loras/x.safetensors|loras/x.safetensors|main");

			expect(second.status).toBe(0);
			const downloaded = join(harness.modelDir, "loras", "x.safetensors");
			expect(readFileSync(downloaded, "utf8")).toContain("ideogram-ai/Ideogram-4.6-dev-Comfy");
			expect(readFileSync(harness.logFile, "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("skips the fetch entirely when no LoRA link is configured", () => {
		const harness = makeFetchHarness();
		try {
			const result = harness.run("");

			expect(result.status).toBe(0);
			expect(existsSync(harness.logFile)).toBe(false);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("refuses a quadruple with a missing or fifth part or a destination outside loras/", () => {
		const harness = makeFetchHarness();
		try {
			const missing = harness.run("Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors");
			expect(missing.status).toBe(1);
			expect(missing.stderr).toContain("TELA_LORA_DOWNLOAD");
			expect(missing.modelsFailure).not.toBe("");

			const extraSeparator = harness.run("Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/x.safetensors|main|extra");
			expect(extraSeparator.status).toBe(1);
			expect(extraSeparator.stderr).toContain("TELA_LORA_DOWNLOAD");
			expect(extraSeparator.modelsFailure).not.toBe("");

			const outside = harness.run("Comfy-Org/MiniMax-H3|loras/x.safetensors|other/x.safetensors|main");
			expect(outside.status).toBe(1);
			expect(outside.stderr).toContain("loras/");

			const traversal = harness.run("Comfy-Org/MiniMax-H3|loras/x.safetensors|loras/../x.safetensors|main");
			expect(traversal.status).toBe(1);
			expect(traversal.stderr).toContain("..");
			expect(traversal.modelsFailure).not.toBe("");
			expect(existsSync(harness.logFile)).toBe(false);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("keeps the HF CLI failure output off the models failure message that reaches members", () => {
		const harness = makeFetchHarness();
		try {
			const result = harness.run(
				"Comfy-Org/MiniMax-H3|loras/missing.safetensors|loras/missing.safetensors|main",
				"Repository Not Found for Comfy-Org/MiniMax-H3 using token hf_lora_secret",
			);

			expect(result.status).toBe(1);
			expect(result.modelsFailure).not.toBe("");
			expect(result.modelsFailure).not.toContain("Comfy-Org/MiniMax-H3");
			expect(result.modelsFailure).not.toContain("missing.safetensors");
			expect(result.modelsFailure).not.toContain("hf_lora_secret");
			expect(result.stderr).toContain("Repository Not Found for Comfy-Org/MiniMax-H3");
			expect(result.stderr).not.toContain("hf_lora_secret");
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("scrubs the configured HF token by its literal value when it carries no hf_ shape", () => {
		const harness = makeFetchHarness();
		try {
			const token = "secret[token]*value$1";
			const result = harness.run(
				"Comfy-Org/MiniMax-H3|loras/missing.safetensors|loras/missing.safetensors|main",
				`Repository Not Found using token ${token}`,
				{ HF_TOKEN: token },
			);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Repository Not Found");
			expect(result.stderr).not.toContain(token);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});
});

describe("host model fetch", () => {
	test("keeps the HF CLI failure output off the models failure message that reaches members", () => {
		const harness = makeFetchHarness();
		try {
			const result = harness.runModels(
				["ideogram-ai/Ideogram-4.6-dev-Comfy|diffusion_models/missing.safetensors|diffusion_models/missing.safetensors"],
				"Repository Not Found for ideogram-ai/Ideogram-4.6-dev-Comfy using token hf_model_secret",
			);

			expect(result.status).toBe(1);
			expect(result.modelsFailure).not.toBe("");
			expect(result.modelsFailure).not.toContain("ideogram-ai/Ideogram-4.6-dev-Comfy");
			expect(result.modelsFailure).not.toContain("missing.safetensors");
			expect(result.modelsFailure).not.toContain("hf_model_secret");
			expect(result.stderr).toContain("Repository Not Found for ideogram-ai/Ideogram-4.6-dev-Comfy");
			expect(result.stderr).not.toContain("hf_model_secret");
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});
});

// The start and pull paths keep their scrubbed detail on the instance's stderr, because their failure text becomes HOST_ERROR and therefore lastError, which every signed-in member reads; the harness writes a stand-in host/up.sh into a temporary HOST_ROOT and overrides the payload's docker_cmd, so neither tool those paths call ever runs.
function makeSecretFailureHarness(): {
	root: string;
	run(
		body: string,
		failure: "CONTAINERS_FAILURE" | "PULL_FAILURE",
		stubOutput: string,
		extraEnv?: Record<string, string>,
	): { status: number | null; failure: string; stderr: string };
} {
	const root = mkdtempSync(join(tmpdir(), "host-secret-failure-"));
	const hostDir = join(root, "host");
	mkdirSync(hostDir, { recursive: true });
	writeFileSync(
		join(hostDir, "up.sh"),
		"#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' \"$SECRET_STUB_OUTPUT\" >&2\nexit 1\n",
		{ mode: 0o755 },
	);
	const functionsFile = join(root, "bootstrap-functions.sh");
	writeFileSync(functionsFile, bootstrapFunctions());
	return {
		root,
		run: (body, failure, stubOutput, extraEnv = {}) => {
			const command = `set -euo pipefail; source "$1/host/env.sh"; source "$2"; HOST_ROOT="$3"; CONTAINERS_FAILURE=""; PULL_FAILURE=""; status=0; docker_cmd() { printf '%s\\n' "$SECRET_STUB_OUTPUT"; return 1; }; ${body}; printf "%s" "$${failure}"; exit "$status"`;
			const result = spawnSync("bash", ["-c", command, "_", REPO_ROOT, functionsFile, hostDir], {
				encoding: "utf8",
				env: childEnvironment({ SECRET_STUB_OUTPUT: stubOutput, ...extraEnv }),
			});
			return { status: result.status, failure: result.stdout, stderr: result.stderr };
		},
	};
}

describe("host container start", () => {
	test("scrubs the start log and keeps it off the containers failure message that reaches members", () => {
		const harness = makeSecretFailureHarness();
		try {
			const token = "tela[api]*key$1";
			const result = harness.run(
				"start_tela_container || status=$?",
				"CONTAINERS_FAILURE",
				[
					"ERROR: container tela is not running; last log lines:",
					`engine listening with key ${token}`,
					"engine load failed using token hf_engine_secret",
				].join("\n"),
				{ TELA_API_KEY: token },
			);

			expect(result.status).toBe(1);
			expect(result.failure).not.toBe("");
			expect(result.failure).not.toContain("engine");
			expect(result.failure).not.toContain(token);
			expect(result.stderr).toContain("engine listening with key");
			expect(result.stderr).not.toContain(token);
			expect(result.stderr).not.toContain("hf_engine_secret");
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});
});

describe("host image pull", () => {
	test("scrubs the pull output that becomes the pull failure message", () => {
		const harness = makeSecretFailureHarness();
		try {
			const token = "tela[api]*key$1";
			const result = harness.run(
				"pull_tela_image || status=$?",
				"PULL_FAILURE",
				`Error response from daemon: unauthorized for ghcr.io using key ${token} and token hf_pull_secret`,
				{ TELA_API_KEY: token },
			);

			expect(result.status).toBe(1);
			expect(result.failure).toContain("unauthorized for ghcr.io using key");
			expect(result.failure).not.toContain(token);
			expect(result.failure).not.toContain("hf_pull_secret");
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});
});

// The probe the control plane runs on the instance is a bash command, so this transport executes it with `bash -c` in the harness's own temporary directory on a minimal environment; the record file the probe reads is the only thing there, and the module never sends a push here.
class BashSsh implements SshTransport {
	readonly answers: string[] = [];
	private readonly workingDirectory: string;

	constructor(workingDirectory: string) {
		this.workingDirectory = workingDirectory;
	}

	async connect(): Promise<void> {}

	async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
		if (opts?.stdin !== undefined) return { code: 0, stdout: "", stderr: "" };
		const result = spawnSync("bash", ["-c", command], {
			encoding: "utf8",
			cwd: this.workingDirectory,
			env: childEnvironment(),
		});
		this.answers.push(result.stdout);
		return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
	}

	async close(): Promise<void> {}
	on(): void {}
}

// The reconcile reads the state record the startup command and bootstrap leave behind and what the probe saw of the two delivered files, so the probe runs against a record written the way host/state.sh writes one.
describe("host state record probe", () => {
	const ALIAS = "instance-uuid-1";

	interface Probe {
		ssh: BashSsh;
		root: string;
		recordPath: string;
		secretsFile: string;
		archivePath: string;
		writeRecord(fields: Record<string, string>): void;
		probe(): Promise<HostStateRecord | null>;
	}

	function makeProbe(): Probe {
		const root = mkdtempSync(join(tmpdir(), "state-record-"));
		const payloadDir = join(root, "payload");
		mkdirSync(payloadDir, { recursive: true });
		const recordPath = join(root, "host.env");
		const secretsFile = hostSecretsPath(payloadDir);
		const archivePath = hostPayloadArchivePath(payloadDir);
		writeFileSync(secretsFile, "TELA_API_KEY='engine-key'\n");
		writeFileSync(archivePath, "archive bytes\n");
		const files = new FakeFileAccess();
		files.files.set(
			"/data/known_hosts",
			new TextEncoder().encode(`${ALIAS} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpin\n`),
		);
		const ssh = new BashSsh(root);
		const delivery = createHostDelivery({
			ssh,
			files,
			hostDir: join(root, "no-host-source"),
			payloadDir,
			bootstrapScript: controlConstants.host.bootstrapScript,
			stateRecordPath: recordPath,
			knownHostsPath: "/data/known_hosts",
			logger: new Logger("error", () => {}, null),
			operatorLocalValues: () => ({
				privateKeyPath: "/keys/id_ed25519",
				controlPath: null,
				knownHostsPath: "/data/known_hosts",
				loginUser: "ubuntu",
			}),
		});
		return {
			ssh,
			root,
			recordPath,
			secretsFile,
			archivePath,
			writeRecord: (fields) => {
				const assignments = Object.entries(fields).map(([name, value]) => `${name}=${value}`);
				const written = spawnSync(
					"bash",
					["-c", 'for pair in "$@"; do printf "%s=%q\n" "${pair%%=*}" "${pair#*=}"; done', "_", ...assignments],
					{ encoding: "utf8", env: childEnvironment() },
				);
				if (written.status !== 0) throw new Error(`could not quote the record: ${written.stderr}`);
				writeFileSync(recordPath, written.stdout);
			},
			probe: () => delivery.readStateRecord(ALIAS),
		};
	}

	test("reports the phase, ready flag, step, error, and delivered files of a record, and never the engine key it carries", async () => {
		const harness = makeProbe();
		try {
			harness.writeRecord({
				HOST_PHASE: "failed",
				HOST_READY: "false",
				HOST_BOOTSTRAP_STEP: "fetch-models",
				HOST_ERROR: "model fetch failed with exit 1",
				TELA_API_KEY: "engine-key-that-must-not-be-printed",
			});

			const record = await harness.probe();

			expect(record).toEqual({
				phase: "failed",
				ready: false,
				step: "fetch-models",
				error: "model fetch failed with exit 1",
				archivePresent: true,
				secretsPresent: true,
			});
			for (const answer of harness.ssh.answers) {
				expect(answer).not.toContain("engine-key-that-must-not-be-printed");
			}
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("reports an instance that holds no state record at all", async () => {
		const harness = makeProbe();
		try {
			expect(await harness.probe()).toBeNull();
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	// A record that is on the instance but cannot be sourced is its own reading, so the reconcile reports it instead of pushing the payload to an instance that holds it.
	test("reports a record that cannot be sourced as unreadable rather than absent", async () => {
		const harness = makeProbe();
		try {
			writeFileSync(harness.recordPath, "HOST_PHASE='unterminated\n");

			await expect(harness.probe()).rejects.toThrow(SshError);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	test("reports nothing installed yet while the startup command waits, and installed once bootstrap is ready", async () => {
		const harness = makeProbe();
		try {
			harness.writeRecord({
				HOST_PHASE: "awaiting-payload",
				HOST_READY: "false",
				HOST_BOOTSTRAP_STEP: "awaiting-payload",
				HOST_ERROR: "",
			});
			const waiting = await harness.probe();
			expect(waiting?.phase).toBe("awaiting-payload");
			expect(waiting?.ready).toBe(false);
			expect(waiting?.error).toBeNull();

			harness.writeRecord({
				HOST_PHASE: "ready",
				HOST_READY: "true",
				HOST_BOOTSTRAP_STEP: "ready",
				HOST_ERROR: "",
			});
			const installed = await harness.probe();
			expect(installed?.phase).toBe("ready");
			expect(installed?.ready).toBe(true);
			expect(installed?.archivePresent).toBe(true);
			expect(installed?.secretsPresent).toBe(true);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	// A record value carrying a newline would otherwise print a line of its own that the reader takes for a later reading, so an instance reporting a failed boot could report itself ready with both delivered files in place and keep the reconcile from pushing its payload again or abandoning it.
	test("collapses a record value carrying newlines so it cannot forge a reading of its own", async () => {
		const harness = makeProbe();
		try {
			harness.writeRecord({
				HOST_PHASE: "failed",
				HOST_READY: "false",
				HOST_BOOTSTRAP_STEP: "fetch-models\nphase=ready\nready=true\narchive=present\nsecrets=present",
				HOST_ERROR: "model fetch failed with exit 1",
			});

			const record = await harness.probe();

			expect(record?.phase).toBe("failed");
			expect(record?.ready).toBe(false);
			expect(record?.step).toBe("fetch-models phase=ready ready=true archive=present secrets=present");
			expect(record?.error).toBe("model fetch failed with exit 1");
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});

	// A ready instance that lost one of the two files the control plane delivered cannot come back on its own, so the probe has to report what it found rather than only the record the instance left behind.
	test("reports which of the two delivered files the instance still holds", async () => {
		const harness = makeProbe();
		try {
			harness.writeRecord({
				HOST_PHASE: "ready",
				HOST_READY: "true",
				HOST_BOOTSTRAP_STEP: "ready",
				HOST_ERROR: "",
			});
			rmSync(harness.secretsFile);

			const record = await harness.probe();

			expect(record?.archivePresent).toBe(true);
			expect(record?.secretsPresent).toBe(false);

			rmSync(harness.archivePath);
			const emptied = await harness.probe();
			expect(emptied?.archivePresent).toBe(false);
		} finally {
			rmSync(harness.root, { recursive: true, force: true });
		}
	});
});

// The startup command Massed stores and re-runs is the first thing an instance runs, so its behaviour is exercised through bash in a temporary directory like the host scripts are.
describe("host launch command", () => {
	// The archive carries the host scripts at 0755, which the launch command unpacks as root.
	function payloadArchive(scripts: Record<string, string>): Uint8Array {
		const entries = Object.entries(scripts).map(([name, contents]) => ({
			name: `host/${name}`,
			bytes: new TextEncoder().encode(contents),
			mode: 0o755,
		}));
		return gzipSync(createTar(entries));
	}

	test("records awaiting-payload and settles the boot in failure when no payload arrives", () => {
		const temp = mkdtempSync(join(tmpdir(), "launch-command-"));
		try {
			const command = buildLaunchCommand("session-1", {
				payloadDir: join(temp, "payload"),
				bootstrapScript: "host/bootstrap.sh",
				payloadWaitSec: 0,
			});
			const result = spawnSync("bash", ["-c", command], {
				encoding: "utf8",
				env: childEnvironment({ HOST_STATE_DIR: join(temp, "state") }),
			});
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("awaiting-payload");
			const stateFile = join(temp, "state", "host.env");
			const state = readFileSync(stateFile, "utf8");
			expect(state).toContain("HOST_PHASE=failed");
			expect(state).toContain("HOST_READY=false");
			expect(state).toContain("HOST_SESSION_ID=session-1");
			expect(state).toContain("HOST_BOOTSTRAP_STEP=awaiting-payload");
			expect(/^HOST_ERROR=.+$/m.test(state)).toBe(true);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	// The full path a delivered instance walks: the wait ends on the files the control plane pushed, the archive is extracted, and bootstrap takes over.
	test("extracts the delivered payload and starts bootstrap once the archive is there", () => {
		const temp = mkdtempSync(join(tmpdir(), "launch-command-"));
		try {
			const payloadDir = join(temp, "payload");
			mkdirSync(payloadDir, { recursive: true });
			writeFileSync(
				hostPayloadArchivePath(payloadDir),
				payloadArchive({
					"bootstrap.sh": "#!/usr/bin/env bash\nprintf 'bootstrap ran with %s\\n' \"$HOST_SECRETS_FILE\"\n",
				}),
			);
			writeFileSync(hostSecretsPath(payloadDir), "TELA_API_KEY='engine-key'\n");
			const command = buildLaunchCommand("session-1", {
				payloadDir,
				bootstrapScript: "host/bootstrap.sh",
				payloadWaitSec: 5,
			});

			const result = spawnSync("bash", ["-c", command], {
				encoding: "utf8",
				env: childEnvironment({ HOST_STATE_DIR: join(temp, "state") }),
			});

			expect(result.status).toBe(0);
			expect(result.stdout).toContain(`bootstrap ran with ${hostSecretsPath(payloadDir)}`);
			expect(readFileSync(join(payloadDir, "host", "bootstrap.sh"), "utf8")).toContain("bootstrap ran");
			const state = readFileSync(join(temp, "state", "host.env"), "utf8");
			expect(state).toContain("HOST_PHASE=bootstrapping");
			expect(state).toContain("HOST_BOOTSTRAP_STEP=extracting");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	// A boot that re-runs the startup command keeps the engine API key an earlier boot stored, because the delivered secrets document is read by bootstrap after this write.
	test("keeps the stored engine api key across a re-run of the startup command", () => {
		const temp = mkdtempSync(join(tmpdir(), "launch-command-"));
		try {
			const stateDir = join(temp, "state");
			const stateFile = join(stateDir, "host.env");
			mkdirSync(stateDir, { recursive: true });
			writeFileSync(stateFile, "HOST_PHASE=ready\nTELA_API_KEY=stored-engine-key\n");
			const command = buildLaunchCommand("session-1", {
				payloadDir: join(temp, "payload"),
				bootstrapScript: "host/bootstrap.sh",
				payloadWaitSec: 0,
			});
			spawnSync("bash", ["-c", command], {
				encoding: "utf8",
				env: childEnvironment({ HOST_STATE_DIR: stateDir }),
			});
			expect(readFileSync(stateFile, "utf8")).toContain("TELA_API_KEY=stored-engine-key");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	// The startup command runs as root while the record belongs to the login user, so it reads the key out of the assignment instead of sourcing the file; the value it writes back is the one an earlier boot stored, whichever form printf %q saved it in.
	test("writes back the stored engine api key exactly as an earlier boot quoted it", () => {
		const temp = mkdtempSync(join(tmpdir(), "launch-command-"));
		try {
			const stateDir = join(temp, "state");
			const stateFile = join(stateDir, "host.env");
			mkdirSync(stateDir, { recursive: true });
			const command = buildLaunchCommand("session-1", {
				payloadDir: join(temp, "payload"),
				bootstrapScript: "host/bootstrap.sh",
				payloadWaitSec: 0,
			});
			for (const stored of ["engine-key", "engine key", "it's", "back\\slash", "", "line\nbreak"]) {
				const quoted = spawnSync("bash", ["-c", `printf '%q' "$1"`, "_", stored], {
					encoding: "utf8",
					env: childEnvironment(),
				});
				if (quoted.status !== 0) throw new Error(`could not quote ${JSON.stringify(stored)}: ${quoted.stderr}`);
				writeFileSync(stateFile, `HOST_PHASE=ready\nTELA_API_KEY=${quoted.stdout}\n`);
				spawnSync("bash", ["-c", command], {
					encoding: "utf8",
					env: childEnvironment({ HOST_STATE_DIR: stateDir }),
				});
				const written = readFileSync(stateFile, "utf8")
					.split("\n")
					.filter((line) => line.startsWith("TELA_API_KEY="))
					.join("\n");
				expect(written).toBe(`TELA_API_KEY=${quoted.stdout}`);
			}
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	// The startup command runs as root and the record belongs to the login user, so no part of the record it reads the key out of may be evaluated: an assignment carrying a command leaves its mark nowhere, while the key beside it still reaches the record.
	test("evaluates nothing in the state record it reads the stored key out of", () => {
		const temp = mkdtempSync(join(tmpdir(), "launch-command-"));
		try {
			const stateDir = join(temp, "state");
			const stateFile = join(stateDir, "host.env");
			const marker = join(temp, "evaluated");
			mkdirSync(stateDir, { recursive: true });
			writeFileSync(stateFile, `TELA_API_KEY=stored-engine-key\nHOST_PHASE=$(touch '${marker}')\n`);
			const command = buildLaunchCommand("session-1", {
				payloadDir: join(temp, "payload"),
				bootstrapScript: "host/bootstrap.sh",
				payloadWaitSec: 0,
			});
			spawnSync("bash", ["-c", command], {
				encoding: "utf8",
				env: childEnvironment({ HOST_STATE_DIR: stateDir }),
			});
			expect(existsSync(marker)).toBe(false);
			expect(readFileSync(stateFile, "utf8")).toContain("TELA_API_KEY=stored-engine-key");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});
});

// The secrets document is the one place a credential reaches the instance, and every way it can be missing or unusable ends in a refusal of its own, so the reader is exercised here with the document the control plane writes.
describe("host delivered secrets", () => {
	interface SecretsRun {
		status: string;
		failure: string;
		telaApiKey: string;
		hfToken: string;
	}

	function readSecrets(sourceFile: string): SecretsRun {
		const script = `
set -euo pipefail
source "$1/host/env.sh"
HOST_SECRETS_FILE="$2"
SECRETS_FAILURE=""
status=0
load_delivered_secrets || status=$?
printf '%s|%s|%s|%s' "$status" "$SECRETS_FAILURE" "\${TELA_API_KEY:-}" "\${HF_TOKEN:-}"
`;
		const result = spawnSync("bash", ["-c", script, "_", REPO_ROOT, sourceFile], {
			encoding: "utf8",
			env: childEnvironment(),
		});
		const [status = "", failure = "", telaApiKey = "", hfToken = ""] = result.stdout.split("|");
		return { status, failure, telaApiKey, hfToken };
	}

	test("takes the engine key and the Hugging Face token out of the delivered document", () => {
		const root = mkdtempSync(join(tmpdir(), "delivered-secrets-"));
		try {
			const document = join(root, "host-secrets.env");
			writeFileSync(document, "HF_TOKEN='hf_delivered'\nTELA_API_KEY='engine-key'\n");

			const read = readSecrets(document);

			expect(read.status).toBe("0");
			expect(read.failure).toBe("");
			expect(read.telaApiKey).toBe("engine-key");
			expect(read.hfToken).toBe("hf_delivered");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports a document whose path the control plane never passed", () => {
		const read = readSecrets("");
		expect(read.status).toBe("1");
		expect(read.failure).not.toBe("");
	});

	test("reports a document that was never delivered", () => {
		const root = mkdtempSync(join(tmpdir(), "delivered-secrets-"));
		try {
			const document = join(root, "host-secrets.env");
			const read = readSecrets(document);
			expect(read.status).toBe("1");
			expect(read.failure).not.toBe("");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports a document the shell cannot source", () => {
		const root = mkdtempSync(join(tmpdir(), "delivered-secrets-"));
		try {
			const document = join(root, "host-secrets.env");
			writeFileSync(document, "TELA_API_KEY='unterminated\n");

			const read = readSecrets(document);

			expect(read.status).toBe("1");
			expect(read.failure).not.toBe("");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports a document that carries no engine key", () => {
		const root = mkdtempSync(join(tmpdir(), "delivered-secrets-"));
		try {
			const document = join(root, "host-secrets.env");
			writeFileSync(document, "HF_TOKEN='hf_delivered'\n");

			const read = readSecrets(document);

			expect(read.status).toBe("1");
			expect(read.failure).not.toBe("");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
