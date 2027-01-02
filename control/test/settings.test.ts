import { describe, expect, test } from "bun:test";
import type { ConfigFileAccess } from "../src/config-files.ts";
import { parseJsonText } from "../src/json.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import {
	createRuntimeSettingsStore,
	defaultRuntimeSettings,
	mergeSettings,
	parseHuggingFaceLoraLink,
	placeholderOriginWarning,
	runtimeFromSettings,
	unconfiguredSettingsWarnings,
	validateRuntimeSettings,
	type RuntimeSettingsStore,
} from "../src/settings.ts";
import type { RuntimeSettings, Settings } from "../src/types.ts";
import { CONTROL_KEY_LINE, makeConfigFiles, makeControlKeyPair, makePaths, makeSettings } from "./fakes.ts";

const SECRETS_DIR = "/control-test/secrets";
const SSH_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const PUBLIC_ORIGIN_FIELD = /settings\.web\.publicOrigin/;
const EXAMPLE_LORA_LINK =
	"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors";

class FlakyConfigFiles implements ConfigFileAccess {
	readonly files = new Map<string, string>();
	failWrites = false;

	readText(path: string): string | null {
		return this.files.get(path) ?? null;
	}

	writeTextAtomic(path: string, contents: string): void {
		if (this.failWrites) throw new Error("config write failed");
		this.files.set(path, contents);
	}
}

const RUNTIME_PATH = makePaths("/control-test").runtimeConfigPath;

function makeStore(
	files: ConfigFileAccess = makeConfigFiles(),
	secrets: MemorySecretsStore = new MemorySecretsStore(),
): RuntimeSettingsStore {
	return createRuntimeSettingsStore({
		path: RUNTIME_PATH,
		files,
		secrets,
		secretsDir: SECRETS_DIR,
		defaults: defaultRuntimeSettings(),
	});
}

function storedDocument(files: ConfigFileAccess): unknown {
	const text = files.readText(RUNTIME_PATH);
	if (text === null) throw new Error("expected a stored runtime document");
	return JSON.parse(text);
}

describe("runtime settings store", () => {
	test("seeds the built-in runtime defaults and no key claim on a fresh deployment", () => {
		const files = makeConfigFiles();
		const settingsStore = makeStore(files);
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "http://localhost" },
			massed: { extraSshKeyName: null },
			tela: defaultRuntimeSettings().tela,
		});
		expect(storedDocument(files)).toEqual({ ...settingsStore.runtime(), controlKeyPublicLine: null });
		expect(settingsStore.controlKeyPublicLine()).toBeNull();

		const reopened = makeStore(files);
		expect(reopened.runtime()).toEqual(settingsStore.runtime());
	});

	test("updates runtime settings and validates the merged document", () => {
		const files = makeConfigFiles();
		const settingsStore = makeStore(files);
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.extraSshKeyName).toBe("laptop");

		const reopened = makeStore(files);
		expect(reopened.runtime().web.publicOrigin).toBe("https://control.example");
		expect(reopened.runtime().massed.extraSshKeyName).toBe("laptop");
	});

	test("ignores removed and unknown fields when updating", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example", sessionHours: 2 },
			massed: { imageId: 7, imageName: "runtime", extraSshKeyName: "laptop", inventoryPollSec: 60 },
			watchdog: { idleMinutes: 5 },
		});
		expect(next).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
			tela: defaultRuntimeSettings().tela,
		});
	});

	test("leaves the stored document unchanged when a patch is invalid", () => {
		const files = makeConfigFiles();
		const settingsStore = makeStore(files);
		const storedBefore = files.readText(RUNTIME_PATH);
		expect(() => settingsStore.update({ web: { publicOrigin: "not-an-origin" } })).toThrow(PUBLIC_ORIGIN_FIELD);
		expect(files.readText(RUNTIME_PATH)).toBe(storedBefore);
		expect(settingsStore.runtime()).toEqual(defaultRuntimeSettings());
	});

	test("keeps the previous cache when persisting an update fails", () => {
		const files = new FlakyConfigFiles();
		const settingsStore = makeStore(files);
		const previous = settingsStore.update({ web: { publicOrigin: "https://control.example" } });
		const storedBefore = files.readText(RUNTIME_PATH);

		files.failWrites = true;
		expect(() => settingsStore.update({ massed: { extraSshKeyName: "laptop" } })).toThrow(
			"config write failed",
		);

		expect(settingsStore.runtime()).toEqual(previous);
		expect(files.readText(RUNTIME_PATH)).toBe(storedBefore);
	});
});

