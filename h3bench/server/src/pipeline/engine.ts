import { join } from "node:path";
import type { Paths } from "../config.ts";
import type { BenchmarkEngineLike, CaseServiceLike } from "../context.ts";
import { nowIso, type Store } from "../db.ts";
import { errorMessage } from "../logger.ts";
import type { SseHub } from "../sse.ts";
import type {
	Arm,
	BenchmarkRequest,
	BenchmarkSelection,
	Case,
	CaseManifest,
	CasesOverrides,
	Partition,
	RunStatus,
	Settings,
} from "../types.ts";
import { CancelledError, type JobHandle, type JobManager } from "./jobs.ts";
import { MetricsCollector, parseGpuIds, type MetricsCollectorLike } from "./metrics.ts";
import { assertPrerequisites } from "./provision.ts";
import { buildRequest, runSeed } from "./request.ts";
import { DockerSglangController, type SglangController, type SglangLaunchSpecWithArm } from "./sglang.ts";

export interface EngineDeps {
	paths: Paths;
	store: Store;
	settings: Settings;
	arms: Arm[];
	overrides: CasesOverrides;
	sse: SseHub;
	jobs: JobManager;
	cases: CaseServiceLike | null;
	sglang?: SglangController;
	metrics?: MetricsCollectorLike;
	controllerFactory?: (arm: Arm, partition: Partition) => SglangController;
}

interface ResolvedSelection {
	selectedArms: Arm[];
	selectedCases: Case[];
	runs: number;
	force: boolean;
}

const PARTITIONS: Partition[] = ["fl2va", "ref2va"];

export class BenchmarkEngine implements BenchmarkEngineLike {
	private readonly paths: Paths;
	private readonly store: Store;
	private readonly settings: Settings;
	private readonly arms: Arm[];
	private readonly sse: SseHub;
	private readonly cases: CaseServiceLike | null;
	private readonly sglang: SglangController;
	private readonly metrics: MetricsCollectorLike;
	private readonly controllerFactory: ((arm: Arm, partition: Partition) => SglangController) | null;
	private stopping = false;
	private passAbort: AbortController | null = null;
	private active: { controller: SglangController; armId: string; partition: Partition } | null = null;
	private totalRuns = 0;
	private doneRuns = 0;

	constructor(deps: EngineDeps) {
		this.paths = deps.paths;
		this.store = deps.store;
		this.settings = deps.settings;
		this.arms = deps.arms;
		this.sse = deps.sse;
		this.cases = deps.cases;
		this.sglang = deps.sglang ?? new DockerSglangController({ settings: deps.settings, paths: deps.paths });
		this.metrics =
			deps.metrics ??
			new MetricsCollector({ intervalMs: deps.settings.benchmark.vramSampleMs, gpuIds: parseGpuIds(deps.settings.gpus.h3) });
		this.controllerFactory = deps.controllerFactory ?? null;
	}

	async run(selection: BenchmarkSelection, h: JobHandle): Promise<void> {
		this.stopping = false;
		const manifest = this.requireManifest();
		const resolved = this.resolveSelection(selection, manifest.cases);
		await assertPrerequisites(this.paths, resolved.selectedArms);
		this.totalRuns = resolved.selectedArms.length * resolved.selectedCases.length * resolved.runs;
		this.doneRuns = 0;
		h.progress({ current: 0, total: this.totalRuns, step: null });
		h.log(
			"stdout",
			`benchmark start: ${resolved.selectedArms.length} arm(s), ${resolved.selectedCases.length} case(s), ${resolved.runs} run(s)`,
		);
		for (const arm of resolved.selectedArms) {
			for (const partition of PARTITIONS) {
				const cases = resolved.selectedCases.filter((entry) => entry.partition === partition);
				if (cases.length === 0) continue;
				this.checkpoint(h);
				await this.runPass(arm, partition, cases, resolved.runs, resolved.force, h);
			}
		}
	}

	async resume(h: JobHandle): Promise<void> {
		await this.run({}, h);
	}

	stop(): void {
		this.stopping = true;
		this.passAbort?.abort();
		const active = this.active;
		if (active !== null) void this.safeStop(active.controller, active.armId, active.partition);
	}

