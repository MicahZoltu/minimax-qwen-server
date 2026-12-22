import { resolve, sep } from "node:path";
import type { Output } from "./types.ts";

export function confinePath(root: string, target: string): string | null {
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(target);
	if (resolvedTarget === resolvedRoot) return null;
	if (!resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) return null;
	return resolvedTarget;
}

// The one confinement check the routes and the output modules apply to a stored output path, so a stored path can never address a file outside the outputs directory.
export function confinedOutputPath(outputsDir: string, output: Output): string | null {
	if (output.localPath === null) return null;
	return confinePath(outputsDir, output.localPath);
}
