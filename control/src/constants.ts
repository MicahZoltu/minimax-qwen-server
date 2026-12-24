import { TELA_MODEL } from "./model-identity.ts";
import type { SshTunnels } from "./types.ts";

// The largest Tela request body the façade accepts. It follows from the 64 MiB of decoded media one request may carry below: base64 inflates those bytes by a third, and the params allowance adds another 256 KiB, so a full request is just over 85 MiB and the rest is headroom for the data-URI prefixes and the JSON around them. The engine's own limit (`TELA_MAX_BODY_MB` in `host/env.sh`) must not be lower, which control/test/host-env.test.ts checks.
export const MAX_TELA_BODY_BYTES = 96 * 1024 * 1024;

// A job keeps its request for as long as its row exists and re-serializes it into every queue event, so the params one request may store are capped far below the body a reference frame may fill.
export const MAX_TELA_REQUEST_PARAMS_BYTES = 256 * 1024;

// Decoding the base64 inputs of one body holds several copies of its wire bytes at once, so the bytes a single request decodes are capped well below the body limit.
export const MAX_TELA_INPUT_BYTES = 64 * 1024 * 1024;

export const TELA_SUBMISSION_LIMIT = 20;
export const TELA_SUBMISSION_WINDOW_MS = 60 * 60_000;

// Staged inputs are client-supplied media that stays on the single control-data volume until its job settles or is deleted, so the bytes one user may hold at once are capped; a gigabyte holds sixteen requests at the decoded-input limit and is returned to the volume as jobs finish.
export const MAX_STAGED_INPUT_BYTES = 1024 * 1024 * 1024;

// Collected engine media above this size could never be served back, so the adapter refuses to collect it instead of storing something undownloadable.
export const MAX_MEDIA_BYTES = 256 * 1024 * 1024;

// Collected outputs share the control-data volume with the database and stay there until the client deletes them, so the bytes one user retains are capped; four gigabytes holds sixteen outputs at the media limit and is returned to the volume as outputs are deleted.
export const MAX_RETAINED_OUTPUT_BYTES = 4 * 1024 * 1024 * 1024;

export interface ControlConstants {
	web: { sessionHours: number };
	massed: {
		baseUrl: string;
		regionName: string;
		productNames: readonly string[];
		instanceNamePrefix: string;
		launchTimeoutSec: number;
	};
	provision: {
		bootTimeoutSec: number;
		sshTimeoutSec: number;
		teardownTimeoutSec: number;
	};
	watchdog: {
		idleMinutes: number;
		reminderMinutes: number[];
		pollIntervalSec: number;
	};
	queue: {
		maxDepth: number;
		defaultTimeoutSec: number;
		maxAttempts: number;
	};
	security: {
		maxLoginAttempts: number;
		lockoutMinutes: number;
	};
	ssh: {
		user: string;
		port: number;
		knownHostsPath: string | null;
		connectTimeoutSec: number;
		keepaliveSec: number;
		tunnels: SshTunnels;
	};
	host: {
		payloadDir: string;
		bootstrapScript: string;
		upScript: string;
		teardownScript: string;
		statusScript: string;
	};
}

export const controlConstants: ControlConstants = {
	web: { sessionHours: 168 },
	massed: {
		baseUrl: "https://vm.massedcompute.com/api/v1",
		regionName: "any",
		// The low-storage SKU has the same GPU and price with ample disk for the engine and its models (about 75 GB of the 350 GB), so it is tried first and the large-disk machines stay free for workloads that need them.
		productNames: ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"],
		instanceNamePrefix: "tela-control",
		launchTimeoutSec: 300,
	},
	provision: { bootTimeoutSec: 2400, sshTimeoutSec: 300, teardownTimeoutSec: 600 },
	watchdog: { idleMinutes: 20, reminderMinutes: [15, 10, 5], pollIntervalSec: 30 },
	queue: { maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
	security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	ssh: {
		user: "root",
		port: 22,
		knownHostsPath: null,
		connectTimeoutSec: 20,
		keepaliveSec: 15,
		// The tunnel forwards to the port the host's engine listens on (host/env.sh TELA_PORT), which control/test/host-env.test.ts checks.
		tunnels: { [TELA_MODEL]: 8765 },
	},
	host: {
		payloadDir: "/opt/tela-control",
		bootstrapScript: "host/bootstrap.sh",
		upScript: "host/up.sh",
		teardownScript: "host/teardown.sh",
		statusScript: "host/status.sh",
	},
};
