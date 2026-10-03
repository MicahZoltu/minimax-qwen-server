import type { Run, RunSummary } from "../types.ts";

export interface GpuSample {
	index: number;
	usedMb: number;
}

export interface MetricsCollectorLike {
	start(): void;
	stop(): Promise<number>;
	peakMb(): number;
}

export interface MetricsCollectorOptions {
	sample?: () => Promise<GpuSample[]>;
	intervalMs: number;
	gpuIds: number[];
}

export function parseGpuIds(csv: string): number[] {
	const ids: number[] = [];
	for (const part of csv.split(",")) {
		const trimmed = part.trim();
		if (trimmed.length === 0) continue;
		const value = Number(trimmed);
		if (Number.isInteger(value) && value >= 0) ids.push(value);
	}
	return ids;
}

function parseSmiOutput(stdout: string): GpuSample[] {
	const samples: GpuSample[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (line.length === 0) continue;
		const [indexPart, usedPart] = line.split(",");
		const index = Number((indexPart ?? "").trim());
		const usedMb = Number((usedPart ?? "").trim());
		if (Number.isInteger(index) && Number.isFinite(usedMb)) samples.push({ index, usedMb });
	}
	return samples;
}

async function nvidiaSmiSample(): Promise<GpuSample[]> {
	const proc = Bun.spawn(["nvidia-smi", "--query-gpu=index,memory.used", "--format=csv,noheader,nounits"], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) return [];
	return parseSmiOutput(stdout);
}

export class MetricsCollector implements MetricsCollectorLike {
	private readonly sample: () => Promise<GpuSample[]>;
	private readonly intervalMs: number;
	private readonly gpuIds: Set<number>;
	private timer: ReturnType<typeof setInterval> | null = null;
	private peak = 0;
	private inflight: Promise<void> | null = null;

	constructor(options: MetricsCollectorOptions) {
		this.sample = options.sample ?? nvidiaSmiSample;
		this.intervalMs = options.intervalMs;
		this.gpuIds = new Set(options.gpuIds);
	}

	start(): void {
		this.peak = 0;
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = setInterval(() => void this.schedule(), this.intervalMs);
		void this.schedule();
	}

	async stop(): Promise<number> {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		const inflight = this.inflight;
		if (inflight !== null) await inflight;
		return this.peak;
	}

	peakMb(): number {
		return this.peak;
	}

	private schedule(): Promise<void> {
		if (this.inflight !== null) return this.inflight;
		const promise = this.tick().finally(() => {
			if (this.inflight === promise) this.inflight = null;
		});
		this.inflight = promise;
		return promise;
	}

	private async tick(): Promise<void> {
		try {
			const samples = await this.sample();
			for (const sample of samples) {
				if (this.gpuIds.has(sample.index) && sample.usedMb > this.peak) this.peak = sample.usedMb;
			}
		} catch {
		}
	}
}

function median(sorted: number[]): number | null {
	if (sorted.length === 0) return null;
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle] as number;
	return ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

export function aggregate(runs: Run[]): RunSummary[] {
	const groups = new Map<string, Run[]>();
	for (const run of runs) {
		const key = `${run.armId}\u0000${run.caseId}\u0000${run.partition}`;
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [run]);
		else group.push(run);
	}
	const summaries: RunSummary[] = [];
	for (const group of groups.values()) {
		const first = group[0] as Run;
		const completed = group.filter((run) => run.status === "completed");
		const failed = group.filter((run) => run.status === "failed");
		const durations = completed
			.map((run) => run.durationMs)
			.filter((value): value is number => value !== null)
			.sort((a, b) => a - b);
		const peaks = completed.map((run) => run.vramPeakMb).filter((value): value is number => value !== null);
		summaries.push({
			armId: first.armId,
			caseId: first.caseId,
			partition: first.partition,
			runs: group.length,
			completed: completed.length,
			failed: failed.length,
			medianMs: median(durations),
			minMs: durations.length === 0 ? null : (durations[0] as number),
			maxMs: durations.length === 0 ? null : (durations[durations.length - 1] as number),
			vramPeakMb: peaks.length === 0 ? null : Math.max(...peaks),
		});
	}
	return summaries;
}
