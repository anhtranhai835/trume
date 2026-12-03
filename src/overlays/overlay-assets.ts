import { readFileSync } from "node:fs";
import { skillIds } from "../core/skill-names.ts";
import { templateAssets } from "../core/template-assets.ts";
import { featureDocs, featureTemplateSource } from "../core/templates.ts";
import type { OverlayKind } from "./overlay-store.ts";

export { skillIds } from "../core/skill-names.ts";

export function bundledSkills(): URL {
	return new URL(
		import.meta.url.endsWith(".ts") ? "../../plugin/skills/" : "../skills/",
		import.meta.url,
	);
}

export function overlayAsset(kind: OverlayKind, id: string) {
	if (kind === "skill" && skillIds.has(id))
		return {
			kind,
			id,
			get base() {
				return readFileSync(new URL(`${id}/SKILL.md`, bundledSkills()), "utf8");
			},
		};
	if (kind === "template") {
		if (Object.hasOwn(templateAssets, id))
			return {
				kind,
				id,
				base: templateAssets[id as keyof typeof templateAssets],
			};
		const doc = id.startsWith("feature/") && id.slice("feature/".length);
		if (doc && Object.hasOwn(featureDocs, doc))
			return {
				kind,
				id,
				base: featureTemplateSource(doc as keyof typeof featureDocs),
			};
	}
	throw new Error(`Unknown ${kind} overlay asset: ${id}.`);
}
