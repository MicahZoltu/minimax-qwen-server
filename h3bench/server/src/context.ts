import type { Auth } from "./auth.ts";
import type { Paths } from "./config.ts";
import type { Store } from "./db.ts";
import type { JobManager, JobHandle } from "./pipeline/jobs.ts";
import type { SseHub } from "./sse.ts";
import type { Arm, BenchmarkSelection, CaseManifest, CasesOverrides, Settings } from "./types.ts";

export interface CaseServiceLike {
	scan(): Promise<CaseManifest>;
	manifest(): CaseManifest;
	uploadZips(files: { name: string; bytes: Uint8Array }[]): Promise<string[]>;
}

export interface BenchmarkEngineLike {
	run(selection: BenchmarkSelection, h: JobHandle): Promise<void>;
	stop(): void;
	resume(h: JobHandle): Promise<void>;
}

export interface AppContext {
	settings: Settings;
	arms: Arm[];
	overrides: CasesOverrides;
	paths: Paths;
	store: Store;
	auth: Auth;
	sse: SseHub;
	jobs: JobManager;
	cases: CaseServiceLike | null;
	engine: BenchmarkEngineLike | null;
}
