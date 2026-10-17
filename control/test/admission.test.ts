import { describe, expect, test } from "bun:test";
import {
	HostAdmission,
	SshHostStatusProvider,
	parseHostStatus,
	type GuardReport,
	type HostStatusProvider,
	type HostStatusReport,
} from "../src/queue/admission.ts";
import { SshError } from "../src/remote/ssh.ts";
import type { ExecResult, Job } from "../src/types.ts";

function makeJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "job-1",
		ownerUserId: 1,
		model: "h3",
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
		models: [
			{ name: "h3", running: true, health: "ok" },
			{ name: "qwen-image", running: true, health: "ok" },
			{ name: "comfy", running: true, health: "ok" },
		],
		...overrides,
	};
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
			provider({ ok: false, detail: "GPU 0 at 100352 MiB > 98304 MiB" }, readyReport()),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("vram");
			expect(result.detail).toContain("100352");
		}
	});

	test("refuses when the host is not ready", async () => {
		const admission = new HostAdmission(
			provider({ ok: true, detail: "" }, readyReport({ ready: false })),
		);
		const result = await admission.admit(makeJob());
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("instance-down");
	});

	test("refuses when the target model health is not ok", async () => {
		const admission = new HostAdmission(
			provider(
				{ ok: true, detail: "" },
				readyReport({
					models: [{ name: "h3", running: true, health: "starting" }],
				}),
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
		const provider = new SshHostStatusProvider({ transport, statusScript: "/host/status.sh" });
		expect(await provider.guard()).toEqual({ ok: false, detail: "WARN: hot" });
		expect(calls).toEqual(["'/host/status.sh' --guard"]);
	});

	test("status parses the host status JSON", async () => {
		const transport = {
			exec: async (): Promise<ExecResult> => ({
				code: 0,
				stdout: JSON.stringify({
					host: { ready: true, queue: { guard_ok: true, admit: true } },
					models: [
						{ name: "h3", running: true, health: "ok", vram_used_mb: 81920 },
						{ name: "qwen-image", running: true, health: "starting" },
					],
				}),
				stderr: "",
			}),
		};
		const provider = new SshHostStatusProvider({ transport, statusScript: "status.sh" });
		const status = await provider.status();
		expect(status.ready).toBe(true);
		expect(status.admit).toBe(true);
		expect(status.models).toEqual([
			{ name: "h3", running: true, health: "ok" },
			{ name: "qwen-image", running: true, health: "starting" },
		]);
	});

	test("parseHostStatus tolerates missing fields", () => {
		const status = parseHostStatus("{}");
		expect(status).toEqual({ ready: false, guardOk: false, admit: false, models: [] });
	});

	test("parseHostStatus rejects malformed JSON instead of reading an empty report", () => {
		expect(() => parseHostStatus("<not json>")).toThrow(/not valid JSON/);
	});

	test("parseHostStatus ignores wrongly typed fields", () => {
		const status = parseHostStatus(
			JSON.stringify({ host: { ready: "yes", queue: 5 }, models: [null, { name: 7 }] }),
		);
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
		const provider = new SshHostStatusProvider({ transport, statusScript: () => script });
		await provider.guard();
		script = "/opt/massed/host/status.sh";
		await provider.guard();
		expect(calls).toEqual(["'/host/status.sh' --guard", "'/opt/massed/host/status.sh' --guard"]);
	});
});