describe("the SSH-key ownership claim", () => {
	test("rides the same document as the settings and is read back on the next boot", () => {
		const files = makeConfigFiles();
		const settingsStore = makeStore(files);
		settingsStore.setControlKeyPublicLine(CONTROL_KEY_LINE);

		expect(makeStore(files).controlKeyPublicLine()).toBe(CONTROL_KEY_LINE);
	});

	test("survives a settings write that carries a claim of its own", () => {
		const files = makeConfigFiles();
		const settingsStore = makeStore(files);
		settingsStore.setControlKeyPublicLine(CONTROL_KEY_LINE);

		settingsStore.update({ web: { publicOrigin: "https://control.example" } });
		expect(settingsStore.controlKeyPublicLine()).toBe(CONTROL_KEY_LINE);
		// A patch naming the claim reaches the settings validator as an unknown field it drops, so a settings save can neither claim nor drop a stored key.
		settingsStore.update({ web: { publicOrigin: "https://control.example" }, controlKeyPublicLine: "ssh-ed25519 AAAAforged" });
		expect(settingsStore.controlKeyPublicLine()).toBe(CONTROL_KEY_LINE);
		expect(makeStore(files).controlKeyPublicLine()).toBe(CONTROL_KEY_LINE);
	});

	test("decides which stored key the control plane owns through the merged settings", async () => {
		const files = makeConfigFiles();
		const secrets = new MemorySecretsStore();
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		const settingsStore = makeStore(files, secrets);
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");

		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);

		expect(settingsStore.get().ssh.keyOwner).toBe("control-plane");
		expect(makeStore(files, secrets).get().ssh.keyOwner).toBe("control-plane");
	});

	test("reads a blank claim an operator cleared by hand as no claim at all", () => {
		const files = makeConfigFiles();
		files.files.set(
			RUNTIME_PATH,
			JSON.stringify({ ...defaultRuntimeSettings(), controlKeyPublicLine: "   " }),
		);

		expect(makeStore(files).controlKeyPublicLine()).toBeNull();
	});

	test("clearing it leaves a stored key belonging to the operator again", async () => {
		const files = makeConfigFiles();
		const secrets = new MemorySecretsStore();
		const pair = await makeControlKeyPair();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		const settingsStore = makeStore(files, secrets);
		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);

		settingsStore.setControlKeyPublicLine(null);

		expect(settingsStore.controlKeyPublicLine()).toBeNull();
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");
	});
});

