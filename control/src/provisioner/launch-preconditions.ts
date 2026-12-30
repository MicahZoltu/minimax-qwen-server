import type { ControlConstants } from "../constants.ts";
import { parseHuggingFaceLoraLink, telaStepsKnotsRefusal, unconfiguredSettingsWarnings } from "../settings.ts";
import type { Settings } from "../types.ts";

const DIGEST_HEX = /^[0-9a-f]{64}$/;

export function imageReferenceRefusal(reference: string): string | null {
	if (reference.length === 0) return "engine image reference is empty";
	if (/\s/.test(reference)) return "engine image reference contains whitespace";
	const separator = reference.lastIndexOf("@sha256:");
	if (separator === -1) return "engine image reference is not digest-pinned";
	if (separator === 0) return "engine image reference is missing an image name";
	const digest = reference.slice(separator + "@sha256:".length);
	if (!DIGEST_HEX.test(digest)) return "engine image digest must be 64 lowercase hex characters";
	return null;
}

// Probing the public origin over the network would refuse working deployments behind hairpin NAT, and whether the registry serves the image is knowable only at boot, so a launch checks only local configuration facts here.
export function launchRefusal(settings: Settings, constants: ControlConstants): string | null {
	const [firstWarning] = unconfiguredSettingsWarnings(settings);
	if (firstWarning !== undefined) return firstWarning;
	const loraUrl = settings.tela.loraUrl;
	if (loraUrl !== null) {
		const parsed = parseHuggingFaceLoraLink(loraUrl);
		if (parsed.kind === "invalid") return `settings.tela.loraUrl ${parsed.message}`;
	}
	const telaRefusal = telaStepsKnotsRefusal(settings.tela);
	if (telaRefusal !== null) return telaRefusal;
	return imageReferenceRefusal(constants.host.telaImage);
}
