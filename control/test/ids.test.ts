import { describe, expect, test } from "bun:test";
import { createIdGenerator } from "../src/ids.ts";

describe("id generator", () => {
	test("stays monotonic and unique with an injected clock, including a backwards clock", () => {
		let time = 1000;
		const generator = createIdGenerator({ now: () => time, randomBits: () => 1n });

		const first = generator.next();
		expect(first).toHaveLength(26);

		const sameMillisecond: string[] = [first];
		let last = first;
		for (let i = 0; i < 50; i += 1) {
			const next = generator.next();
			sameMillisecond.push(next);
			last = next;
		}
		expect(new Set(sameMillisecond).size).toBe(51);
		expect(sameMillisecond).toEqual([...sameMillisecond].sort());

		time = 500;
		const backwards = generator.next();
		expect(backwards > last).toBe(true);
		expect(backwards).toHaveLength(26);

		time = 2000;
		expect(generator.next() > backwards).toBe(true);
	});
});
