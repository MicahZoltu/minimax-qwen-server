import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../src/db.ts";
import { MemorySecretsStore } from "../src/secrets.ts";
import { CONTROL_KEY_MARKER_KV_KEY } from "../src/constants.ts";
import { parseJsonText } from "../src/json.ts";
import {
	DbSettingsStore,
	SETTINGS_KV_KEY,
	defaultRuntimeSettings,
	mergeSettings,
	parseHuggingFaceLoraLink,
	placeholderOriginWarning,
	runtimeFromSettings,
	unconfiguredSettingsWarnings,
	validateRuntimeSettings,
} from "../src/settings.ts";
import type { SettingsKvStore } from "../src/settings.ts";
import type { RuntimeSettings, Settings } from "../src/types.ts";
import { makeControlKeyPair, makeSettings } from "./fakes.ts";

const SECRETS_DIR = "/control-test/secrets";
const SSH_PRIVATE_KEY = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const PUBLIC_ORIGIN_ERROR = /settings\.web\.publicOrigin must be an absolute http or https origin/;
const EXAMPLE_LORA_LINK =
	"https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors";
const TELA_DEFAULTS = {
	loraUrl: null,
	loraStrength: 1.0,
	sampler: "lcm",
	sigmaKnots: "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
	steps: null,
	shift: null,
	cfg: null,
};

class FlakyKvStore implements SettingsKvStore {
	private readonly values = new Map<string, string>();
	failWrites = false;

	getKv(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setKv(key: string, value: string): void {
		if (this.failWrites) throw new Error("kv write failed");
		this.values.set(key, value);
	}
}

function makeStore(secrets: MemorySecretsStore = new MemorySecretsStore()): DbSettingsStore {
	return new DbSettingsStore(
		store,
		secrets,
		SECRETS_DIR,
		defaultRuntimeSettings(),
	);
}

let store: Store;

beforeEach(() => {
	store = Store.open(":memory:");
});

describe("DbSettingsStore", () => {
	test("seeds the built-in runtime defaults on a fresh database", () => {
		const settingsStore = makeStore();
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "http://localhost" },
			massed: { extraSshKeyName: null },
			tela: TELA_DEFAULTS,
		});
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(JSON.stringify(settingsStore.runtime()));

		const reopened = makeStore();
		expect(reopened.runtime()).toEqual(settingsStore.runtime());
	});

	test("updates runtime settings and validates the merged document", () => {
		const settingsStore = makeStore();
		const next = settingsStore.update({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
		});
		expect(next.web.publicOrigin).toBe("https://control.example");
		expect(next.massed.extraSshKeyName).toBe("laptop");

		const reopened = makeStore();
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
			tela: TELA_DEFAULTS,
		});
	});

	test("leaves the stored document unchanged when a patch is invalid", () => {
		const settingsStore = makeStore();
		const storedBefore = store.getKv(SETTINGS_KV_KEY);
		expect(() => settingsStore.update({ web: { publicOrigin: "not-an-origin" } })).toThrow(PUBLIC_ORIGIN_ERROR);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(storedBefore);
		expect(settingsStore.runtime()).toEqual(defaultRuntimeSettings());
	});

	test("keeps the previous cache when persisting an update fails", () => {
		const kv = new FlakyKvStore();
		const settingsStore = new DbSettingsStore(
			kv,
			new MemorySecretsStore(),
			SECRETS_DIR,
			defaultRuntimeSettings(),
		);
		const previous = settingsStore.update({ web: { publicOrigin: "https://control.example" } });
		const storedBefore = kv.getKv(SETTINGS_KV_KEY);

		kv.failWrites = true;
		expect(() => settingsStore.update({ massed: { extraSshKeyName: "laptop" } })).toThrow(
			"kv write failed",
		);

		expect(settingsStore.runtime()).toEqual(previous);
		expect(kv.getKv(SETTINGS_KV_KEY)).toBe(storedBefore);
	});
});

