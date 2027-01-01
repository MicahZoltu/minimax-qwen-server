import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { controlConstants } from "../src/constants.ts";
import { Logger } from "../src/logger.ts";
import {
	createHostDelivery,
	hostPayloadArchivePath,
	hostSecretsPath,
	type HostDelivery,
	type HostDeliveryOptions,
	type HostSecrets,
} from "../src/provisioner/host-delivery.ts";
import { isSshError, isSshHostKeyPinError } from "../src/remote/ssh.ts";
import type { ExecOptions, ExecResult, SshTransport } from "../src/types.ts";
import { FakeFileAccess } from "./fakes.ts";

const PAYLOAD_DIR = "/opt/tela-control";
const HOST_SOURCE_DIR = "/host-source/host";
const STATE_RECORD_PATH = "/scratch/state/host.env";
const KNOWN_HOSTS_PATH = "/data/known_hosts";
const INSTANCE = "instance-uuid-1";
// The payload entry a launch's startup command execs, read from the constant the launch command is built from so a rename shows up here as a failed delivery.
// The archive keys its members under the directory this script sits in.
const BOOTSTRAP_SCRIPT = controlConstants.host.bootstrapScript;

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
	pinHostKey(files, INSTANCE);
	return files;
}

// The probe records one entry per instance uuid before any connection carries a credential, so a control plane that can deliver to the fake instance holds that entry in the known-hosts file this FakeFileAccess carries.
function pinHostKey(files: FakeFileAccess, alias: string): void {
	files.files.set(
		KNOWN_HOSTS_PATH,
		new TextEncoder().encode(`${alias} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpin\n`),
	);
}

function makeDelivery(
	ssh: RecordingSsh,
	files: FakeFileAccess = hostFiles(),
	overrides: Partial<HostDeliveryOptions> = {},
): HostDelivery {
	return createHostDelivery({
		ssh,
		files,
		hostDir: HOST_SOURCE_DIR,
		payloadDir: PAYLOAD_DIR,
		bootstrapScript: BOOTSTRAP_SCRIPT,
		stateRecordPath: STATE_RECORD_PATH,
		knownHostsPath: KNOWN_HOSTS_PATH,
		logger: new Logger("error", () => {}, null),
		operatorLocalValues: () => ({
			privateKeyPath: "/keys/id_ed25519",
			controlPath: null,
			knownHostsPath: KNOWN_HOSTS_PATH,
			loginUser: "ubuntu",
		}),
		...overrides,
	});
}

// The secrets document reaches the instance only on the secrets push, so these tests read back the bytes that push carries.
async function pushedSecretsDocument(secrets: HostSecrets): Promise<string> {
	const ssh = new RecordingSsh();
	await makeDelivery(ssh).deliver(INSTANCE, secrets);
	const push = ssh.calls[0];
	if (push === undefined) throw new Error("expected the secrets document to be pushed");
	return new TextDecoder().decode(push.bytes ?? new Uint8Array());
}

// The payload archive is built before any credential crosses, so a delivery that cannot build it leaves nothing on the instance.
async function deliveryFailure(delivery: HostDelivery): Promise<unknown> {
	return delivery.deliver(INSTANCE, { hfToken: "hf_secret", telaApiKey: "engine-key" }).then(
		() => new Error("expected the delivery to fail"),
		(error: unknown) => error,
	);
}

// A payload source that exists as a directory and holds no member is what a checkout with an unpopulated host directory looks like; the fake derives a directory from its members, so its existence is stated on its own here.
function emptyHostSource(): FakeFileAccess {
	const files = new FakeFileAccess();
	files.exists = () => true;
	pinHostKey(files, INSTANCE);
	return files;
}

function probeAnswer(overrides: Record<string, string> = {}): string {
	const fields: Record<string, string> = {
		state: "present",
		phase: "ready",
		ready: "true",
		step: "ready",
		error: "",
		archive: "present",
		secrets: "present",
		...overrides,
	};
	return `${Object.entries(fields)
		.map(([name, value]) => `${name}=${value}`)
		.join("\n")}\n`;
}

// The archive is the ustar the encoder writes, so the test walks its headers and reads each entry's own mode rather than searching the bytes for an octal string.
function archivedModes(archive: Uint8Array): Map<string, number> {
	const bytes = gunzipSync(archive);
	const decoder = new TextDecoder();
	const modes = new Map<string, number>();
	let offset = 0;
	while (offset + 512 <= bytes.byteLength) {
		const header = bytes.subarray(offset, offset + 512);
		const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
		if (name.length === 0) break;
		const mode = Number.parseInt(decoder.decode(header.subarray(100, 108)).replace(/\0.*$/, ""), 8);
		const size = Number.parseInt(decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, ""), 8);
		modes.set(name, mode);
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	return modes;
}

