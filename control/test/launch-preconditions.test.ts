import { describe, expect, test } from "bun:test";
import { imageReferenceRefusal, launchRefusal } from "../src/provisioner/launch-preconditions.ts";
import { defaultRuntimeSettings, unconfiguredSettingsWarnings } from "../src/settings.ts";
import { makeConstants, makeSettings } from "./fakes.ts";

const DIGEST = "a".repeat(64);

describe("imageReferenceRefusal", () => {
	test("accepts a digest-pinned reference with and without a tag", () => {
		expect(imageReferenceRefusal(`ghcr.io/micahzoltu/tela:latest@sha256:${DIGEST}`)).toBeNull();
		expect(imageReferenceRefusal(`ghcr.io/micahzoltu/tela@sha256:${DIGEST}`)).toBeNull();
	});

	test("refuses an empty reference", () => {
		expect(imageReferenceRefusal("")).toBe("engine image reference is empty");
	});

	test("refuses a reference containing whitespace", () => {
		expect(imageReferenceRefusal(` ghcr.io/micahzoltu/tela@sha256:${DIGEST}`)).toBe(
			"engine image reference contains whitespace",
		);
		expect(imageReferenceRefusal(`ghcr.io/micahzoltu/tela @sha256:${DIGEST}`)).toBe(
			"engine image reference contains whitespace",
		);
	});

	test("refuses a bare tag that is not pinned by digest", () => {
		expect(imageReferenceRefusal("ghcr.io/micahzoltu/tela:latest")).toBe(
			"engine image reference is not digest-pinned",
		);
	});

	test("refuses a digest with no image name before it", () => {
		expect(imageReferenceRefusal(`@sha256:${DIGEST}`)).toBe(
			"engine image reference is missing an image name",
		);
	});

	test("refuses a digest whose hex is the wrong length", () => {
		expect(imageReferenceRefusal("ghcr.io/micahzoltu/tela@sha256:abc")).toBe(
			"engine image digest must be 64 lowercase hex characters",
		);
		expect(imageReferenceRefusal(`ghcr.io/micahzoltu/tela@sha256:${"a".repeat(63)}`)).toBe(
			"engine image digest must be 64 lowercase hex characters",
		);
	});

	test("refuses an uppercase hex digest", () => {
		expect(imageReferenceRefusal(`ghcr.io/micahzoltu/tela@sha256:${"A".repeat(64)}`)).toBe(
			"engine image digest must be 64 lowercase hex characters",
		);
	});
});

describe("launchRefusal", () => {
	test("returns the unconfigured public origin warning unchanged", () => {
		const settings = makeSettings({ web: { publicOrigin: "http://localhost" } });
		const warning = unconfiguredSettingsWarnings(settings)[0];
		if (warning === undefined) throw new Error("expected an unconfigured settings warning");
		expect(launchRefusal(settings, makeConstants())).toBe(warning);
	});

	test("returns the image refusal when the origin is configured and the image is not pinned", () => {
		const constants = makeConstants({
			host: { ...makeConstants().host, telaImage: "ghcr.io/micahzoltu/tela:latest" },
		});
		expect(launchRefusal(makeSettings(), constants)).toBe(
			"engine image reference is not digest-pinned",
		);
	});

	test("reports the unconfigured origin before the image when both fail", () => {
		const settings = makeSettings({ web: { publicOrigin: "http://localhost" } });
		const constants = makeConstants({
			host: { ...makeConstants().host, telaImage: "ghcr.io/micahzoltu/tela:latest" },
		});
		const warning = unconfiguredSettingsWarnings(settings)[0];
		if (warning === undefined) throw new Error("expected an unconfigured settings warning");
		expect(launchRefusal(settings, constants)).toBe(warning);
	});

	test("refuses a stored LoRA link that cannot be normalized with the settings path", () => {
		const settings = makeSettings({
			tela: {
				...defaultRuntimeSettings().tela,
				loraUrl: "https://example.com/Comfy-Org/MiniMax-H3/blob/main/loras/pika.safetensors",
			},
		});
		const refusal = launchRefusal(settings, makeConstants());
		if (refusal === null) throw new Error("expected the stored LoRA link to refuse the launch");
		expect(refusal).toBe("settings.tela.loraUrl must be an absolute https URL on huggingface.co");
	});

	test("returns null when the origin, the pinned image, and the LoRA link are configured", () => {
		const settings = makeSettings({
			tela: {
				...defaultRuntimeSettings().tela,
				loraUrl: "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
			},
		});
		expect(launchRefusal(settings, makeConstants())).toBeNull();
	});

	test("refuses stored steps beside a sigma schedule with the shared settings message", () => {
		const settings = makeSettings({
			tela: {
				...defaultRuntimeSettings().tela,
				steps: 28,
				sigmaKnots: "1.0,0.0",
			},
		});

		expect(launchRefusal(settings, makeConstants())).toBe(
			"settings.tela.steps and settings.tela.sigmaKnots must not both be set",
		);
	});

	test("returns null for a recipe with steps and no sigma schedule", () => {
		const settings = makeSettings({
			tela: {
				...defaultRuntimeSettings().tela,
				loraUrl: "https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/pika_h3_flex_ref2va_v1_bf16.safetensors",
				sampler: "euler",
				sigmaKnots: null,
				steps: 28,
				shift: "12/3",
				cfg: 3.5,
			},
		});

		expect(launchRefusal(settings, makeConstants())).toBeNull();
	});

	test("returns null when the origin and the pinned image are configured", () => {
		expect(launchRefusal(makeSettings(), makeConstants())).toBeNull();
	});
});
