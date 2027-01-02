import { MAX_RETAINED_ACTIVITY_ENTRIES } from "./constants.ts";
import type { Activity, ActivityKind } from "./types.ts";

// The activity ring holds the control plane's recent activity in memory only, so a restart starts with an empty ring, and keeps the newest entries alone so a long-running process holds no unbounded history of what its users did.
export interface ActivityRing {
	record(userId: number | null, kind: ActivityKind, detail?: string | null): Activity;
	// The retained entries, newest first, as many as the caller asks for.
	recent(limit: number): Activity[];
	// The moment the newest retained entry was recorded, in epoch milliseconds, or null when the ring holds none.
	lastActivityAt(): number | null;
	lastActivityPerUser(): Map<number, number>;
}

function newestFirst(left: Activity, right: Activity): number {
	const difference = Date.parse(right.ts) - Date.parse(left.ts);
	if (difference !== 0) return difference;
	return right.id - left.id;
}

export function createActivityRing(options: { now: () => number }): ActivityRing {
	const entries: Activity[] = [];
	let nextId = 1;
	const recent = (limit: number): Activity[] => {
		if (!Number.isInteger(limit) || limit <= 0) return [];
		return [...entries].sort(newestFirst).slice(0, limit).map((entry) => ({ ...entry }));
	};
	return {
		record(userId, kind, detail = null) {
			const entry: Activity = {
				id: nextId,
				userId,
				kind,
				detail,
				ts: new Date(options.now()).toISOString(),
			};
			nextId += 1;
			entries.push(entry);
			if (entries.length > MAX_RETAINED_ACTIVITY_ENTRIES) {
				entries.splice(0, entries.length - MAX_RETAINED_ACTIVITY_ENTRIES);
			}
			return { ...entry };
		},
		recent,
		lastActivityAt() {
			const latest = recent(1)[0];
			return latest === undefined ? null : Date.parse(latest.ts);
		},
		lastActivityPerUser() {
			const latestByUser = new Map<number, number>();
			for (const entry of entries) {
				if (entry.userId === null) continue;
				const recordedAt = Date.parse(entry.ts);
				const previous = latestByUser.get(entry.userId);
				if (previous === undefined || recordedAt > previous) latestByUser.set(entry.userId, recordedAt);
			}
			return latestByUser;
		},
	};
}