describe("stored runtime settings", () => {
	test("reads only the keys this build still carries from a stored document that holds more", () => {
		const stored = {
			...defaultRuntimeSettings(),
			web: { publicOrigin: "https://control.example", sessionHours: 168 },
			queue: { concurrency: 1, maxDepth: 1000 },
			controlKeyPublicLine: null,
		};
		const files = makeConfigFiles();
		files.files.set(RUNTIME_PATH, JSON.stringify(stored));
		const settingsStore = makeStore(files);
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: null },
			tela: defaultRuntimeSettings().tela,
		});
		expect(files.files.get(RUNTIME_PATH)).toBe(JSON.stringify(stored));
	});

	// The stored document is the configuration the deployment boots on, so a key it has lost stops the boot naming the file and the key rather than starting on the shipped default for it: `web.publicOrigin` decides the session cookie's `Secure` flag and every minted Tela link.
	test("refuses a stored document that lost a key, naming the file and the key", () => {
		const stored = { ...defaultRuntimeSettings(), controlKeyPublicLine: null } as Record<string, unknown>;
		delete stored.web;
		const files = makeConfigFiles();
		files.files.set(RUNTIME_PATH, JSON.stringify(stored));
		expect(() => makeStore(files)).toThrow(/runtime settings at .*runtime\.json: settings\.web\.publicOrigin is missing/);

		const lostTela = { ...defaultRuntimeSettings(), controlKeyPublicLine: null };
		const withoutSampler = { ...lostTela, tela: { ...lostTela.tela, sampler: undefined } };
		const partial = makeConfigFiles();
		partial.files.set(RUNTIME_PATH, JSON.stringify(withoutSampler));
		expect(() => makeStore(partial)).toThrow(/settings\.tela\.sampler is missing/);

		const unclaimed = { ...defaultRuntimeSettings() };
		const noClaim = makeConfigFiles();
		noClaim.files.set(RUNTIME_PATH, JSON.stringify(unclaimed));
		expect(() => makeStore(noClaim)).toThrow(/settings\.controlKeyPublicLine is missing/);
	});

	test("rejects a stored document that is not valid JSON without overwriting it", () => {
		const corrupt = "{not json";
		const files = makeConfigFiles();
		files.files.set(RUNTIME_PATH, corrupt);
		expect(() => makeStore(files)).toThrow(/runtime settings at .*runtime\.json is not valid JSON/);
		expect(files.files.get(RUNTIME_PATH)).toBe(corrupt);
	});

	test("rejects a stored document whose settings do not validate without overwriting it", () => {
		const broken = JSON.stringify({ ...defaultRuntimeSettings(), web: { publicOrigin: "not-an-origin" }, controlKeyPublicLine: null });
		const files = makeConfigFiles();
		files.files.set(RUNTIME_PATH, broken);
		expect(() => makeStore(files)).toThrow(PUBLIC_ORIGIN_FIELD);
		expect(files.files.get(RUNTIME_PATH)).toBe(broken);
	});
});

describe("validateRuntimeSettings", () => {
	test("merges a partial patch over the defaults", () => {
		const defaults = defaultRuntimeSettings();
		const validated = validateRuntimeSettings({ massed: { extraSshKeyName: "laptop" } }, defaults);
		expect(validated.massed.extraSshKeyName).toBe("laptop");
		expect(validated.web.publicOrigin).toBe(defaults.web.publicOrigin);
		expect(validated.tela).toEqual(defaults.tela);
	});

	test("ignores a patch that carries its own __proto__ key instead of merging it into a prototype", () => {
		const defaults = defaultRuntimeSettings();
		const parsed = parseJsonText('{"__proto__":{"web":{"publicOrigin":"https://evil.example"}}}');
		if (parsed.kind !== "parsed") throw new Error("expected the patch to parse");

		const validated = validateRuntimeSettings(parsed.value, defaults);

		expect(validated).toEqual(defaults);
		expect(Object.getPrototypeOf(validated)).toBe(Object.prototype);
	});

	test("accepts http and https origins", () => {
		const defaults = defaultRuntimeSettings();
		for (const origin of ["http://localhost", "https://control.example"]) {
			const validated = validateRuntimeSettings({ web: { publicOrigin: origin } }, defaults);
			expect(validated.web.publicOrigin).toBe(origin);
		}
	});

	test("rejects an origin that is not an absolute http or https origin", () => {
		const defaults = defaultRuntimeSettings();
		const bareHost = { web: { publicOrigin: "control.example" } };
		const relativePath = { web: { publicOrigin: "/relative" } };
		expect(() => validateRuntimeSettings(bareHost, defaults)).toThrow(PUBLIC_ORIGIN_FIELD);
		expect(() => validateRuntimeSettings(relativePath, defaults)).toThrow(PUBLIC_ORIGIN_FIELD);
	});

	test("rejects non-http schemes and extra path, query, or fragment components", () => {
		const defaults = defaultRuntimeSettings();
		const patches = [
			{ web: { publicOrigin: "ftp://control.example" } },
			{ web: { publicOrigin: "https://control.example/foo" } },
			{ web: { publicOrigin: "https://control.example?x=1" } },
			{ web: { publicOrigin: "https://control.example#x" } },
			{ web: { publicOrigin: "https://control.example/" } },
		];
		for (const patch of patches) {
			expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_FIELD);
		}
	});
});

