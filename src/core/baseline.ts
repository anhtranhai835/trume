import { existsSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./hash.ts";
import { backlogEntries } from "./inputs.ts";
import {
	baselineFile,
	migrationEvidence,
	migrationUnits,
	readBaselineDocument,
} from "./migration-baseline.ts";
import { sectionBodies } from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import { skillName } from "./skill-names.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "./state.ts";
import { projectTemplate } from "./template-assets.ts";
import type { StopDecision } from "./workflow.ts";

export { baselineFile };

const designFile = "DESIGN.md";
const required = [
	"Stack and Commands",
	"Module Map",
	"Existing Test State",
	"Tech Debt and Risks",
	"UI Inventory",
	"Feature Backlog",
];

export function renderInheritBaseline(
	root: string,
	name: string,
	date: string,
	readTemplate = projectTemplate,
): string {
	return readTemplate(root, "baseline/inherit")
		.replace("{project name}", () => name)
		.replace("{YYYY-MM-DD}", date);
}

function designPaths(
	root: string,
	config: ReturnType<typeof readProjectConfig>,
) {
	return [
		...new Set([
			designFile,
			...projectRepos(root, config).map(
				(repo) => `${repo.prefix}${designFile}`,
			),
		]),
	];
}

type BaselineEvidence = ReturnType<typeof migrationEvidence> & {
	legacyVersion?: string;
};

export function baselineEvidence(root: string, mode: string): BaselineEvidence {
	if (mode === "migration") return migrationEvidence(root);
	const content = readBaselineDocument(root, baselineFile);
	const sections = sectionBodies(content);
	const problems = required
		.filter((name) => !sections.get(name))
		.map((name) => `fill ## ${name}`);
	const inventory = sections.get("UI Inventory");
	const ui = inventory
		?.match(/^\s*-\s*UI:\s*(present|none)\s*$/im)?.[1]
		?.toLowerCase();
	const config = readProjectConfig(root);
	const paths = designPaths(root, config);
	const designs =
		ui === "present"
			? paths
					.map((path) => [path, readBaselineDocument(root, path)] as const)
					.filter(([, text]) => text.replace(/<!--[\s\S]*?-->/g, "").trim())
			: [];
	if (inventory && !ui)
		problems.push("mark UI as present or none in UI Inventory");
	if (ui === "present" && !designs.length)
		problems.push(
			config.repos
				? "document the existing UI in <repo>/DESIGN.md (or DESIGN.md)"
				: "document the existing UI in DESIGN.md",
		);
	const backlog = sections.get("Feature Backlog");
	// The same reader as trume next: approve only entries it can open.
	if (backlog && !backlogEntries(backlog).length)
		problems.push(
			"list at least one F-numbered feature with a name in Feature Backlog",
		);
	if (
		(sections.get("Open Questions") ?? "")
			.split(/\r?\n/)
			.some((line) => !/^\s*(?:[-*]\s*)?(?:none\.?|n\/a\.?)?\s*$/i.test(line))
	) {
		problems.push("resolve all Open Questions");
	}
	const versionFor = (text: string) => sha256(JSON.stringify([text, designs]));
	return {
		problems,
		targets: [baselineFile, ...designs.map(([path]) => path)],
		content,
		version: versionFor(content),
		versionFor,
		legacyVersion: paths.some(
			(path) => path !== designFile && existsSync(join(root, path)),
		)
			? undefined
			: sha256(
					JSON.stringify([
						content,
						designs.find(([path]) => path === designFile)?.[1] ?? "",
					]),
				),
	};
}

export function baselineApproved(
	proof: BaselineEvidence,
	approval?: string,
): boolean {
	return (
		!proof.problems.length &&
		approval !== undefined &&
		(approval === proof.version || approval === proof.legacyVersion)
	);
}

export function approveBaseline(
	root: string,
	checkReview?: import("./user-turn.ts").CheckDocumentReview,
): string {
	const { parent } = readState(stateFilePath(root));
	if (parent)
		throw new Error(
			`Update and approve the baseline in the main checkout (${parent.root}).`,
		);
	const mode = readProjectConfig(root).mode;
	if (mode !== "inherit" && mode !== "migration")
		throw new Error(
			"Baseline approval applies to Inherit and Migration projects.",
		);
	const label = mode === "inherit" ? "Inherit" : "Migration";
	const proof = baselineEvidence(root, mode);
	if (proof.problems.length)
		throw new Error(`Baseline is incomplete: ${proof.problems.join("; ")}.`);
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		checkReview?.(baselineFile, proof.version);
		state.baselineApproval = proof.version;
	});
	appendTaskAudit(root, {
		action: "approve",
		taskId: "-",
		reason: `approved the ${label} baseline after review`,
		targets: proof.targets,
	});
	return `trume: approved the ${label} baseline after review`;
}

export function requireBaseline(root: string, featureId?: string): void {
	const mode = readProjectConfig(root).mode;
	if (mode !== "inherit" && mode !== "migration") return;
	const state = readState(stateFilePath(root));
	const proof = baselineEvidence(root, mode);
	if (!baselineApproved(proof, state.baselineApproval)) {
		throw new Error(
			`Complete ${baselineFile}, run the independent reviewer, then run trume approve baseline on a pass before opening a feature.`,
		);
	}
	if (
		mode === "migration" &&
		featureId &&
		!migrationUnits(root, featureId).length
	)
		throw new Error(
			`Map at least one migration unit to ${featureId} in the backlog and unit-map.md, then approve the baseline.`,
		);
}

function pendingBaseline(root: string, state: RuntimeState) {
	if (state.feature && state.feature.phase !== "closed") return undefined;
	const { mode, install } = readProjectConfig(root);
	if (mode !== "inherit" && mode !== "migration") return undefined;
	const proof = baselineEvidence(root, mode);
	return baselineApproved(proof, state.baselineApproval)
		? undefined
		: { ...proof, mode, install };
}

export function baselineContext(
	root: string,
	state: RuntimeState,
): string | undefined {
	const proof = pendingBaseline(root, state);
	if (!proof) return undefined;
	const label = proof.mode === "migration" ? "Migration" : "Inherit";
	return proof.problems.length
		? `trume: ${label} BASELINE (skill ${skillName("research", proof.install)}): scan the existing project and fill ${baselineFile}. ${proof.problems.join("; ")}. Resolve decisions from the evidence and ask short, plain questions only where needed.`
		: `trume: ${label} BASELINE is ready for review.\nNext: Run the independent reviewer on ${proof.targets.join(" and ")}. Fix and re-review any issues. On a pass, run trume approve baseline and relay its notice.`;
}

export function baselineStop(root: string): StopDecision | undefined {
	const state = readState(stateFilePath(root));
	const proof = pendingBaseline(root, state);
	if (!proof || proof.problems.length || state.baselineAsked === proof.version)
		return undefined;
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (latest) => {
		latest.baselineAsked = proof.version;
	});
	const reason = baselineContext(root, state);
	return reason ? { type: "continue", reason } : undefined;
}
