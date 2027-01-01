import { describe, expect, test } from "bun:test";
import { hostScriptPath } from "../src/config.ts";

describe("host script paths", () => {
	test("resolves host script paths against the payload directory", () => {
		expect(hostScriptPath("/opt/tela-control", "host/bootstrap.sh")).toBe(
			"/opt/tela-control/host/bootstrap.sh",
		);
		expect(hostScriptPath("/opt/tela-control", "/abs/script.sh")).toBe("/abs/script.sh");
	});
});
