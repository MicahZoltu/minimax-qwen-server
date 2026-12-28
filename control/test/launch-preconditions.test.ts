import { describe, expect, test } from "bun:test";
import { imageReferenceRefusal, launchRefusal } from "../src/provisioner/launch-preconditions.ts";
import { unconfiguredSettingsWarnings } from "../src/settings.ts";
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

	test("returns null when the origin and the pinned image are configured", () => {
		expect(launchRefusal(makeSettings(), makeConstants())).toBeNull();
	});
});
