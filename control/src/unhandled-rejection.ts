import type { Logger } from "./logger.ts";

export interface UnhandledRejectionDeps {
	logger: Logger;
	exit(code: number): void;
}

function rejectionKind(reason: unknown): string {
	if (reason instanceof Error) return reason.name;
	return typeof reason;
}

// An unhandled rejection leaves the process in an unknown state, so the supervisor is asked to restart it instead of letting the service wedge while holding the GPU instance.
// Only the rejection's class name is logged because an arbitrary rejection message can contain secret-bearing request detail.
export function handleUnhandledRejection(
	reason: unknown,
	deps: UnhandledRejectionDeps,
): void {
	deps.logger.error("unhandled promise rejection", { reasonType: rejectionKind(reason) });
	deps.exit(1);
}
