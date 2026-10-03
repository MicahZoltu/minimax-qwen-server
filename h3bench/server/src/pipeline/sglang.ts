import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Paths } from "../config.ts";
import type { Arm, BenchmarkRequest, Partition, Settings, SglangLaunchSpec } from "../types.ts";
import { CancelledError } from "./jobs.ts";
import { buildSglangArgs } from "./request.ts";

export interface SglangLaunchSpecWithArm extends SglangLaunchSpec {
	arm?: Arm;
}

export interface SglangController {
	launch(spec: SglangLaunchSpecWithArm): Promise<void>;
	waitHealthy(port: number, signal?: AbortSignal): Promise<void>;
	submit(port: number, body: BenchmarkRequest): Promise<string>;
	poll(port: number, id: string): Promise<{ status: string; error?: string }>;
	fetchContent(port: number, id: string, destPath: string): Promise<number>;
	stop(armId: string, partition: Partition): Promise<void>;
}

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type CommandRunner = (argv: string[]) => Promise<CommandResult>;

export type BaseUrl = (port: number) => string;

export interface DockerSglangControllerDeps {
	settings: Settings;
	paths: Paths;
	image?: string;
	run?: CommandRunner;
	baseUrl?: BaseUrl;
}

interface WireCondition {
	type: string;
	uri: string;
	role: string;
	frame_index?: number;
	start_time_seconds?: number;
}

async function spawnRun(argv: string[]): Promise<CommandResult> {
	const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	return { code, stdout, stderr };
}

function containerPrefix(): string {
	const value = process.env.H3BENCH_CONTAINER_PREFIX;
	return value !== undefined && value.trim().length > 0 ? value.trim() : "h3bench";
}

function wireRequest(body: BenchmarkRequest): Record<string, unknown> {
	return {
		...body,
		conditions: body.conditions.map((condition) => {
			const wire: WireCondition = { type: condition.type, uri: condition.uri, role: condition.role };
			if (condition.frameIndex !== undefined) wire.frame_index = condition.frameIndex;
			if (condition.startTimeSeconds !== undefined) wire.start_time_seconds = condition.startTimeSeconds;
			return wire;
		}),
	};
}

export class DockerSglangController implements SglangController {
	private readonly settings: Settings;
	private readonly paths: Paths;
	private readonly image: string;
	private readonly run: CommandRunner;
	private readonly baseUrl: BaseUrl;

	constructor(deps: DockerSglangControllerDeps) {
		this.settings = deps.settings;
		this.paths = deps.paths;
		this.image = deps.image ?? deps.settings.sglang.image;
		this.run = deps.run ?? spawnRun;
		this.baseUrl = deps.baseUrl ?? ((port) => `http://127.0.0.1:${port}`);
	}

	private name(armId: string, partition: Partition): string {
		return `${containerPrefix()}-${armId}-${partition}`;
	}

	async launch(spec: SglangLaunchSpecWithArm): Promise<void> {
		const arm = spec.arm;
		if (arm === undefined) {
			throw new Error(`launch spec for ${spec.armId}/${spec.partition} is missing its arm`);
		}
		const name = this.name(spec.armId, spec.partition);
		await this.run(["docker", "rm", "-f", name]);
		const argv = [
			"docker",
			"run",
			"-d",
			"--name",
			name,
			"--restart",
			"no",
			"--gpus",
			`device=${this.settings.gpus.h3}`,
			"--ipc=host",
			"--shm-size=32g",
			"-p",
			`${spec.port}:${spec.port}`,
			"-e",
			"HF_HOME=/hf",
			"-e",
			"PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True",
			"-v",
			`${this.paths.models}:/models:ro`,
			"-v",
			`${this.paths.media}:${this.settings.sglang.mediaMount}:ro`,
			"-v",
			`${this.paths.outputs}:/outputs`,
			this.image,
			...buildSglangArgs(spec, arm, this.settings),
		];
		const result = await this.run(argv);
		if (result.code !== 0) {
			throw new Error(`docker run failed for ${name} (exit ${result.code}): ${result.stderr.trim()}`);
		}
	}

	private requestSignal(): AbortSignal {
		return AbortSignal.timeout(this.settings.sglang.requestTimeoutSec * 1000);
	}

	private healthAttemptSignal(signal: AbortSignal | undefined, remainingMs: number): AbortSignal {
		const bounded = Math.max(1, Math.min(remainingMs, this.settings.sglang.requestTimeoutSec * 1000));
		const timeout = AbortSignal.timeout(bounded);
		return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
	}

	async waitHealthy(port: number, signal?: AbortSignal): Promise<void> {
		const deadline = Date.now() + this.settings.sglang.healthTimeoutSec * 1000;
		const url = `${this.baseUrl(port)}/health`;
		for (;;) {
			if (signal?.aborted) throw new CancelledError();
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error(`sglang on port ${port} did not become healthy within ${this.settings.sglang.healthTimeoutSec}s`);
			}
			try {
				const res = await fetch(url, { signal: this.healthAttemptSignal(signal, remaining) });
				if (res.ok) {
					await res.body?.cancel();
					return;
				}
				await res.body?.cancel();
			} catch {
				if (signal?.aborted) throw new CancelledError();
			}
			if (Date.now() >= deadline) {
				throw new Error(`sglang on port ${port} did not become healthy within ${this.settings.sglang.healthTimeoutSec}s`);
			}
			await Bun.sleep(Math.max(0, Math.min(2000, deadline - Date.now())));
		}
	}

	async submit(port: number, body: BenchmarkRequest): Promise<string> {
		const res = await fetch(`${this.baseUrl(port)}/v1/videos`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(wireRequest(body)),
			signal: this.requestSignal(),
		});
		if (!res.ok) {
			throw new Error(`submit failed (${res.status}): ${await res.text()}`);
		}
		const data = (await res.json()) as { id?: unknown };
		if (typeof data.id !== "string" || data.id.length === 0) {
			throw new Error("submit response is missing an id");
		}
		return data.id;
	}

	async poll(port: number, id: string): Promise<{ status: string; error?: string }> {
		const res = await fetch(`${this.baseUrl(port)}/v1/videos/${encodeURIComponent(id)}`, { signal: this.requestSignal() });
		if (!res.ok) {
			throw new Error(`poll failed for ${id} (${res.status})`);
		}
		const data = (await res.json()) as { status?: unknown; error?: unknown };
		const result: { status: string; error?: string } = { status: typeof data.status === "string" ? data.status : "unknown" };
		if (typeof data.error === "string") result.error = data.error;
		return result;
	}

	async fetchContent(port: number, id: string, destPath: string): Promise<number> {
		const res = await fetch(`${this.baseUrl(port)}/v1/videos/${encodeURIComponent(id)}/content`, {
			signal: this.requestSignal(),
		});
		if (!res.ok) {
			throw new Error(`content fetch failed for ${id} (${res.status})`);
		}
		await mkdir(dirname(destPath), { recursive: true });
		return await Bun.write(destPath, res);
	}

	async stop(armId: string, partition: Partition): Promise<void> {
		await this.run(["docker", "rm", "-f", this.name(armId, partition)]);
	}
}
