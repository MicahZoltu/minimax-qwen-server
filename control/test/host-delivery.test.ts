import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Logger } from "../src/logger.ts";
import {
	buildHostPayload,
	createHostDelivery,
	hostPayloadArchivePath,
	hostSecretsPath,
	renderHostSecretsDocument,
} from "../src/provisioner/host-delivery.ts";
import { isSshError } from "../src/remote/ssh.ts";
import type { ExecOptions, ExecResult, SshTransport } from "../src/types.ts";
import { FakeFileAccess } from "./fakes.ts";

const PAYLOAD_DIR = "/opt/tela-control";
const HOST_SOURCE_DIR = "/host-source/host";

class RecordingSsh implements SshTransport {
	readonly calls: Array<{ command: string; bytes: Uint8Array | null; acceptNewHostKey: boolean | undefined }> = [];
	results: ExecResult[] = [];

	async connect(): Promise<void> {}

	async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
		this.calls.push({
			command,
			bytes: opts?.stdin ?? null,
			acceptNewHostKey: opts?.acceptNewHostKey,
		});
		return this.results.shift() ?? { code: 0, stdout: "", stderr: "" };
	}

	async close(): Promise<void> {}
	on(): void {}
}

function hostFiles(): FakeFileAccess {
	const files = new FakeFileAccess();
	files.files.set(`${HOST_SOURCE_DIR}/bootstrap.sh`, new TextEncoder().encode("#!/usr/bin/env bash\n"));
	files.files.set(`${HOST_SOURCE_DIR}/env.sh`, new TextEncoder().encode("# env\n"));
	return files;
}

function makeDelivery(ssh: RecordingSsh, files: FakeFileAccess = hostFiles()) {
	return createHostDelivery({
		ssh,
		files,
		hostDir: HOST_SOURCE_DIR,
		payloadDir: PAYLOAD_DIR,
		logger: new Logger("error", () => {}, null),
		operatorLocalValues: () => ({
			privateKeyPath: "/keys/id_ed25519",
			controlPath: null,
			knownHostsPath: "/data/known_hosts",
			loginUser: "ubuntu",
		}),
	});
}

describe("host payload archive", () => {
	test("records every host script as executable and the rest of the payload as a file", async () => {
		const files = hostFiles();
		files.files.set(`${HOST_SOURCE_DIR}/notes.txt`, new TextEncoder().encode("notes\n"));

		const archive = await buildHostPayload(HOST_SOURCE_DIR, files);
		const entries = new TextDecoder().decode(gunzipSync(archive)).replaceAll("\0", " ");

		expect(entries).toContain("host/notes.txt");
		expect(entries).toContain("host/bootstrap.sh");
		expect(entries).toContain("0000644");
		expect(entries).toContain("0000755");
	});
});

describe("host secrets document", () => {
	test("shell-quotes every value so a token with quotes or spaces stays one value", () => {
		expect(renderHostSecretsDocument({ hfToken: "hf_it's here", telaApiKey: "engine-key" })).toBe(
			"HF_TOKEN='hf_it'\\''s here'\nTELA_API_KEY='engine-key'\n",
		);
	});

	test("omits the Hugging Face token when the deployment has none", () => {
		expect(renderHostSecretsDocument({ hfToken: null, telaApiKey: "engine-key" })).toBe(
			"TELA_API_KEY='engine-key'\n",
		);
		expect(renderHostSecretsDocument({ hfToken: "", telaApiKey: "engine-key" })).toBe(
			"TELA_API_KEY='engine-key'\n",
		);
	});
});

describe("host delivery", () => {
	test("sends the secrets document and then the payload archive, keeping every credential off the command line", async () => {
		const ssh = new RecordingSsh();
		await makeDelivery(ssh).deliver({ hfToken: "hf_secret", telaApiKey: "engine-key" });

		expect(ssh.calls).toHaveLength(2);
		const [secrets, payload] = ssh.calls;
		if (secrets === undefined || payload === undefined) throw new Error("expected two pushes");

		expect(secrets.command).toContain(hostSecretsPath(PAYLOAD_DIR));
		expect(payload.command).toContain(hostPayloadArchivePath(PAYLOAD_DIR));
		for (const push of ssh.calls) {
			expect(push.command).not.toContain("hf_secret");
			expect(push.command).not.toContain("engine-key");
			// The file appears under its final name only once it is whole, and the secrets document is private from creation.
			expect(push.command).toContain("priv tee");
			expect(push.command).toContain("priv mv -f");
			expect(push.acceptNewHostKey).toBeUndefined();
		}
		expect(secrets.command).toContain("priv install -m 600 -o");
		const document = new TextDecoder().decode(secrets.bytes ?? new Uint8Array());
		expect(document).toBe(renderHostSecretsDocument({ hfToken: "hf_secret", telaApiKey: "engine-key" }));
		const archive = payload.bytes ?? new Uint8Array();
		expect(archive[0]).toBe(0x1f);
		expect(archive[1]).toBe(0x8b);
	});

	// A Massed restart re-runs the startup command, so the control plane serves the same instance again whenever it boots one.
	test("delivers again on a second call", async () => {
		const ssh = new RecordingSsh();
		const delivery = makeDelivery(ssh);
		await delivery.deliver({ hfToken: null, telaApiKey: "engine-key" });
		await delivery.deliver({ hfToken: null, telaApiKey: "engine-key" });

		expect(ssh.calls).toHaveLength(4);
		const firstArchive = ssh.calls[1]?.bytes;
		const secondArchive = ssh.calls[3]?.bytes;
		expect(secondArchive).toEqual(firstArchive);
	});

	test("rebuilds the payload after a transient filesystem failure", async () => {
		const files = hostFiles();
		const readFile = files.readFile.bind(files);
		let attempts = 0;
		files.readFile = async (path) => {
			attempts += 1;
			if (attempts === 1) throw Object.assign(new Error("disk hiccup"), { code: "EIO" });
			return readFile(path);
		};
		const ssh = new RecordingSsh();
		const delivery = makeDelivery(ssh, files);

		await expect(delivery.deliver({ hfToken: null, telaApiKey: "engine-key" })).rejects.toThrow(
			/disk hiccup/,
		);
		await delivery.deliver({ hfToken: null, telaApiKey: "engine-key" });

		expect(ssh.calls.filter((call) => call.command.includes("host-payload.tar.gz"))).toHaveLength(1);
	});

	test("fails with ssh's own reason and never with a credential when the instance refuses a push", async () => {
		const ssh = new RecordingSsh();
		ssh.results.push({
			code: 255,
			stdout: "",
			stderr: [
				'Load key "/keys/id_ed25519": invalid format.',
				`harness said TELA_API_KEY='leaked-engine-key'`,
			].join("\n"),
		});

		const failure = await makeDelivery(ssh)
			.deliver({ hfToken: null, telaApiKey: "leaked-engine-key" })
			.then(
				() => new Error("expected the delivery to fail"),
				(error: unknown) => error,
			);

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(failure.message).toContain("host secrets push exit 255");
		expect(failure.message).toContain('Load key "<private key path>": invalid format.');
		expect(failure.message).not.toContain("leaked-engine-key");
		expect(failure.message).toContain("TELA_API_KEY=[redacted]");
		// The archive is not pushed once the secrets document failed to land, so a boot never finds one without the other.
		expect(ssh.calls).toHaveLength(1);
	});
});
