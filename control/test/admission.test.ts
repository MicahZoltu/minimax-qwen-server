import { describe, expect, test } from "bun:test";
import {
	HostAdmission,
	SshHostStatusProvider,
	type GuardReport,
	type HostStatusProvider,
	type HostStatusReport,
} from "../src/queue/admission.ts";
import type { OperatorLocalValues } from "../src/redaction.ts";
import { SshError } from "../src/remote/ssh.ts";
import type { ExecResult, HostModelState, Job } from "../src/types.ts";

const OPERATOR_LOCAL_VALUES: OperatorLocalValues = {
	privateKeyPath: "/keys/id_ed25519",
	controlPath: null,
	knownHostsPath: "/etc/control/known_hosts",
	loginUser: "root",
};

function hostModel(overrides: Partial<HostModelState> = {}): HostModelState {
	return {
		name: "tela",
		container: "tela",
		port: 8765,
		running: true,
		health: "ok",
		vramUsedMb: 0,
		vramUsedGb: 0,
		...overrides,
	};
}

function makeJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "job-1",
		ownerUserId: 1,
		model: "tela",
		kind: "t2va",
		status: "queued",
		position: 0,
		params: {},
		remoteId: null,
		outputId: null,
		error: null,
		attempt: 0,
		submittedAt: "2026-01-01T00:00:00.000Z",
		admittedAt: null,
		startedAt: null,
		finishedAt: null,
		deletedAt: null,
		...overrides,
	};
}

function provider(guard: GuardReport, status: HostStatusReport): HostStatusProvider {
	return { guard: async () => guard, status: async () => status };
}

function readyReport(overrides: Partial<HostStatusReport> = {}): HostStatusReport {
	return {
		ready: true,
		guardOk: true,
		admit: true,
		models: [hostModel()],
		...overrides,
	};
}

// An admission that answers the guard command with this result, so a test drives the provider's exit-code mapping through the code path the queue uses.
function admissionOfGuardResult(
	result: ExecResult,
	values: OperatorLocalValues = OPERATOR_LOCAL_VALUES,
): HostAdmission {
	return new HostAdmission(
		new SshHostStatusProvider({
			transport: {
				exec: async (command: string): Promise<ExecResult> =>
					command.includes("--guard") ? result : { code: 0, stdout: "{}", stderr: "" },
			},
			statusScript: "status.sh",
			operatorLocalValues: () => values,
		}),
	);
}

// A host that answers the status script with this document and exit zero.
function statusOf(stdout: string): Promise<HostStatusReport> {
	const provider = new SshHostStatusProvider({
		transport: { exec: async (): Promise<ExecResult> => ({ code: 0, stdout, stderr: "" }) },
		statusScript: "status.sh",
		operatorLocalValues: () => OPERATOR_LOCAL_VALUES,
	});
	return provider.status();
}

