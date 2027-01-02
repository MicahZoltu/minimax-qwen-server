import { describe, expect, test } from "bun:test";
import { hostScriptPath, legacyStoreBootRefusal } from "../src/config.ts";

describe("host script paths", () => {
	test("resolves host script paths against the payload directory", () => {
		expect(hostScriptPath("/opt/tela-control", "host/bootstrap.sh")).toBe(
			"/opt/tela-control/host/bootstrap.sh",
		);
		expect(hostScriptPath("/opt/tela-control", "/abs/script.sh")).toBe("/abs/script.sh");
	});
});

describe("legacy store boot guard", () => {
	test("refuses a boot on a legacy store with no migrated configuration, naming what was found", () => {
		const refusal = legacyStoreBootRefusal({
			legacyStorePresent: true,
			runtimeConfigPresent: false,
			usersConfigPresent: false,
		});

		expect(refusal).not.toBeNull();
		expect(refusal ?? "").toContain("/data/control.sqlite");
	});

	test("admits a boot with no legacy store or with migrated configuration in place", () => {
		expect(
			legacyStoreBootRefusal({
				legacyStorePresent: false,
				runtimeConfigPresent: false,
				usersConfigPresent: false,
			}),
		).toBeNull();
		expect(
			legacyStoreBootRefusal({
				legacyStorePresent: true,
				runtimeConfigPresent: true,
				usersConfigPresent: true,
			}),
		).toBeNull();
		expect(
			legacyStoreBootRefusal({
				legacyStorePresent: true,
				runtimeConfigPresent: true,
				usersConfigPresent: false,
			}),
		).toBeNull();
		expect(
			legacyStoreBootRefusal({
				legacyStorePresent: true,
				runtimeConfigPresent: false,
				usersConfigPresent: true,
			}),
		).toBeNull();
	});
});