describe("parseHuggingFaceLoraLink", () => {
	test("normalizes the operator's blob link into the repository, path, and revision", () => {
		const parsed = parseHuggingFaceLoraLink(EXAMPLE_LORA_LINK);
		if (parsed.kind !== "ok") throw new Error(`expected the link to parse: ${parsed.message}`);

		expect(parsed.reference).toEqual({
			repo: "Comfy-Org/MiniMax-H3",
			repoPath: "loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
			fileName: "pika_h3_flex_ref2va_v1_bf16.safetensors",
			revision: "main",
		});
	});

	test("accepts the resolve link form and keeps a pinned commit revision", () => {
		const parsed = parseHuggingFaceLoraLink(
			"https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/0123456789abcdef/loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
		);
		if (parsed.kind !== "ok") throw new Error(`expected the link to parse: ${parsed.message}`);

		expect(parsed.reference.revision).toBe("0123456789abcdef");
		expect(parsed.reference.repoPath).toBe("loras/pika_h3_flex_ref2va_v1_bf16.safetensors");
	});

	const refusals = [
		"https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors",
		"http://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/../pika.safetensors",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika..v2.safetensors",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.bin",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/raw/main/loras/pika.safetensors",
		"https://huggingface.co/Comfy-Org/..H3/blob/main/loras/pika.safetensors",
		"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors?x=1",
	];
	for (const link of refusals) {
		test(`refuses ${link}`, () => {
			expect(parseHuggingFaceLoraLink(link).kind).toBe("invalid");
		});
	}
});