describe("host admission", () => {
	test("admits when the guard passes and the model is healthy", async () => {
		const admission = new HostAdmission(
			provider({ ok: true, detail: "" }, readyReport()),
		);
		expect(await admission.admit(makeJob())).toEqual({ ok: true });
	});

	test("refuses on a hot GPU with the guard detail", async () => {
		const admission = new HostAdmission(
			provider(
				{ ok: false, reason: "vram", detail: "GPU 0 at 100352 MiB > 98304 MiB" },
				readyReport(),
			),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("vram");
			expect(result.detail).toContain("100352");
		}
	});

	test("reports a guard that could not read the GPU as a failed probe, not as hot vram", async () => {
		const admission = admissionOfGuardResult({
			code: 3,
			stdout: "",
			stderr: "WARN: GPU 0 memory usage unavailable; refusing work\n",
		});
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("gpu-probe-failed");
			expect(result.detail).toContain("memory usage unavailable");
		}
	});

	test("reports a dropped ssh connection as a failed status probe, not as hot vram", async () => {
		const admission = admissionOfGuardResult({
			code: 255,
			stdout: "",
			stderr: "ssh: connect to host 203.0.113.10 port 22: Connection timed out\n",
		});
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("status-probe-failed");
			expect(result.detail).toContain("Connection timed out");
		}
	});

	test("keeps the operator's local paths and login user out of the admission detail", async () => {
		const admission = admissionOfGuardResult({
			code: 255,
			stdout: "",
			stderr: "Load key \"/keys/id_ed25519\": invalid format.\nWarning: Identity file /var/lib/control/secrets/ssh_key not accessible: No such file or directory.\nroot@203.0.113.10: Permission denied (publickey).\n",
		});
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("status-probe-failed");
			expect(result.detail).toContain("Load key \"<private key path>\": invalid format.");
			expect(result.detail).toContain("Identity file <path> not accessible");
			expect(result.detail).toContain("<login user>@203.0.113.10: Permission denied (publickey).");
			expect(result.detail).not.toContain("/keys/id_ed25519");
			expect(result.detail).not.toContain("/var/lib/control");
			expect(result.detail).not.toContain("root@");
		}
	});

	// The guard detail reaches the admission event every signed-in member reads, so secret-shaped text a host writes into its stderr is redacted there rather than only in the log.
	test("redacts a secret-shaped value the guard writes to stderr", async () => {
		const admission = admissionOfGuardResult({
			code: 3,
			stdout: "",
			stderr: "WARN: engine refused TELA_API_KEY='leaked-engine-key'\n",
		});
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("gpu-probe-failed");
			expect(result.detail).toContain("[redacted]");
			expect(result.detail).not.toContain("leaked-engine-key");
		}
	});

	test("caps the guard stderr excerpt after scrubbing it", async () => {
		const longStderr = `${"WARN: guard output line. ".repeat(40)}END-MARKER`;
		const admission = admissionOfGuardResult({ code: 3, stdout: "", stderr: longStderr });
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("gpu-probe-failed");
			expect(result.detail).toContain("WARN: guard output line.");
			expect(result.detail).not.toContain("END-MARKER");
			expect(result.detail.length).toBeLessThanOrEqual(303);
		}
	});

	test("scrubs a login user that ends exactly at the stderr excerpt cap", async () => {
		const loginUser = "tela-operator-01";
		// The login user's last character is the three-hundredth and the line carries on past it, where a marker appended before the scrub would leave the value followed by a dot and out of the exact-value match; the filler is not whitespace, which the excerpt collapses before it counts characters, and the colon after it is not a token character, so the name stands as its own token for the scrub instead of inside a longer word it would not match.
		const prefix = `WARN: ${"x".repeat(300 - 6 - loginUser.length - 1)}:`;
		const admission = admissionOfGuardResult(
			{ code: 3, stdout: "", stderr: `${prefix}${loginUser} Permission denied (publickey).` },
			{ ...OPERATOR_LOCAL_VALUES, loginUser },
		);

		const result = await admission.admit(makeJob());

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.detail).toContain("<login user>");
			expect(result.detail).not.toContain(loginUser);
			expect(result.detail.endsWith("...")).toBe(true);
		}
	});

	test("scrubs a login user the stderr excerpt cap would cut in half", async () => {
		const loginUser = "tela-operator-01";
		// The user straddles the cap, so a cap and marker applied before the scrub would leave a prefix of the name that matches no configured value and no path.
		// The assertion is on the name's own letters rather than on a longer fragment, because a cap that lands inside the name leaves a prefix of it that ends before any punctuation.
		const prefix = `WARN: ${"x".repeat(300 - 6 - 5)} `;
		const admission = admissionOfGuardResult(
			{ code: 3, stdout: "", stderr: `${prefix}${loginUser} Permission denied (publickey).` },
			{ ...OPERATOR_LOCAL_VALUES, loginUser },
		);

		const result = await admission.admit(makeJob());

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.detail.length).toBeLessThanOrEqual(303);
			expect(result.detail.endsWith("...")).toBe(true);
			expect(result.detail).not.toContain("tela");
		}
	});

	test("reports a timed-out guard command as a failed status probe, not as hot vram", async () => {
		const admission = admissionOfGuardResult({ code: 124, stdout: "", stderr: "" });
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("status-probe-failed");
	});

	test("refuses when the host is not ready", async () => {
		const admission = new HostAdmission(
			provider({ ok: true, detail: "" }, readyReport({ ready: false })),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("instance-down");
	});

	test("refuses as vram when the guard passed but the host status reports not admitting", async () => {
		const admission = new HostAdmission(
			provider({ ok: true, detail: "" }, readyReport({ guardOk: false, admit: false })),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("vram");
	});

	test("refuses as model-down when the host status carries no entry for the model", async () => {
		const admission = new HostAdmission(
			provider({ ok: true, detail: "" }, readyReport({ models: [] })),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("model-down");
	});

	test("refuses when the target model health is not ok", async () => {
		const admission = new HostAdmission(
			provider(
				{ ok: true, detail: "" },
				readyReport({ models: [hostModel({ health: "starting" })] }),
			),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("model-down");
	});

	test("refuses instance-down when the provider throws an ssh error", async () => {
		const admission = new HostAdmission({
			guard: async () => {
				throw new SshError("ssh connection refused");
			},
			status: async () => readyReport(),
		});
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("instance-down");
			expect(result.detail).toContain("refused");
		}
	});

	test("propagates a non-ssh programming error", async () => {
		const admission = new HostAdmission({
			guard: async () => {
				throw new TypeError("provider bug");
			},
			status: async () => readyReport(),
		});
		await expect(admission.admit(makeJob())).rejects.toThrow("provider bug");
	});
});

describe("ssh host status provider", () => {
	test("guard returns ok on exit zero and detail on non-zero", async () => {
		const calls: string[] = [];
		const transport = {
			exec: async (command: string): Promise<ExecResult> => {
				calls.push(command);
				return { code: 1, stdout: "", stderr: "WARN: hot\n" };
			},
		};
		const provider = new SshHostStatusProvider({
			transport,
			statusScript: "/host/status.sh",
			operatorLocalValues: () => OPERATOR_LOCAL_VALUES,
		});
		expect(await provider.guard()).toEqual({ ok: false, reason: "vram", detail: "WARN: hot" });
		expect(calls).toEqual(["bash '/host/status.sh' '--guard'"]);
	});

	test("status parses the host status JSON", async () => {
		const transport = {
			exec: async (): Promise<ExecResult> => ({
				code: 0,
				stdout: JSON.stringify({
					host: { bootstrap_step: "ready", ready: true, queue: { guard_ok: true, admit: true } },
					models: [
						{ name: "tela", running: true, health: "ok", vram_used_mb: 81920 },
					],
				}),
				stderr: "",
			}),
		};
		const provider = new SshHostStatusProvider({
			transport,
			statusScript: "status.sh",
			operatorLocalValues: () => OPERATOR_LOCAL_VALUES,
		});
		const status = await provider.status();
		expect(status.ready).toBe(true);
		expect(status.admit).toBe(true);
		expect(status.models).toEqual([hostModel({ port: 0, vramUsedMb: 81920 })]);
	});

	test("status tolerates missing fields", async () => {
		expect(await statusOf("{}")).toEqual({ ready: false, guardOk: false, admit: false, models: [] });
	});

	test("status rejects malformed JSON instead of reading an empty report", async () => {
		await expect(statusOf("<not json>")).rejects.toThrow(/not valid JSON/);
	});

	test("status reports a malformed document as an ssh failure the queue layer classifies", async () => {
		await expect(statusOf("<not json>")).rejects.toThrow(SshError);
	});

	test("status ignores wrongly typed fields", async () => {
		const status = await statusOf(JSON.stringify({ host: { ready: "yes", queue: 5 }, models: [null, { name: 7 }] }));
		expect(status.ready).toBe(false);
		expect(status.admit).toBe(false);
		expect(status.models).toEqual([]);
	});

	test("reads the status script path from a provider", async () => {
		const calls: string[] = [];
		const transport = {
			exec: async (command: string): Promise<ExecResult> => {
				calls.push(command);
				return { code: 0, stdout: "{}", stderr: "" };
			},
		};
		let script = "/host/status.sh";
		const provider = new SshHostStatusProvider({
			transport,
			statusScript: () => script,
			operatorLocalValues: () => OPERATOR_LOCAL_VALUES,
		});
		await provider.guard();
		script = "/opt/tela-control/host/status.sh";
		await provider.guard();
		expect(calls).toEqual(["bash '/host/status.sh' '--guard'", "bash '/opt/tela-control/host/status.sh' '--guard'"]);
	});
});
