import { resolve, sep } from "node:path";

export function confinePath(root: string, target: string): string | null {
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(target);
	if (resolvedTarget === resolvedRoot) return null;
	if (!resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) return null;
	return resolvedTarget;
}