describe("stored legacy settings", () => {
	test("reads only the retained keys from an existing stored document", () => {
		const legacy = {
			web: { publicOrigin: "https://control.example", sessionHours: 168 },
			massed: {
				baseUrl: "https://vm.example/api/v1",
				productName: "gpu_1x_pro_6000_blackwell",
				imageId: 7,
				imageName: "tela-runtime",
				extraSshKeyName: "laptop",
			},
			queue: { concurrency: 1, maxDepth: 1000 },
			artifacts: { models: { source: "massed-persistent" } },
		};
		store.setKv(SETTINGS_KV_KEY, JSON.stringify(legacy));
		const settingsStore = makeStore();
		expect(settingsStore.runtime()).toEqual({
			web: { publicOrigin: "https://control.example" },
			massed: { extraSshKeyName: "laptop" },
			tela: TELA_DEFAULTS,
		});
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(JSON.stringify(legacy));
	});

	test("rejects a stored document that is not valid JSON without overwriting it", () => {
		const corrupt = "{not json";
		store.setKv(SETTINGS_KV_KEY, corrupt);
		expect(() => makeStore()).toThrow(/not valid JSON/);
		expect(store.getKv(SETTINGS_KV_KEY)).toBe(corrupt);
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
		expect(() => validateRuntimeSettings(bareHost, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
		expect(() => validateRuntimeSettings(relativePath, defaults)).toThrow(
			/settings\.web\.publicOrigin/,
		);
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
			expect(() => validateRuntimeSettings(patch, defaults)).toThrow(PUBLIC_ORIGIN_ERROR);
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

	const refusals: Array<[string, string]> = [
		["https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors", "huggingface.co"],
		["http://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors", "https"],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/../pika.safetensors", ".."],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika..v2.safetensors", ".."],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.bin", ".safetensors"],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main", "huggingface.co/<owner>/<repo>"],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/raw/main/loras/pika.safetensors", "huggingface.co/<owner>/<repo>"],
		["https://huggingface.co/Comfy-Org/..H3/blob/main/loras/pika.safetensors", "plausible"],
		["https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors?x=1", "query"],
	];
	for (const [link, fragment] of refusals) {
		test(`refuses ${link}`, () => {
			const parsed = parseHuggingFaceLoraLink(link);
			if (parsed.kind !== "invalid") throw new Error("expected the link to be refused");

			expect(parsed.message).toContain(fragment);
		});
	}
});

describe("validateRuntimeSettings tela", () => {
	test("stores a blank LoRA link as null and keeps the defaults", () => {
		const validated = validateRuntimeSettings({ tela: { loraUrl: "  " } }, defaultRuntimeSettings());

		expect(validated.tela).toEqual(TELA_DEFAULTS);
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
			).toThrow(/settings\.tela\.steps must be a positive whole number/);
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
			).toThrow(/settings\.tela\.shift must be two finite numbers above zero separated by \//);
		}
		expect(() =>
			validateRuntimeSettings({ tela: { shift: "-12/3" } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.shift must not start with -/);
		expect(() =>
			validateRuntimeSettings({ tela: { shift: "12/3\n" } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.shift must not contain control characters/);
		expect(() =>
			validateRuntimeSettings(
				{ tela: { shift: `${"1".repeat(600)}/${"2".repeat(600)}` } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.shift must be at most 1024 characters/);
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
			).toThrow(/settings\.tela\.cfg must be a finite number above zero/);
		}
	});

	test("refuses steps beside a sigma schedule because upstream reads --knots and --steps as mutually exclusive", () => {
		expect(() =>
			validateRuntimeSettings(
				{ tela: { steps: 28, sigmaKnots: "1.0,0.0" } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.steps and settings\.tela\.sigmaKnots must not both be set/);

		expect(() =>
			validateRuntimeSettings({ tela: { steps: 28 } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.steps and settings\.tela\.sigmaKnots must not both be set/);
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

		expect(() => validateRuntimeSettings(patch, defaultRuntimeSettings())).toThrow(
			/settings\.tela\.loraUrl must be an absolute https URL on huggingface\.co/,
		);
	});

	test("refuses a strength that is not a finite number above zero", () => {
		for (const loraStrength of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraStrength } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraStrength must be a finite number above zero/);
		}
	});

	test("refuses a strength sent as text that is blank, non-numeric, or not above zero", () => {
		for (const loraStrength of ["", "   ", "abc", "0", "-1", "1e999", "0x10", "Infinity", "1,5"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraStrength } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraStrength must be a finite number above zero/);
		}
	});

	test("refuses knots that are not at least two comma-separated finite numbers", () => {
		for (const sigmaKnots of ["1.0", "1.0,abc", "1.0,", "1.0, 0.0, "]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots must be at least two comma-separated finite numbers/);
		}
	});

	test("refuses an over-long launch value, a hexadecimal knot, and a launch value that starts with -", () => {
		const long = "lcm".repeat(400);
		const longKnots = Array.from({ length: 400 }, () => "0.5").join(",");

		expect(() =>
			validateRuntimeSettings({ tela: { sampler: long } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.sampler must be at most 1024 characters/);

		expect(() =>
			validateRuntimeSettings({ tela: { sigmaKnots: longKnots } }, defaultRuntimeSettings()),
		).toThrow(/settings\.tela\.sigmaKnots must be at most 1024 characters/);

		expect(() =>
			validateRuntimeSettings(
				{ tela: { loraUrl: `https://huggingface.co/${long}/MiniMax-H3/blob/main/loras/pika.safetensors` } },
				defaultRuntimeSettings(),
			),
		).toThrow(/settings\.tela\.loraUrl must be at most 1024 characters/);

		for (const sigmaKnots of ["0x10,0x20", "1.0,0b1", "1.0,Infinity", "1.0,1e999"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots must be at least two comma-separated finite numbers/);
		}

		for (const sigmaKnots of ["-1.0,0.0", "-1e-3,0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots must not start with -/);
		}

		for (const sampler of ["-lcm", "--sampler"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler must not start with -/);
		}
	});

	test("refuses control characters in the sampler, sigma knots, and LoRA link before they are parsed or stored", () => {
		for (const sampler of ["lcm\n--extra", "lcm\r", "lcm\u0000", "lcm\u0080"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler must not contain control characters/);
		}
		for (const sigmaKnots of ["1.0,0.0\n", "1.0,0.0\r", "1.0,\t0.0", "1.0,\u009f0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots must not contain control characters/);
		}
		for (const loraUrl of [
			EXAMPLE_LORA_LINK.replace("loras/", "lo\tras/"),
			EXAMPLE_LORA_LINK.replace("loras/", "lo\nas/"),
			`${EXAMPLE_LORA_LINK}\n`,
			`${EXAMPLE_LORA_LINK}\u009f`,
		]) {
			expect(() =>
				validateRuntimeSettings({ tela: { loraUrl } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.loraUrl must not contain control characters/);
		}
	});

	test("refuses spaces, quotes, and shell metacharacters in the sampler and sigma knots", () => {
		for (const sampler of ["lc m", "lcm'", 'lcm"', "lcm|id", "lcm;rm", "lcm$x"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sampler } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sampler must contain only letters, digits, dots, dashes, and underscores/);
		}
		for (const sigmaKnots of ["1.0,0.0;rm", "1.0,0.0|id", "1.0,0.0'", '1.0,0.0"', "1.0,$0.0"]) {
			expect(() =>
				validateRuntimeSettings({ tela: { sigmaKnots } }, defaultRuntimeSettings()),
			).toThrow(/settings\.tela\.sigmaKnots must be at least two comma-separated finite numbers/);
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
		expect(warnings[0]).toContain("session cookie");
		expect(warnings[0]).toContain("Tela links");
	});

	test("accepts a plain http origin on loopback, which is the machine the control plane runs on", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = "http://localhost:8080";
		expect(unconfiguredSettingsWarnings(settings)).toEqual([]);
	});
});

// The shipped placeholder clears the launch precondition like any other loopback origin, so a deployment that never set an origin needs one line to notice instead of minting `http://localhost` links in silence; it warns rather than refuses, because the workstation run the placeholder is right for keeps launching.
describe("placeholderOriginWarning", () => {
	test("warns when the stored origin is still the shipped placeholder on a listener reachable from elsewhere", () => {
		const settings: Settings = makeSettings();
		settings.web.publicOrigin = defaultRuntimeSettings().web.publicOrigin;

		const warning = placeholderOriginWarning(settings, "0.0.0.0");

		if (warning === null) throw new Error("expected the placeholder origin to warn");
		expect(warning).toContain("settings.web.publicOrigin");
		expect(warning).toContain("http://localhost");
		expect(warning).toContain("Tela links");
	});

	test("says nothing for a configured origin or a listener on loopback", () => {
		const placeholder: Settings = makeSettings();
		placeholder.web.publicOrigin = defaultRuntimeSettings().web.publicOrigin;
		expect(placeholderOriginWarning(placeholder, "127.0.0.1")).toBeNull();

		expect(
			placeholderOriginWarning(makeSettings({ web: { publicOrigin: "https://control.example" } }), "0.0.0.0"),
		).toBeNull();
	});
});

describe("runtimeFromSettings", () => {
	test("drops secrets and derived fields", () => {
		const runtime = runtimeFromSettings(makeSettings());
		expect(runtime).toEqual({
			web: { publicOrigin: "https://control.example:8443" },
			massed: { extraSshKeyName: null },
			tela: TELA_DEFAULTS,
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
		expect(settings.tela).toEqual(TELA_DEFAULTS);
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

	test("reads the recorded public line from the kv row to decide ownership", async () => {
		const pair = await makeControlKeyPair();
		const secrets = new MemorySecretsStore();
		secrets.write("sshPrivateKey", pair.privateKeyPem);
		const settingsStore = new DbSettingsStore(
			store,
			secrets,
			SECRETS_DIR,
			defaultRuntimeSettings(),
		);
		expect(settingsStore.get().ssh.keyOwner).toBe("operator");

		store.setKv(CONTROL_KEY_MARKER_KV_KEY, pair.publicKeyLine);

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