	private async runPass(arm: Arm, partition: Partition, cases: Case[], runs: number, force: boolean, h: JobHandle): Promise<void> {
		if (!force && this.allRunsCompleted(arm, cases, runs)) {
			this.doneRuns += cases.length * runs;
			this.reportProgress(h, `${arm.id}/${partition} · already complete`);
			h.log("stdout", `${arm.id}/${partition}: all selected runs are already completed; skipping`);
			return;
		}
		const port = this.settings.sglang.ports[partition];
		const controller = this.controllerFactory === null ? this.sglang : this.controllerFactory(arm, partition);
		const spec: SglangLaunchSpecWithArm = {
			armId: arm.id,
			partition,
			port,
			modelVariant: partition,
			quantization: arm.quantization,
			textEncoderFp8: arm.textEncoderFp8,
			lora: arm.lora === null ? null : arm.lora[partition],
			arm,
		};
		const abort = new AbortController();
		this.passAbort = abort;
		this.active = { controller, armId: arm.id, partition };
		const startedAt = performance.now();
		let loadMs: number;
		try {
			h.log("stdout", `${arm.id}/${partition}: launching SGLang on port ${port}`);
			this.reportLoading(h, `${arm.id}/${partition}: starting container`);
			await controller.launch(spec);
			if (this.stopping) throw new CancelledError();
			h.log("stdout", `${arm.id}/${partition}: waiting for health (model load can take minutes)`);
			await controller.waitHealthy(port, abort.signal, (elapsedMs) => {
				this.reportLoading(h, `${arm.id}/${partition}: loading model (${Math.round(elapsedMs / 1000)}s)`);
			});
			loadMs = Math.round(performance.now() - startedAt);
		} catch (err) {
			await this.safeStop(controller, arm.id, partition);
			this.active = null;
			this.passAbort = null;
			if (err instanceof CancelledError || this.stopping) throw new CancelledError();
			throw new Error(`failed to start ${arm.id}/${partition}: ${errorMessage(err)}`);
		}
		h.log("stdout", `${arm.id}/${partition} healthy in ${loadMs}ms`);
		try {
			for (const entry of cases) {
				for (let runIndex = 0; runIndex < runs; runIndex++) {
					this.checkpoint(h);
					this.reportProgress(h, `${arm.id}/${partition} · ${entry.id} (run ${runIndex + 1}/${runs})`);
					await this.runOne(controller, port, arm, entry, runIndex, loadMs, force, h);
					this.doneRuns += 1;
					this.reportProgress(h, `${arm.id}/${partition} · ${entry.id} complete`);
				}
			}
		} finally {
			await this.safeStop(controller, arm.id, partition);
			this.active = null;
			this.passAbort = null;
		}
	}

	private allRunsCompleted(arm: Arm, cases: Case[], runs: number): boolean {
		for (const entry of cases) {
			for (let runIndex = 0; runIndex < runs; runIndex++) {
				const existing = this.store.findRun(arm.id, entry.id, runIndex);
				if (existing === null || existing.status !== "completed") return false;
			}
		}
		return true;
	}