describe("host payload build", () => {
	test("fails the delivery as an archive fault for a bootstrap script the encoder cannot key", async () => {
		for (const bootstrapScript of ["/host/bootstrap.sh", "host/./bootstrap.sh", "host/../bootstrap.sh", "host//bootstrap.sh"]) {
			const ssh = new RecordingSsh();

			const failure = await deliveryFailure(makeDelivery(ssh, hostFiles(), { bootstrapScript }));

			if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
			expect(isSshHostKeyPinError(failure)).toBe(false);
			expect(failure.message).toContain("the host payload could not be archived");
			expect(ssh.calls).toEqual([]);
		}
	});

	// The archive keys every member under the directory the script sits in, so a script spelled without that directory names an entry the archive never holds: the refusal says which entry the delivery requires instead of claiming the source lacks a script it plainly has.
	test("refuses a bootstrap script whose own directory the archive does not key it under", async () => {
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, hostFiles(), { bootstrapScript: "bootstrap.sh" }));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain(`the host payload source ${HOST_SOURCE_DIR} holds no entry the archive keys as bootstrap.sh`);
		expect(failure.message).not.toContain("could not be archived");
		expect(ssh.calls).toEqual([]);
	});

	// Every member of the payload is keyed the same way, so a file whose name no ustar header can hold fails the delivery too instead of escaping the encoder unclassified.
	test("fails the delivery as an archive fault for a payload file whose name is too long", async () => {
		const files = hostFiles();
		files.files.set(`${HOST_SOURCE_DIR}/${"a".repeat(120)}.png`, new TextEncoder().encode("x"));
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, files));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain("the host payload could not be archived");
		expect(failure.message).toContain("tar entry name is too long");
		expect(ssh.calls).toEqual([]);
	});
});

describe("host payload archive", () => {
	test("records every host script as executable and the rest of the payload as a file", async () => {
		const files = hostFiles();
		files.files.set(`${HOST_SOURCE_DIR}/notes.txt`, new TextEncoder().encode("notes\n"));
		const ssh = new RecordingSsh();

		await makeDelivery(ssh, files).deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" });

		const modes = archivedModes(ssh.calls[1]?.bytes ?? new Uint8Array());
		expect(modes.get("host/bootstrap.sh")).toBe(0o755);
		expect(modes.get("host/env.sh")).toBe(0o755);
		expect(modes.get("host/notes.txt")).toBe(0o644);
	});
});

describe("host secrets document", () => {
	test("shell-quotes every value so a token with quotes or spaces stays one value", async () => {
		expect(await pushedSecretsDocument({ hfToken: "hf_it's here", telaApiKey: "engine-key" })).toBe(
			"HF_TOKEN='hf_it'\\''s here'\nTELA_API_KEY='engine-key'\n",
		);
	});

	test("omits the Hugging Face token when the deployment has none", async () => {
		const expected = "TELA_API_KEY='engine-key'\n";
		expect(await pushedSecretsDocument({ hfToken: null, telaApiKey: "engine-key" })).toBe(expected);
		expect(await pushedSecretsDocument({ hfToken: "", telaApiKey: "engine-key" })).toBe(expected);
	});
});

