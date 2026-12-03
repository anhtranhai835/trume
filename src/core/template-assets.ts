import { effectiveOverlay } from "../overlays/overlay-store.ts";
import architecture from "../templates/architecture.md" with { type: "text" };
import inherit from "../templates/baseline/inherit.md" with { type: "text" };
import migration from "../templates/baseline/migration.md" with {
	type: "text",
};
import design from "../templates/feature/04-design/design.md" with {
	type: "text",
};
import grill from "../templates/feature/04-design/grill-ui.md" with {
	type: "text",
};
import deviationLog from "../templates/migration/deviation-log.md" with {
	type: "text",
};
import legacySemantics from "../templates/migration/legacy-semantics.md" with {
	type: "text",
};
import parityEvidence from "../templates/migration/parity-evidence.md" with {
	type: "text",
};
import unitMap from "../templates/migration/unit-map.md" with { type: "text" };
import workspaceReadme from "../templates/workspace-README.md" with {
	type: "text",
};

export const templateAssets = {
	architecture,
	"baseline/inherit": inherit,
	"baseline/migration": migration,
	"feature/design": design,
	"feature/grill-ui": grill,
	"migration/deviation-log": deviationLog,
	"migration/legacy-semantics": legacySemantics,
	"migration/parity-evidence": parityEvidence,
	"migration/unit-map": unitMap,
	"workspace-readme": workspaceReadme,
} as const;

export function projectTemplate(
	root: string,
	id: keyof typeof templateAssets,
	previewRebase?: (path: string) => void,
) {
	return effectiveOverlay(
		root,
		{ kind: "template", id, base: templateAssets[id] },
		previewRebase,
	);
}
