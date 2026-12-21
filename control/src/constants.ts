import type { SshTunnels } from "./types.ts";

export interface ControlConstants {
	web: { sessionHours: number };
	massed: {
		baseUrl: string;
		regionName: string;
		productName: string;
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
		productName: "gpu_1x_pro_6000_blackwell",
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
		tunnels: { tela: 8765 },
	},
	host: {
		payloadDir: "/opt/massed",
		bootstrapScript: "host/bootstrap.sh",
		upScript: "host/up.sh",
		teardownScript: "host/teardown.sh",
		statusScript: "host/status.sh",
	},
};
