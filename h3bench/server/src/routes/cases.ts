import type { AppContext } from "../context.ts";
import { json, type Router } from "../router.ts";

export function registerCaseRoutes(router: Router, ctx: AppContext): void {
	router.add("GET", "/api/cases", () => {
		if (ctx.cases === null) return json({ error: "case service unavailable" }, 503);
		const manifest = ctx.cases.manifest();
		return json({ items: manifest.cases, generatedAt: manifest.generatedAt });
	});

	router.add("POST", "/api/cases/rescan", async () => {
		if (ctx.cases === null) return json({ error: "case service unavailable" }, 503);
		return json(await ctx.cases.scan());
	});

	router.add("POST", "/api/cases/upload", async (req) => {
		if (ctx.cases === null) return json({ error: "case service unavailable" }, 503);
		const form = await req.formData();
		const files: { name: string; bytes: Uint8Array }[] = [];
		for (const field of ["files", "files[]"]) {
			for (const entry of form.getAll(field)) {
				if (entry instanceof File) {
					files.push({ name: entry.name, bytes: new Uint8Array(await entry.arrayBuffer()) });
				}
			}
		}
		return json({ items: await ctx.cases.uploadZips(files) });
	});
}
