import { describe, expect, test } from "bun:test";
import { createActivityRing } from "../src/activity.ts";
import { MAX_RETAINED_ACTIVITY_ENTRIES } from "../src/constants.ts";

const ALICE_ID = 1;
const BOB_ID = 2;

function ringAt(now: () => number) {
	return createActivityRing({ now });
}

describe("activity ring", () => {
	test("records and reads recent activity newest first", () => {
		let now = 1_000;
		const activity = ringAt(() => now);
		activity.record(ALICE_ID, "submit", "job-1");
		now = 2_000;
		activity.record(ALICE_ID, "job-start", null);
		now = 3_000;
		activity.record(null, "instance-op", "launch");

		const recent = activity.recent(100);
		expect(recent).toHaveLength(3);
		expect(recent[0]?.kind).toBe("instance-op");
		expect(recent[0]?.userId).toBeNull();
		expect(recent[0]?.detail).toBe("launch");
		expect(activity.recent(1)).toHaveLength(1);
		expect(activity.recent(1)[0]?.kind).toBe("instance-op");
	});

	test("reports the moment the newest entry was recorded", () => {
		let now = 5_000;
		const activity = ringAt(() => now);
		expect(activity.lastActivityAt()).toBeNull();

		activity.record(ALICE_ID, "login", null);
		expect(activity.lastActivityAt()).toBe(5_000);

		now = 9_000;
		activity.record(ALICE_ID, "ui", null);
		expect(activity.lastActivityAt()).toBe(9_000);
	});

	test("keeps the last activity of each user it holds an entry for", () => {
		let now = 1_000;
		const activity = ringAt(() => now);
		activity.record(ALICE_ID, "submit", null);
		now = 2_000;
		activity.record(ALICE_ID, "ui", null);
		now = 3_000;
		activity.record(BOB_ID, "login", null);
		activity.record(null, "instance-op", null);

		const last = activity.lastActivityPerUser();
		expect(last.size).toBe(2);
		expect(last.get(ALICE_ID)).toBe(2_000);
		expect(last.get(BOB_ID)).toBe(3_000);
	});

	test("drops its oldest entries once it is full", () => {
		let now = 0;
		const activity = ringAt(() => {
			now += 1;
			return now;
		});
		for (let index = 0; index < MAX_RETAINED_ACTIVITY_ENTRIES + 5; index += 1) {
			activity.record(ALICE_ID, "ui", `entry-${index}`);
		}

		const retained = activity.recent(MAX_RETAINED_ACTIVITY_ENTRIES + 100);
		expect(retained).toHaveLength(MAX_RETAINED_ACTIVITY_ENTRIES);
		expect(retained[0]?.detail).toBe(`entry-${MAX_RETAINED_ACTIVITY_ENTRIES + 4}`);
		expect(retained[retained.length - 1]?.detail).toBe("entry-5");
	});
});
