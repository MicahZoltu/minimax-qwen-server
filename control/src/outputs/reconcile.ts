import type { Output, OutputFilter } from "../types.ts";

export interface OutputReconciliationStore {
	listOutputs(filter: OutputFilter): Output[];
	markOutputAvailable(id: number): Output | null;
	markOutputLost(id: number, reason: string, lostAt: string): Output | null;
}

export interface OutputReconciliationDependencies {
	store: OutputReconciliationStore;
	fileExists(path: string): boolean;
	nowIso(): string;
}

export interface OutputReconciliationResult {
	checked: number;
	recovered: number;
	lost: number;
}

function missingOutputReason(output: Output): string {
	if (output.localPath === null) {
		return `output "${output.filename}" is lost: no local path is recorded`;
	}
	return `output "${output.filename}" is lost: local file is missing`;
}

function filePresent(output: Output, fileExists: (path: string) => boolean): boolean {
	return output.localPath !== null && fileExists(output.localPath);
}

// The predicate is injected so reconciliation stays a pure decision over database rows: the caller decides what "present" means. A copying row with a file is the crash window between rename and the available update, so it is recovered rather than left copying forever.
export function reconcileOutputs(
	dependencies: OutputReconciliationDependencies,
): OutputReconciliationResult {
	const copying = dependencies.store.listOutputs({ state: "copying" });
	const available = dependencies.store.listOutputs({ state: "available" });
	let checked = 0;
	let recovered = 0;
	let lost = 0;
	checked += copying.length;
	for (const output of copying) {
		if (filePresent(output, dependencies.fileExists)) {
			const updated = dependencies.store.markOutputAvailable(output.id);
			if (updated !== null) recovered += 1;
			continue;
		}
		const updated = dependencies.store.markOutputLost(
			output.id,
			missingOutputReason(output),
			dependencies.nowIso(),
		);
		if (updated !== null) lost += 1;
	}
	checked += available.length;
	for (const output of available) {
		if (filePresent(output, dependencies.fileExists)) continue;
		const updated = dependencies.store.markOutputLost(
			output.id,
			missingOutputReason(output),
			dependencies.nowIso(),
		);
		if (updated !== null) lost += 1;
	}
	return { checked, recovered, lost };
}