	private async runOne(
		controller: SglangController,
		port: number,
		arm: Arm,
		entry: Case,
		runIndex: number,
		loadMs: number,
		force: boolean,
		h: JobHandle,
	): Promise<void> {
		const existing = this.store.findRun(arm.id, entry.id, runIndex);
		if (existing !== null && existing.status === "completed" && !force) return;
		const seed = runSeed(this.settings, runIndex);
		let runId: number;
		if (existing === null) {
			runId = this.store.createRun({
				armId: arm.id,
				caseId: entry.id,
				partition: entry.partition,
				runIndex,
				seed,
				status: "running",
				durationMs: null,
				vramPeakMb: null,
				loadMs,
				outputPath: null,
				error: null,
				startedAt: nowIso(),
				finishedAt: null,
			});
		} else {
			runId = existing.id;
			this.store.updateRun(runId, {
				status: "running",
				seed,
				loadMs,
				outputPath: null,
				error: null,
				startedAt: nowIso(),
				finishedAt: null,
			});
		}
		this.emitRun(runId, arm.id, entry.id, entry.partition, runIndex, "running", null);
		this.metrics.start();
		let durationMs: number | null = null;
		try {
			this.checkpoint(h);
			const request: BenchmarkRequest = buildRequest(entry, arm, seed);
			const submitStart = performance.now();
			const id = await controller.submit(port, request);
			const result = await this.pollUntilDone(controller, port, id, h);
			if (result.status !== "completed") throw new Error(result.error ?? `request ${id} ended with status ${result.status}`);
			const dest = join(this.paths.outputs, arm.id, entry.id, `run-${runIndex}.mp4`);
			await controller.fetchContent(port, id, dest);
			durationMs = Math.round(performance.now() - submitStart);
			this.store.updateRun(runId, {
				status: "completed",
				durationMs,
				vramPeakMb: await this.metrics.stop(),
				loadMs,
				outputPath: dest,
				error: null,
				finishedAt: nowIso(),
			});
			this.emitRun(runId, arm.id, entry.id, entry.partition, runIndex, "completed", durationMs);
		} catch (err) {
			const vramPeakMb = await this.metrics.stop();
			if (err instanceof CancelledError || this.stopping) {
				this.store.updateRun(runId, {
					status: "cancelled",
					durationMs,
					vramPeakMb,
					loadMs,
					outputPath: null,
					error: null,
					finishedAt: nowIso(),
				});
				this.emitRun(runId, arm.id, entry.id, entry.partition, runIndex, "cancelled", durationMs);
				throw new CancelledError();
			}
			const message = errorMessage(err);
			this.store.updateRun(runId, {
				status: "failed",
				durationMs,
				vramPeakMb,
				loadMs,
				outputPath: null,
				error: message,
				finishedAt: nowIso(),
			});
			this.emitRun(runId, arm.id, entry.id, entry.partition, runIndex, "failed", durationMs);
			h.log("stderr", `run failed ${arm.id}/${entry.id}#${runIndex}: ${message}`);
		} finally {
			await this.metrics.stop();
		}
	}

	private async pollUntilDone(
		controller: SglangController,
		port: number,
		id: string,
		h: JobHandle,
	): Promise<{ status: string; error?: string }> {
		const deadline = Date.now() + this.settings.sglang.requestTimeoutSec * 1000;
		for (;;) {
			this.checkpoint(h);
			const result = await controller.poll(port, id);
			if (result.status === "completed" || result.status === "failed") return result;
			if (Date.now() >= deadline) {
				throw new Error(`request ${id} timed out after ${this.settings.sglang.requestTimeoutSec}s`);
			}
			await Bun.sleep(2000);
		}
	}

	private checkpoint(h: JobHandle): void {
		h.throwIfCancelled();
		if (this.stopping) throw new CancelledError();
	}

	private reportProgress(h: JobHandle, step: string): void {
		h.progress({ current: this.doneRuns, total: this.totalRuns, step });
	}

	private reportLoading(h: JobHandle, step: string): void {
		h.progress({ current: this.doneRuns, total: null, step });
	}

	private requireManifest(): CaseManifest {
		if (this.cases === null) throw new Error("case service is unavailable");
		return this.cases.manifest();
	}

	private resolveSelection(selection: BenchmarkSelection, allCases: Case[]): ResolvedSelection {
		const armById = new Map(this.arms.map((arm) => [arm.id, arm]));
		const requestedArms =
			selection.arms !== undefined && selection.arms.length > 0 ? selection.arms : this.arms.map((arm) => arm.id);
		const selectedArms = requestedArms.map((id) => {
			const arm = armById.get(id);
			if (arm === undefined) throw new Error(`unknown arm: ${id}`);
			return arm;
		});
		const caseById = new Map(allCases.map((entry) => [entry.id, entry]));
		let selectedCases: Case[];
		if (selection.cases !== undefined && selection.cases.length > 0) {
			selectedCases = selection.cases.map((id) => {
				const entry = caseById.get(id);
				if (entry === undefined) throw new Error(`unknown case: ${id}`);
				return entry;
			});
		} else {
			selectedCases = [...allCases];
		}
		const runs = selection.runs ?? this.settings.benchmark.runsPerCase;
		if (!Number.isInteger(runs) || runs < 1) throw new Error(`invalid run count: ${runs}`);
		return { selectedArms, selectedCases, runs, force: selection.force === true };
	}

	private async safeStop(controller: SglangController, armId: string, partition: Partition): Promise<void> {
		try {
			await controller.stop(armId, partition);
		} catch {
		}
	}

	private emitRun(
		runId: number,
		armId: string,
		caseId: string,
		partition: Partition,
		runIndex: number,
		status: RunStatus,
		durationMs: number | null,
	): void {
		this.sse.emit({ type: "run", runId, armId, caseId, partition, runIndex, status, durationMs });
	}
}
