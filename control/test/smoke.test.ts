import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildApp } from "../src/index.ts";
import { Logger } from "../src/logger.ts";
import { createLogBuffer } from "../src/log-buffer.ts";
import { FakeFileAccess, makeAppDeps, makePaths, WEB_DIR } from "./fakes.ts";

const TEST_ROOT = "/control-smoke-test";

function request(path: string, init: RequestInit = {}): Request {
	return new Request(`https://control.test${path}`, init);
}

describe("startup smoke test", () => {
	test("boots on plain HTTP and serves the dashboard", async () => {
		const paths = makePaths(TEST_ROOT);
		const files = new FakeFileAccess();
		files.files.set(
			join(WEB_DIR, "index.html"),
			new TextEncoder().encode("<html><body>app</body></html>"),
		);
		const app = await buildApp(
			makeAppDeps({
				paths,
				files,
				logger: new Logger("error", () => {}, null),
				logs: createLogBuffer(),
				adminPassword: "initial-pw",
			}),
		);

		const page = await app.context.router.handle(request("/"));
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");

		// The control plane pushes the payload archive and the secrets document over the SSH channel it opens to the instance, so it serves no host route and every host path answers the dashboard page.
		for (const hostPath of ["/host/payload.tar.gz", "/host/secrets"]) {
			const response = await app.context.router.handle(request(hostPath));
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(await response.text()).toContain("app");
		}
	});
});