describe("validateRuntimeSettings tela", () => {
	test("stores a blank LoRA link as null and keeps the defaults", () => {
		const validated = validateRuntimeSettings({ tela: { loraUrl: "  " } }, defaultRuntimeSettings());

		expect(validated.tela).toEqual(defaultRuntimeSettings().tela);
	});

	test("stores the trimmed link with the operator's strength, sampler, and knots", () => {
		const validated = validateRuntimeSettings(
			{
				tela: {
					loraUrl: ` ${EXAMPLE_LORA_LINK} `,
					loraStrength: 0.8,
					sampler: "euler",
					sigmaKnots: "1.0,0.0",
				},
			},
			defaultRuntimeSettings(),
		);

		expect(validated.tela).toEqual({
			loraUrl: EXAMPLE_LORA_LINK,
			loraStrength: 0.8,
			sampler: "euler",
			sigmaKnots: "1.0,0.0",
			steps: null,
			shift: null,
			cfg: null,
		});
	});

	test("accepts the strength as the operator's numeric text and stores the number it denotes", () => {
		for (const [text, strength] of [[" 0.8 ", 0.8], ["5.0e-1", 0.5]] as const) {
			const validated = validateRuntimeSettings(
				{ tela: { loraStrength: text } },
				defaultRuntimeSettings(),
			);

			expect(validated.tela.loraStrength).toBe(strength);
		}
	});

	test("stores the sampler and knots without the surrounding whitespace they were accepted with", () => {
		const validated = validateRuntimeSettings(
			{ tela: { sampler: "  euler  ", sigmaKnots: " 1.0 , 0.0 " } },
			defaultRuntimeSettings(),
		);

		expect(validated.tela.sampler).toBe("euler");
		expect(validated.tela.sigmaKnots).toBe("1.0,0.0");
	});

	test("accepts exponent forms for sigma knots", () => {
		const validated = validateRuntimeSettings(
			{ tela: { sigmaKnots: " 1e0 , 5.0e-1 , 0.0 " } },
			defaultRuntimeSettings(),
		);

		expect(validated.tela.sigmaKnots).toBe("1e0,5.0e-1,0.0");
	});

	test("stores a blank sampler and sigma schedule as null so neither flag is passed", () => {
		const blank = validateRuntimeSettings(
			{ tela: { sampler: "   ", sigmaKnots: "" } },
			defaultRuntimeSettings(),
		);

		expect(blank.tela.sampler).toBeNull();
		expect(blank.tela.sigmaKnots).toBeNull();

		const absent = validateRuntimeSettings(
			{ tela: { sampler: null, sigmaKnots: null } },
			defaultRuntimeSettings(),
		);

		expect(absent.tela.sampler).toBeNull();
		expect(absent.tela.sigmaKnots).toBeNull();
	});

	test("accepts steps as a positive whole number and stores the number it denotes", () => {
		for (const [input, steps] of [[28, 28], [" 28 ", 28], ["1e2", 100]] as const) {
			const validated = validateRuntimeSettings(
				{ tela: { sigmaKnots: null, steps: input } },
				defaultRuntimeSettings(),
			);

			expect(validated.tela.steps).toBe(steps);
		}
	});

	test("refuses steps that are not a positive whole number", () => {
		for (const steps of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "", "  ", "abc", "0", "-4", "2.5", "1e999"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots: null, steps } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.steps/);
		}
	});

	test("accepts shift in the upstream video/audio form and stores the normalized ratio", () => {
		for (const [input, shift] of [["12/3", "12/3"], [" 12 / 3 ", "12/3"], ["1.5/0.5", "1.5/0.5"]] as const) {
			const validated = validateRuntimeSettings({ tela: { shift: input } }, defaultRuntimeSettings());
			expect(validated.tela.shift).toBe(shift);
		}
	});

	test("refuses a shift that is not two finite numbers above zero separated by /", () => {
		for (const shift of ["", "12", "12/", "/3", "12/3/4", "12/x", "0/3", "12/0", "12/-3", "1e999/3"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { shift } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.shift/);
		}
		expect(() =>
			validateRuntimeSettings({ tela: { shift: "-12/3" } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.shift/);
		expect(() =>
			validateRuntimeSettings({ tela: { shift: "12/3\n" } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.shift/);
		expect(() =>
			validateRuntimeSettings(
				{ tela: { shift: `${"1".repeat(600)}/${"2".repeat(600)}` } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.shift/);
	});

	test("accepts cfg as a finite number above zero and stores the number it denotes", () => {
		for (const [input, cfg] of [[3, 3], [" 3.5 ", 3.5], ["5e-1", 0.5]] as const) {
			const validated = validateRuntimeSettings({ tela: { cfg: input } }, defaultRuntimeSettings());
			expect(validated.tela.cfg).toBe(cfg);
		}
	});

	test("refuses cfg that is not a finite number above zero", () => {
		for (const cfg of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "", "  ", "abc", "0", "-1", "1e999", "0x10", "Infinity", "1,5"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { cfg } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.cfg/);
		}
	});

	test("refuses steps beside a sigma schedule because upstream reads --knots and --steps as mutually exclusive", () => {
		expect(() =>
			validateRuntimeSettings(
				{ tela: { steps: 28, sigmaKnots: "1.0,0.0" } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.steps/);

		expect(() =>
			validateRuntimeSettings({ tela: { steps: 28 } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.steps/);
	});

	test("accepts a mixed recipe once the sigma schedule is cleared", () => {
		const validated = validateRuntimeSettings(
			{ tela: { sampler: "euler", sigmaKnots: null, steps: 28, shift: "12/3", cfg: 3.5 } },
			defaultRuntimeSettings(),
		);

		expect(validated.tela).toEqual({
			loraUrl: null,
			loraStrength: 1.0,
			sampler: "euler",
			sigmaKnots: null,
			steps: 28,
			shift: "12/3",
			cfg: 3.5,
		});
	});

	test("refuses a LoRA link outside huggingface.co", () => {
		const patch = {
			tela: { loraUrl: "https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors" },
		};

		expect(() => validateRuntimeSettings(patch, defaultRuntimeSettings())).toThrow(/settings\.tela\.loraUrl/);
	});

	test("refuses a strength that is not a finite number above zero", () => {
		for (const loraStrength of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraStrength } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraStrength/);
		}
	});

	test("refuses a strength sent as text that is blank, non-numeric, or not above zero", () => {
		for (const loraStrength of ["", "   ", "abc", "0", "-1", "1e999", "0x10", "Infinity", "1,5"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraStrength } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraStrength/);
		}
	});

	test("refuses knots that are not at least two comma-separated finite numbers", () => {
		for (const sigmaKnots of ["1.0", "1.0,abc", "1.0,", "1.0, 0.0, "]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots/);
		}
	});

	test("refuses an over-long launch value, a hexadecimal knot, and a launch value that starts with -", () => {
		const long = "lcm".repeat(400);
		const longKnots = Array.from({ length: 400 }, () => "0.5").join(",");

		expect(() =>
			validateRuntimeSettings({ tela: { sampler: long } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.sampler/);

		expect(() =>
			validateRuntimeSettings({ tela: { sigmaKnots: longKnots } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.sigmaKnots/);

		expect(() =>
			validateRuntimeSettings(
				{ tela: { loraUrl: `https://huggingface.co/${long}/MiniMax-H3/blob/main/loras/pika.safetensors` } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.loraUrl/);

		for (const sigmaKnots of ["0x10,0x20", "1.0,0b1", "1.0,Infinity", "1.0,1e999"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots/);
		}

		for (const sigmaKnots of ["-1.0,0.0", "-1e-3,0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots/);
		}

		for (const sampler of ["-lcm", "--sampler"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler/);
		}
	});

	test("refuses control characters in the sampler, sigma knots, and LoRA link before they are parsed or stored", () => {
		for (const sampler of ["lcm\n--extra", "lcm\r", "lcm\u0000", "lcm\u0080"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler/);
		}
		for (const sigmaKnots of ["1.0,0.0\n", "1.0,0.0\r", "1.0,\t0.0", "1.0,\u009f0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots/);
		}
		for (const loraUrl of [
			EXAMPLE_LORA_LINK.replace("loras/", "lo\tras/"),
			EXAMPLE_LORA_LINK.replace("loras/", "lo\nas/"),
			`${EXAMPLE_LORA_LINK}\n`,
			`${EXAMPLE_LORA_LINK}\u009f`,
		]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraUrl } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraUrl/);
		}
	});

	test("refuses spaces, quotes, and shell metacharacters in the sampler and sigma knots", () => {
		for (const sampler of ["lc m", "lcm'", 'lcm"', "lcm|id", "lcm;rm", "lcm$x"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler/);
		}
		for (const sigmaKnots of ["1.0,0.0;rm", "1.0,0.0|id", "1.0,0.0'", '1.0,0.0"', "1.0,$0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots/);
		}
	});
});

describe("unconfiguredSettingsWarnings", () => {
	test("reports no warnings for a fully configured install", () => {
		expect(unconfiguredSettingsWarnings(makeSettings())).toEqual([]);
	});

	test("reports no warning for the optional extra SSH key, which is unset by default", () => {
		const settings: Settings = makeSettings();
		settings.massed.extraSshKeyName = null;
		expect(unconfiguredSettingsWarnings(settings)).toEqual([]);
	});

	test("warns when the public origin is served in the open without TLS", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = "http://control.example";
		const warnings = unconfiguredSettingsWarnings(settings);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/settings\.web\.publicOrigin/);
	});

	test("accepts a plain http origin on loopback, which is the machine the control plane runs on", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = "http://localhost:8080";
		expect(unconfiguredSettingsWarnings(settings)).toEqual([]);
	});
});

// The shipped placeholder clears the launch precondition like any other loopback origin, so a deployment that never set an origin needs one line to notice instead of minting `http://localhost` links in silence; it warns rather than refuses, because the workstation run the placeholder is right for keeps launching.
describe("placeholderOriginWarning", () => {
	test("warns when the stored origin is still the shipped placeholder", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = defaultRuntimeSettings().web.publicOrigin;

		const warning = placeholderOriginWarning(settings);

		if (warning === null) throw new Error("expected the placeholder origin to warn");
		expect(warning).toContain("settings.web.publicOrigin");
	});

	test("says nothing for a configured origin", () => {
		expect(placeholderOriginWarning(makeSettings({ web: { publicOrigin: "https://control.example" } }))).toBeNull();
	});
});

describe("runtimeFromSettings", () => {
	test("drops secrets and derived fields", () => {
		const runtime = runtimeFromSettings(makeSettings());
		expect(runtime).toEqual({
			web: { publicOrigin: "https://control.example:8443" },
			massed: { extraSshKeyName: null },
			tela: defaultRuntimeSettings().tela,
		});
	});
});

describe("mergeSettings", () => {
	test("composes runtime settings and secrets", () => {
		const runtime: RuntimeSettings = defaultRuntimeSettings();
		const secrets = new MemorySecretsStore();
		secrets.write("massedToken", "token");
		secrets.write("sshPrivateKey", SSH_PRIVATE_KEY);

		const settings = mergeSettings(runtime, secrets, SECRETS_DIR, null);
		expect(settings.web.publicOrigin).toBe("http://localhost");
		expect(settings.massed.token).toBe("token");
		expect(settings.tela).toEqual(defaultRuntimeSettings().tela);
		expect(settings.ssh.privateKeyPath).toBe("/control-test/secrets/ssh_key");
	});

	test("leaves absent secrets null", () => {
		const settings = mergeSettings(defaultRuntimeSettings(), new MemorySecretsStore(), SECRETS_DIR, null);
		expect(settings.massed.token).toBeNull();
		expect(settings.ssh.privateKeyPath).toBeNull();
		expect(settings.ssh.keyOwner).toBe("none");
		expect(settings.ssh.storedPublicKeyLine).toBeNull();
	});

	test("reports the control plane's own key when the stored key matches the recorded public line", async () => {
		const pair = await makeControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);

		const settings = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, pair.publicKeyLine);

		expect(settings.ssh.keyOwner).toBe("control-plane");
		expect(settings.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);
	});

	test("reports a stored key the control plane did not record as the operator's", async () => {
		const pair = await makeControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);

		const recorded = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, null);
		expect(recorded.ssh.keyOwner).toBe("operator");
		// The operator's key is still the key the control plane connects with, so the line a launch compares the vendor's entry against is derived from it too.
		expect(recorded.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);

		const replaced = mergeSettings(
			defaultRuntimeSettings(),
			secrets,
			SECRETS_DIR,
			(await makeControlKeyPair()).publicKeyLine,
		);
		expect(replaced.ssh.keyOwner).toBe("operator");
		expect(replaced.ssh.storedPublicKeyLine).toBe(pair.publicKeyLine);
	});

	test("leaves the derived line null for a stored key this build cannot read", () => {
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", SSH_PRIVATE_KEY);

		const settings = mergeSettings(defaultRuntimeSettings(), secrets, SECRETS_DIR, null);

		expect(settings.ssh.keyOwner).toBe("operator");
		expect(settings.ssh.storedPublicKeyLine).toBeNull();
	});

	test("reads the recorded public line from the settings store to decide ownership", async () => {
		const pair = await makeControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		const settingsStore = makeStore(makeConfigFiles(), secrets);
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");

		settingsStore.setControlKeyPublicLine(pair.publicKeyLine);

		expect(settingsStore.get().ssh.keyOwner).toBe("control-plane");
	});
});

describe("MemorySecretsStore", () => {
	test("writes, reads, lists, and removes secrets without touching disk", () => {
		const secrets = new MemorySecretsStore();
		expect(secrets.has("massedToken")).toBe(false);
		secrets.write("massedToken", "user_uuid.api_key");
		expect(secrets.has("massedToken")).toBe(true);
		expect(secrets.read("massedToken")).toBe("user_uuid.api_key");
		expect(secrets.list()).toEqual(["massedToken"]);

		secrets.remove("massedToken");
		expect(secrets.has("massedToken")).toBe(false);
		expect(secrets.read("massedToken")).toBeNull();
	});
});
