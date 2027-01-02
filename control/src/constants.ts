import { TELA_MODEL } from "./model-identity.ts";
import type { SshTunnels } from "./types.ts";

// The largest Tela request body the façade accepts, which the engine's own limit (`TELA_MAX_BODY_MB` in `host/env.sh`) sits at or above — not equal to it: the 220 MiB of decoded media one request may carry below inflates to about 293 MiB of base64, and the params allowance adds another 256 KiB, leaving room inside 300 MiB for the data-URI prefixes and the JSON around them, so this body cap binds first and the engine never refuses a body the control plane accepted. Review holds the two values in that relation; no automated test does.
export const MAX_TELA_BODY_BYTES = 300 * 1024 * 1024;

// A job keeps its request for as long as its row exists and re-serializes it into every queue event, so the params one request may store are capped far below the body a reference frame may fill.
export const MAX_TELA_REQUEST_PARAMS_BYTES = 256 * 1024;

// Decoding the base64 inputs of one body holds several copies of its wire bytes at once, so the decoded bytes one request may carry are capped at 220 MiB below the body limit; `MAX_TELA_BODY_BYTES` above explains why that inflated body still fits inside the cap.
export const MAX_TELA_INPUT_BYTES = 220 * 1024 * 1024;

// The media-type section of a data URI becomes the staged mime the job row's params store and every job listing parses, so its length is capped generously enough for a media type with parameters and a charset; a longer section is not staged and passes through to the engine.
export const MAX_TELA_MEDIA_TYPE_CHARS = 256;

export const TELA_SUBMISSION_LIMIT = 20;
export const TELA_SUBMISSION_WINDOW_MS = 60 * 60_000;

// Staged inputs are client-supplied media the control plane holds in memory until its job settles or is deleted, and the container is capped at 2 GiB of memory, so the bytes one user may hold at once are capped; a gigabyte holds four requests at the decoded-input limit and is released as jobs finish.
export const MAX_STAGED_INPUT_BYTES = 1024 * 1024 * 1024;

// One proxied video stream is bounded at this many bytes, so a runaway engine response cannot pull unbounded bytes through the control plane.
export const MAX_MEDIA_BYTES = 256 * 1024 * 1024;

// The number of video streams the control plane relays at once is bounded, so the tunnel and the engine carry a limited number of them together.
export const MAX_CONCURRENT_CONTENT_STREAMS = 4;

// A retained settled job holds up to MAX_TELA_REQUEST_PARAMS_BYTES of params, and a hundred of them bound the settled history to about 25 MiB of the container's 2 GiB, so the oldest whole job is evicted as newer ones settle; a video whose job was evicted is gone by design, as docs/deployment.md "Deploy on the Swarm host" says.
export const MAX_RETAINED_SETTLED_JOBS = 100;

// Five hundred lines keeps several pages of recent activity reachable from the Logs view without letting a long-running process grow memory without bound.
export const MAX_RETAINED_LOG_LINES = 500;

// Each retained line is the JSON record the stdout sink received, cut to this many characters when it is longer and marked with a trailing `...` so an admin can tell a truncated record from a complete one; the cap keeps one pathological record from filling the buffer's whole budget, and 4096 characters covers ordinary records with room for an error detail.
export const MAX_RETAINED_LOG_LINE_CHARS = 4096;

// The environment variable that appends a suffix to the name the control plane registers its own generated key under: a second control plane sharing the same Massed account, such as a local test deployment beside production, needs a name of its own, and an absent or empty value leaves the name exactly as an earlier build registered it.
export const CONTROL_SSH_KEY_SUFFIX_ENV = "CONTROL_SSH_KEY_SUFFIX";

export interface ControlConstants {
	web: { sessionHours: number };
	massed: {
		baseUrl: string;
		regionName: string;
		productNames: readonly string[];
		launchImageId: number;
		instanceNamePrefix: string;
		controlKeyName: string;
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
		knownHostsPath: string;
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
		telaImage: string;
		modelRepositories: readonly string[];
	};
}

