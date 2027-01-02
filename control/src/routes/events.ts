import type { AppContext } from "../context.ts";
import { COOKIE_NAME, cookieValue, requestUrl, type Router } from "../router.ts";
import type { SseEventView } from "../sse.ts";
import { narrowOwnerFilter, parseOwnerFilter, requireUser, type OwnerFilter } from "./shared.ts";

// The owner-or-admin rule covers every event that names a job or an output, not only the queue snapshot, so a member cannot read another member's job ids, statuses, errors, or output filenames off the stream; the instance and watchdog events describe the shared host and carry no member's record.
function scopedEventView(ctx: AppContext, scope: OwnerFilter): SseEventView {
	if (scope.kind === "all") return (event) => event;
	return (event) => {
		if (event.type === "instance.status" || event.type === "instance.deadline" || event.type === "watchdog.reminder") {
			return event;
		}
		if (scope.kind === "none") {
			return event.type === "queue.updated" ? { ...event, jobs: [] } : null;
		}
		switch (event.type) {
			case "queue.updated":
				return { ...event, jobs: event.jobs.filter((job) => job.ownerUserId === scope.ownerUserId) };
			case "output.updated":
				return event.output.ownerUserId === scope.ownerUserId ? event : null;
			case "job.updated":
			case "job.progress":
			case "admission":
				// These name a job by id alone, so their owner is read from the job store.
				return ctx.queue.get(event.jobId)?.ownerUserId === scope.ownerUserId ? event : null;
		}
	};
}

export function registerEvents(router: Router<AppContext>): void {
	router.add("GET", "/api/events", (req, _params, ctx, info) => {
		const signedIn = requireUser(info);
		const owner = parseOwnerFilter(ctx.accounts, requestUrl(req.url).searchParams.get("owner"));
		const token = cookieValue(req.headers.get("cookie"), COOKIE_NAME);
		return ctx.sse.stream(req, {
			view: scopedEventView(ctx, narrowOwnerFilter(signedIn, owner)),
			// The session that opened the stream is re-read on every write, so a stream outlives neither a logout nor an expiry nor an administrator's reset nor the account being disabled.
			authorized: () => token !== undefined && ctx.auth.liveSession(token) !== null,
		});
	});
}
