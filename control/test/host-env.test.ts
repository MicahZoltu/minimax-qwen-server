import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_TELA_BODY_BYTES, controlConstants } from "../src/constants.ts";

const HOST_ENV = readFileSync(join(import.meta.dir, "..", "..", "host", "env.sh"), "utf8");

function hostEnvValue(name: string): string {
	for (const line of HOST_ENV.split("\n")) {
		const matched = /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line);
		if (matched === null) continue;
		if (matched[1] !== name) continue;
		const value = (matched[2] ?? "").trim();
		return value.replace(/^["']|["']$/g, "");
	}
	throw new Error(`host/env.sh does not set ${name}`);
}

describe("host env agreement", () => {
	test("the tunnel forwards to the engine port the host script listens on", () => {
		expect(hostEnvValue("TELA_PORT")).toBe(String(controlConstants.ssh.tunnels.tela));
	});

	test("the engine accepts request bodies at least as large as the façade cap", () => {
		const engineLimitMb = Number(hostEnvValue("TELA_MAX_BODY_MB"));
		expect(Number.isFinite(engineLimitMb)).toBe(true);
		expect(engineLimitMb * 1024 * 1024).toBeGreaterThanOrEqual(MAX_TELA_BODY_BYTES);
	});
});
