import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "../src/remote/ssh.ts";

const ENV_SH = join(import.meta.dir, "..", "..", "host", "env.sh");

function volumePopulated(volume: string, extra: Record<string, string> = {}): boolean {
	const exports = Object.entries({
		PERSISTENT_MOUNT: volume,
		VOLUME_NAME: "h3-artifacts",
		IMAGE_TARBALL: "sglang.tar",
		COMFY_IMAGE_TARBALL: "comfy.tar",
		...extra,
	}).map(([key, value]) => `export ${key}=${shellQuote(value)}`);
	const script = [
		"set -euo pipefail",
		...exports,
		`source ${shellQuote(ENV_SH)}`,
		"if volume_is_populated; then exit 0; else exit 1; fi",
	].join("\n");
	const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
	return result.status === 0;
}

function populateVolume(root: string, options: { encoder?: boolean; images?: boolean } = {}): void {
	mkdirSync(join(root, "models", "MiniMax-H3"), { recursive: true });
	mkdirSync(join(root, "models", "Qwen-Image-2.1"), { recursive: true });
	if (options.encoder !== false) {
		mkdirSync(join(root, "models", "Qwen3-VL-32B-FP8"), { recursive: true });
	}
	writeFileSync(
		join(root, "manifest.json"),
		JSON.stringify({ version: 1, populated_at: "2026-01-01T00:00:00Z" }),
	);
	if (options.images !== false) {
		mkdirSync(join(root, "images"), { recursive: true });
		writeFileSync(join(root, "images", "sglang.tar"), "x");
		writeFileSync(join(root, "images", "comfy.tar"), "x");
	}
}

let dir: string;
let volume: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "control-bootstrap-"));
	volume = join(dir, "persistent");
	mkdirSync(volume, { recursive: true });
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("volume_is_populated", () => {
	test("is false for an empty volume", () => {
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "1" })).toBe(false);
	});

	test("is true when the manifest, models, and image tarballs are present", () => {
		populateVolume(volume);
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "1" })).toBe(true);
	});

	test("is false when the text encoder is required but missing", () => {
		populateVolume(volume, { encoder: false });
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "1" })).toBe(false);
	});

	test("ignores the text encoder when FP8 is disabled", () => {
		populateVolume(volume, { encoder: false });
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "0" })).toBe(true);
	});

	test("is false when an image tarball is missing", () => {
		populateVolume(volume);
		rmSync(join(volume, "images", "comfy.tar"));
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "1" })).toBe(false);
	});

	test("is false when the manifest is missing", () => {
		populateVolume(volume);
		rmSync(join(volume, "manifest.json"));
		expect(volumePopulated(volume, { H3_TEXT_ENCODER_FP8: "1" })).toBe(false);
	});
});
