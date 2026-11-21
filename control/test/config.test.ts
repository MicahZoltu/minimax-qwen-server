import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	LISTEN_HOST,
	LISTEN_PORT,
	TRUST_PROXY,
	artifactsBaseUrl,
	hostScriptPath,
	loadConfig,
	resolvePaths,
	resolveRoot,
} from "../src/config.ts";

const ROOT = "/control-test";

describe("resolveRoot", () => {
	test("derives the repository root from the module location", () => {
		expect(resolveRoot()).toBe(join(import.meta.dir, "..", ".."));
	});
});

describe("resolvePaths", () => {
	test("uses the fixed container paths", () => {
		const paths = resolvePaths(ROOT);
		expect(paths.root).toBe(ROOT);
		expect(paths.control).toBe("/control-test/control");
		expect(paths.data).toBe("/data");
		expect(paths.artifacts).toBe("/data/artifacts");
		expect(paths.secrets).toBe("/secrets");
		expect(paths.outputs).toBe("/data/outputs");
		expect(paths.host).toBe("/control-test/host");
		expect(paths.tools).toBe("/control-test/tools");
		expect(paths.dbPath).toBe("/data/control.sqlite");
	});
});

describe("loadConfig", () => {
	test("resolves paths and the built-in runtime defaults", () => {
		const config = loadConfig(ROOT);
		expect(config.paths).toEqual(resolvePaths(ROOT));
		expect(config.runtime).toEqual({
			web: { publicOrigin: "http://localhost" },
			massed: { imageId: null, imageName: null, sshKeyName: null },
		});
	});
});

describe("fixed deployment constants", () => {
	test("listens on every interface at port 80 behind a trusted proxy", () => {
		expect(LISTEN_HOST).toBe("0.0.0.0");
		expect(LISTEN_PORT).toBe(80);
		expect(TRUST_PROXY).toBe(true);
	});
});

describe("host script and artifact URLs", () => {
	test("resolves host script paths against the payload directory", () => {
		expect(hostScriptPath("/opt/massed", "host/bootstrap.sh")).toBe(
			"/opt/massed/host/bootstrap.sh",
		);
		expect(hostScriptPath("/opt/massed", "/abs/script.sh")).toBe("/abs/script.sh");
	});

	test("derives the artifacts base URL from the public origin", () => {
		expect(artifactsBaseUrl("https://control.example")).toBe("https://control.example/artifacts");
		expect(artifactsBaseUrl("https://control.example/")).toBe("https://control.example/artifacts");
	});
});