describe("host delivery", () => {
	test("sends the secrets document and then the payload archive, keeping every credential off the command line", async () => {
		const ssh = new RecordingSsh();
		await makeDelivery(ssh).deliver(INSTANCE, { hfToken: "hf_secret", telaApiKey: "engine-key" });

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
		expect(document).toBe("HF_TOKEN='hf_secret'\nTELA_API_KEY='engine-key'\n");
		const archive = payload.bytes ?? new Uint8Array();
		expect(archive[0]).toBe(0x1f);
		expect(archive[1]).toBe(0x8b);
	});

	// A Massed restart re-runs the startup command, so the control plane serves the same instance again whenever it boots one.
	test("delivers again on a second call", async () => {
		const ssh = new RecordingSsh();
		const delivery = makeDelivery(ssh);
		await delivery.deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" });
		await delivery.deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" });

		expect(ssh.calls).toHaveLength(4);
		const firstArchive = ssh.calls[1]?.bytes;
		const secondArchive = ssh.calls[3]?.bytes;
		expect(secondArchive).toEqual(firstArchive);
	});

	test("rebuilds the payload after a transient filesystem failure", async () => {
		const files = hostFiles();
		const readFile = files.readFile.bind(files);
		let failed = false;
		files.readFile = async (path) => {
			if (!failed && path.startsWith(HOST_SOURCE_DIR)) {
				failed = true;
				throw Object.assign(new Error("disk hiccup"), { code: "EIO" });
			}
			return readFile(path);
		};
		const ssh = new RecordingSsh();
		const delivery = makeDelivery(ssh, files);

		await expect(delivery.deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" })).rejects.toThrow(
			/disk hiccup/,
		);
		await delivery.deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" });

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
			.deliver(INSTANCE, { hfToken: null, telaApiKey: "leaked-engine-key" })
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

	// ssh records a host key it could not save only as a warning and still exits zero, so the pin is read from the known-hosts file here instead of being taken from the probe's exit status; without this the push would fail later with its own host-key refusal.
	test("names the missing pin before a credential crosses and pushes nothing", async () => {
		const files = hostFiles();
		files.files.delete(KNOWN_HOSTS_PATH);
		const ssh = new RecordingSsh();

		const failure = await makeDelivery(ssh, files)
			.deliver(INSTANCE, { hfToken: "hf_secret", telaApiKey: "engine-key" })
			.then(
				() => new Error("expected the delivery to fail"),
				(error: unknown) => error,
			);

		if (!isSshHostKeyPinError(failure)) {
			throw new Error(`expected a host key pin error, got ${String(failure)}`);
		}
		expect(failure.message).toBe(`no host key pin is recorded for instance ${INSTANCE}`);
		expect(ssh.calls).toEqual([]);
	});

	// The filesystem reports a known-hosts file this process may not read only by throwing, and the reconcile rethrows an exception that is neither an SshError nor a ProvisionError, so an unclassified read failure would end every watchdog tick while the instance bills.
	// The file is absent to a stat as well, which is what a permission fault on the directory holding the pin looks like, so a probe of its own would read that fault as no pin and abandon a working instance on the first tick: the errno of the read names it instead.
	test("reports an unreadable known-hosts file as an ssh failure and pushes nothing", async () => {
		const files = hostFiles();
		files.files.delete(KNOWN_HOSTS_PATH);
		files.readFile = async (path: string) => {
			throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
		};
		const ssh = new RecordingSsh();

		const failure = await makeDelivery(ssh, files)
			.deliver(INSTANCE, { hfToken: "hf_secret", telaApiKey: "engine-key" })
			.then(
				() => new Error("expected the delivery to fail"),
				(error: unknown) => error,
			);

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain("the pinned host keys could not be read");
		expect(failure.message).toContain("EACCES");
		expect(ssh.calls).toEqual([]);
	});

	test("refuses a pin the known-hosts file holds for another instance only", async () => {
		const files = hostFiles();
		files.files.delete(KNOWN_HOSTS_PATH);
		pinHostKey(files, "some-other-instance");
		const ssh = new RecordingSsh();

		await expect(
			makeDelivery(ssh, files).deliver(INSTANCE, { hfToken: null, telaApiKey: "engine-key" }),
		).rejects.toThrow(`no host key pin is recorded for instance ${INSTANCE}`);
		expect(ssh.calls).toEqual([]);
	});

	// The instance extracts whatever archive it is handed into its payload directory and counts it as delivered, so a source that cannot be built fails the delivery as a named fault of its own rather than shipping an archive that boots nothing.
	// Each fault is named separately and carries the filesystem's own errno where it reported one, because a source that is not there reads differently to an operator from one this process may not list, and both differ from a source that holds nothing.
	// None of them is a host key pin fault, so the provisioner reports each as a failed delivery to tear the instance down for rather than abandoning the instance for a pin it never recorded.
	test("fails the delivery naming a payload source that is not there and pushes nothing", async () => {
		const files = new FakeFileAccess();
		pinHostKey(files, INSTANCE);
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, files));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain(`the host payload source ${HOST_SOURCE_DIR} could not be listed`);
		expect(failure.message).toContain("ENOENT");
		expect(ssh.calls).toEqual([]);
	});

	test("fails the delivery naming a payload source it may not list and pushes nothing", async () => {
		const files = hostFiles();
		files.listFiles = (root: string) => {
			throw Object.assign(new Error(`EACCES: permission denied, scandir '${root}'`), { code: "EACCES" });
		};
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, files));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain(`the host payload source ${HOST_SOURCE_DIR} could not be listed`);
		expect(failure.message).toContain("EACCES");
		expect(ssh.calls).toEqual([]);
	});

	test("fails the delivery naming a payload file it may not read and pushes nothing", async () => {
		const files = hostFiles();
		const readFile = files.readFile.bind(files);
		files.readFile = async (path: string) => {
			if (path.startsWith(HOST_SOURCE_DIR)) {
				throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
			}
			return readFile(path);
		};
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, files));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain("the host payload file host/bootstrap.sh could not be read");
		expect(failure.message).toContain("EACCES");
		expect(ssh.calls).toEqual([]);
	});

	test("fails the delivery naming a payload source that holds nothing and pushes nothing", async () => {
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, emptyHostSource()));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain(`the host payload source ${HOST_SOURCE_DIR} holds no files`);
		expect(ssh.calls).toEqual([]);
	});

	// The instance's startup command execs this one member of the archive, so an archive without it boots nothing even though it holds the rest of the payload.
	test("fails the delivery naming a payload source without the bootstrap script and pushes nothing", async () => {
		const files = hostFiles();
		files.files.delete(`${HOST_SOURCE_DIR}/bootstrap.sh`);
		const ssh = new RecordingSsh();

		const failure = await deliveryFailure(makeDelivery(ssh, files));

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(isSshHostKeyPinError(failure)).toBe(false);
		expect(failure.message).toContain(
			`the host payload source ${HOST_SOURCE_DIR} holds no entry the archive keys as ${BOOTSTRAP_SCRIPT}`,
		);
		expect(ssh.calls).toEqual([]);
	});
});

