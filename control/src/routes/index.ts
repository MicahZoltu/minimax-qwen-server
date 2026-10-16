import type { Router } from "../router.ts";
import type { AppContext } from "../context.ts";
import { registerAuth } from "./auth.ts";
import { registerEvents } from "./events.ts";
import { registerHealth } from "./health.ts";
import { registerHost } from "./host.ts";
import { registerInstance } from "./instance.ts";
import { registerJobs } from "./jobs.ts";
import { registerOutputs } from "./outputs.ts";
import { registerQueue } from "./queue.ts";
import { registerSettings } from "./settings.ts";
import { registerStatus } from "./status.ts";
import { registerTools } from "./tools.ts";
import { registerUsers } from "./users.ts";

export function registerRoutes(router: Router<AppContext>): void {
	registerHealth(router);
	registerHost(router);
	registerAuth(router);
	registerSettings(router);
	registerUsers(router);
	registerInstance(router);
	registerQueue(router);
	registerJobs(router);
	registerOutputs(router);
	registerTools(router);
	registerStatus(router);
	registerEvents(router);
}