export const controlConstants: ControlConstants = {
	web: { sessionHours: 168 },
	massed: {
		baseUrl: "https://vm.massedcompute.com/api/v1",
		regionName: "any",
		// The low-storage SKU runs the same GPU on the smaller disk, which makes it the cheaper of the two, and its 350 GB still has room for the engine and the ~70.8 GB of models, so it is tried first and the large-disk product is the fallback.
		productNames: ["gpu_1x_pro_6000_blackwell_low_storage", "gpu_1x_pro_6000_blackwell"],
		// Massed's own preconfigured image, "Ubuntu Server 24.04 w/ Drivers": the host preflight fails without the NVIDIA drivers it carries, and a bare Ubuntu 24.04 base image has none, so the launch image is pinned here rather than left to a setting an operator has to get right.
		launchImageId: 184,
		instanceNamePrefix: "tela-control",
		// The name the control plane registers its own generated key under when no suffix is set: an operator reading the Massed console sees the key came from this tool.
		// Massed's SSH key name field accepts only letters, digits, and spaces, rejecting hyphens, underscores, and other punctuation with a 4xx, so the name carries a space rather than the hyphen this tool's other names use.
		controlKeyName: "tela control",
		launchTimeoutSec: 300,
	},
	// A measured cold boot takes 371 s from launch to ready, the ~310 s fetch of the ~70.8 GB of seven files `TELA_HF_DOWNLOADS` lists in host/env.sh included, but the host's own ceiling is higher: that fetch plus its 1200 s `HEALTH_TIMEOUT_SEC` plus about 60 s of preflight and docker reaches ~1570 s before the host reports a failed boot, so a fetch only twice as slow as measured would still be inside that ceiling while a shorter control-plane wait killed an instance that was still inside its own budget; 2400 s leaves real headroom over both.
	provision: { bootTimeoutSec: 2400, sshTimeoutSec: 300, teardownTimeoutSec: 600 },
	watchdog: { idleMinutes: 20, reminderMinutes: [15, 10, 5], pollIntervalSec: 30 },
	queue: { maxDepth: 1000, defaultTimeoutSec: 3600, maxAttempts: 5 },
	security: { maxLoginAttempts: 5, lockoutMinutes: 15 },
	ssh: {
		user: "root",
		port: 22,
		// The pinned host key of every instance the control plane reaches, one entry per instance uuid, on the volume the instance record lives on: the pins live beside the instance record they check against, so both survive a control-plane restart together and losing /data takes the records the pins could check against with them.
		knownHostsPath: "/data/known_hosts",
		connectTimeoutSec: 20,
		keepaliveSec: 15,
		// The tunnel forwards to the port the host's engine listens on (host/env.sh TELA_PORT), which review holds against that file.
		tunnels: { [TELA_MODEL]: 8765 },
	},
	host: {
		payloadDir: "/opt/tela-control",
		bootstrapScript: "host/bootstrap.sh",
		upScript: "host/up.sh",
		teardownScript: "host/teardown.sh",
		statusScript: "host/status.sh",
		// The published engine image the instance pulls at boot; it mirrors `TELA_IMAGE` in `host/env.sh` because the host scripts cannot read TypeScript, and review holds the two equal.
		telaImage: "ghcr.io/micahzoltu/tela:latest@sha256:11f079c045065fb80f914c9e609122c0ddeb9487a4561f6ad66706a919711d93",
		// The Hugging Face repositories the host payload downloads its model weights from, which mirror the repositories `TELA_HF_DOWNLOADS` in `host/env.sh` lists because the host scripts cannot read TypeScript and review holds the two equal; the candidate Hugging Face token test reads them so a token that cannot reach a repository a launch needs is refused before it is stored.
		modelRepositories: ["ideogram-ai/Ideogram-4.6-dev-Comfy", "Comfy-Org/MiniMax-H3"],
	},
};