describe("host state-record probe", () => {
	test("reads what the probe reports about the record and the two delivered files", async () => {
		const ssh = new RecordingSsh();
		ssh.results.push({
			code: 0,
			stdout: probeAnswer({ archive: "missing", phase: "ready" }),
			stderr: "",
		});

		const record = await makeDelivery(ssh).readStateRecord(INSTANCE);

		expect(record).toEqual({
			phase: "ready",
			ready: true,
			step: "ready",
			error: null,
			archivePresent: false,
			secretsPresent: true,
		});
		expect(ssh.calls).toHaveLength(1);
		expect(ssh.calls[0]?.command).toContain(STATE_RECORD_PATH);
		expect(ssh.calls[0]?.bytes).toBeNull();
	});

	test("answers null for an instance that holds no state record at all", async () => {
		const ssh = new RecordingSsh();
		ssh.results.push({
			code: 0,
			stdout: "secrets=missing\narchive=missing\nstate=missing\n",
			stderr: "",
		});

		expect(await makeDelivery(ssh).readStateRecord(INSTANCE)).toBeNull();
	});

	// A record that is on the instance but could not be sourced is its own reading, so the reconcile reports it instead of pushing the payload to an instance that holds it.
	test("reports an unreadable record as its own fault rather than as an absent one", async () => {
		const ssh = new RecordingSsh();
		ssh.results.push({
			code: 0,
			stdout: "secrets=present\narchive=present\nstate=unreadable\n",
			stderr: "",
		});

		await expect(makeDelivery(ssh).readStateRecord(INSTANCE)).rejects.toThrow(
			/state record is unreadable/,
		);
	});

	test("reports a failed read with ssh's own reason scrubbed and bounded", async () => {
		const ssh = new RecordingSsh();
		ssh.results.push({
			code: 255,
			stdout: "",
			stderr: [
				'Load key "/keys/id_ed25519": invalid format.',
				"ubuntu@203.0.113.10: Permission denied (publickey).",
			].join("\n"),
		});

		const failure = await makeDelivery(ssh)
			.readStateRecord(INSTANCE)
			.then(
				() => new Error("expected the read to fail"),
				(error: unknown) => error,
			);

		if (!isSshError(failure)) throw new Error(`expected an SshError, got ${String(failure)}`);
		expect(failure.message).toContain("host state-record probe exit 255");
		expect(failure.message).toContain('Load key "<private key path>"');
		expect(failure.message).toContain("<login user>@203.0.113.10");
	});

	test("reads nothing over a connection with no pinned host key", async () => {
		const files = hostFiles();
		files.files.delete(KNOWN_HOSTS_PATH);
		const ssh = new RecordingSsh();

		await expect(makeDelivery(ssh, files).readStateRecord(INSTANCE)).rejects.toThrow(
			`no host key pin is recorded for instance ${INSTANCE}`,
		);
		expect(ssh.calls).toEqual([]);
	});
});
