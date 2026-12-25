import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HookCli } from "../hooks/types.ts";
import { isInheritedSource } from "./characterize.ts";
import { designEvidence, designReference } from "./design.ts";
import { foundationProblems } from "./foundation.ts";
import { gitOutput } from "./git.ts";
import { matchesHash, sha256 } from "./hash.ts";
import {
	duplicateSourceIds,
	inputResearchGuide,
	inputSources,
} from "./inputs.ts";
import { parityDirectory, runtimeEscalation, stagePath } from "./layout.ts";
import {
	approvedSpecRevision,
	decisionRows,
	edgeCaseProblems,
	parsePlan,
	sectionBodies,
	specProblems,
	specReqs,
} from "./plan.ts";
import {
	type InstallMode,
	type ProjectConfig,
	readProjectConfig,
} from "./project.ts";
import { projectRepos } from "./repos.ts";
import { skillName } from "./skill-names.ts";
import { type Feature, maxAttempts } from "./state.ts";
import { type FeatureDoc, featureDocs, renderFeatureDoc } from "./templates.ts";
import { specReviewVersion, specVersionApproved } from "./user-turn.ts";
import { documentOrder as docOrder } from "./workflow.ts";

export const approvalDocs: FeatureDoc[] = ["spec"];

function hasSource(root: string, config: ProjectConfig): boolean {
	const source =
		/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|dart|vue|svelte|c|cc|cpp|h|scala|exs?|lua|zig|html|css|sql)$/i;
	function walk(dir: string, prefix: string): boolean {
		return readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const file = prefix + entry.name;
			if (
				entry.name.startsWith(".") ||
				["node_modules", "trume", "vendor", "dist"].includes(entry.name)
			)
				return false;
			return entry.isDirectory()
				? walk(join(dir, entry.name), `${file}/`)
				: entry.isFile() &&
						source.test(file) &&
						isInheritedSource(file, config);
		});
	}
	return projectRepos(root, config).some((repo) => {
		if (!existsSync(repo.dir)) return false;
		const files = gitOutput(repo.dir, [
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
		]);
		if (!files) return walk(repo.dir, repo.prefix);
		return files
			.toString("utf8")
			.split("\0")
			.some(
				(file) =>
					file &&
					source.test(file) &&
					isInheritedSource(repo.prefix + file, config) &&
					existsSync(join(repo.dir, file)),
			);
	});
}

const phaseGuide: Record<FeatureDoc, string> = {
	research:
		"Cite findings and feasibility constraints. Record candidate approaches for Brainstorm.",
	brainstorm:
		"Use the research evidence to compare two viable approaches and recommend one. Record the decisions still open under Questions for GRILL, then advance to Grill in the same turn.",
	grill:
		"Start with Questions for GRILL in Brainstorm, or in Research for an older feature. Resolve decisions from docs, code and reversible defaults. Ask only genuinely hard product, UX, data or risk decisions in short plain-word rounds, with a recommendation and reason. Record agent decisions and sources in the Decisions table.",
	spec: "write the goal, user stories, REQ-n requirements, interface contracts, scope, Definition of Done and Changelog. Include Screens for UI features and settle all open questions.",
	plan: "split the spec into tasks (### T01 …) with REQ, Files, Depends and an Edge test checklist for every REQ.",
};

// Required sections that have no text outside guidance comments.
export function missingSections(
	content: string,
	required: readonly string[],
): string[] {
	const sections = sectionBodies(content);
	return required.filter((section) => !sections.get(section));
}

export function missingSourceCitations(
	root: string,
	feature: Feature,
	spec: string,
): string[] {
	const cited =
		(sectionBodies(spec).get("Sources") ?? "").match(/\bSRC-\d+\b/gi) ?? [];
	return inputSources(root, feature.id).used.flatMap(([id]) =>
		id && !cited.some((citation) => citation.toUpperCase() === id.toUpperCase())
			? [id]
			: [],
	);
}

// Code checks beyond "filled" for the docs that have them.
export function docProblems(
	projectRoot: string,
	feature: Feature,
	doc: FeatureDoc,
	content: string,
): string[] {
	if (doc === "grill" && !feature.legacySpec && !decisionRows(content).length)
		return ["Decisions needs at least one row with a valid source"];
	if (doc === "spec") {
		const problems = specProblems(content, {
			legacy: feature.legacySpec === true,
			previous:
				feature.specRevision ??
				(feature.approvals?.spec
					? approvedSpecRevision("", feature.approvals.spec)
					: undefined),
		});
		for (const id of missingSourceCitations(projectRoot, feature, content))
			problems.push(`Sources must cite ${id}`);
		problems.push(...duplicateSourceIds(projectRoot));
		if (
			feature.revisionRequired &&
			feature.specRevision?.hash === sha256(content)
		)
			problems.push(
				"Update the spec and append a Changelog row before approving this revision",
			);
		return problems;
	}
	if (doc === "plan") {
		const ids = specReqs(readDoc(projectRoot, feature, "spec"));
		const { tasks, problems } = parsePlan(content, ids, feature.layeredPlan);
		return [...problems, ...edgeCaseProblems(tasks, feature.tasks)];
	}
	return [];
}

export function missingDocSections(
	feature: Feature,
	doc: FeatureDoc,
	content: string,
) {
	const legacyRequired =
		doc === "spec" && feature.legacySpec
			? ["Goal", "Requirements", "Out of Scope"]
			: doc === "plan"
				? ["Tasks"]
				: featureDocs[doc].sections;
	const required = feature.layeredPlan
		? doc === "spec"
			? ["Problem", "Examples", ...legacyRequired]
			: featureDocs[doc].sections
		: legacyRequired;
	// Old research docs have a handoff subsection; it ends at the next
	// heading of level 1-3 so it never hides a later section.
	const checked =
		doc === "research"
			? content.replace(
					/^### Questions for GRILL[ \t]*\r?$[\s\S]*?(?=^#{1,3} |(?![\s\S]))/m,
					"",
				)
			: content;
	return missingSections(checked, required);
}

export function docPath(
	projectRoot: string,
	feature: Feature,
	doc: FeatureDoc,
) {
	return join(projectRoot, stagePath(feature, doc));
}

export function ensureDoc(
	projectRoot: string,
	feature: Feature,
	doc: FeatureDoc,
) {
	const path = docPath(projectRoot, feature, doc);
	if (existsSync(path)) return;
	const content = renderFeatureDoc(doc, feature, projectRoot);
	mkdirSync(dirname(path), { recursive: true });
	try {
		writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export function readDoc(
	projectRoot: string,
	feature: Feature,
	doc: FeatureDoc,
) {
	try {
		return readFileSync(docPath(projectRoot, feature, doc), "utf8");
	} catch {
		return "";
	}
}

export function specStillApproved(
	projectRoot: string,
	feature: Feature,
	spec = readDoc(projectRoot, feature, "spec"),
) {
	return (
		specVersionApproved(projectRoot, feature, spec) &&
		!missingSourceCitations(projectRoot, feature, spec).length
	);
}

export function planSpecCurrent(projectRoot: string, feature: Feature) {
	const spec = readDoc(projectRoot, feature, "spec");
	const screens = sectionBodies(spec).has("Screens");
	return (
		specStillApproved(projectRoot, feature, spec) &&
		(screens ||
			feature.planSpecVersion === undefined ||
			[undefined, "\n", "\r\n"].some(
				(lineEnding) =>
					feature.planSpecVersion ===
					specReviewVersion(projectRoot, feature, spec, lineEnding),
			)) &&
		screens === Boolean(feature.design?.selected)
	);
}

export function planDesignCurrent(projectRoot: string, feature: Feature) {
	if (!feature.design?.selected) return true;
	const evidence = validDesignEvidence(projectRoot, feature);
	return (
		feature.approvals?.design === evidence.version &&
		feature.design.selected === evidence.chosen
	);
}

export function planApprovalGuide(feature: Feature) {
	return `Present ${stagePath(feature, "plan")} in chat and ask whether to approve it. When the user approves, run trume approve ${feature.id} plan in that answer turn, then run trume next.`;
}

export function validDesignEvidence(projectRoot: string, feature: Feature) {
	const evidence = designEvidence(
		join(projectRoot, stagePath(feature, "design")),
		feature.design?.rejectedOptions,
	);
	const legacy = designVersion(feature, evidence.legacyVersion);
	return {
		...evidence,
		version: [feature.approvals?.design, feature.approvalAsked].includes(legacy)
			? legacy
			: designVersion(feature, evidence.version),
	};
}

export const designVersion = (feature: Feature, evidenceVersion: string) =>
	sha256(
		JSON.stringify([
			feature.approvals?.spec,
			feature.design?.rejectedOptions ?? [],
			evidenceVersion,
		]),
	);

export const designChanged =
	"The active design changed. Review the current options before choosing.";

export function designGuide(
	feature: Feature,
	install: InstallMode,
	multi = false,
) {
	const rejections = feature.design?.rejections ?? 0;
	if (rejections >= maxAttempts)
		return `Design is blocked. Read ${runtimeEscalation}, ask for direction in plain words, then run trume resume in the answer turn.`;
	return `Use ${skillName("design", install)} for round ${rejections + 1} in ${stagePath(feature, "design")}. Record the UI decisions. ${multi ? "Delegate to a fresh designer to fill" : "Fill"} design.md and create option-a.html, option-b.html and option-c.html, then run trume next to present the options. ${rejections ? "Record the rejection feedback and prepare three new options." : ""}`.trimEnd();
}

export function guideFor(
	feature: Feature,
	doc: FeatureDoc,
	root?: string,
	host?: HookCli,
): string {
	const config = root ? readProjectConfig(root) : undefined;
	const foundation =
		doc === "grill" && config && root ? foundationProblems(root, config) : [];
	const stack = foundation.length
		? " Ask the user in plain words about the language/runtime, framework, database and test runner. Give your recommendation and reason for each. After their answer, fill trume/architecture.md (status: done) and install the runner. Init only discovers test commands from package.json scripts. In a workspace, use trume config test --repo <name> to set each repo's test command. In a single repo, use trume config test for the full suite, and in a monorepo also use trume config test --package <path> for each package's test command. Missing: " +
			foundation.join(", ") +
			"."
		: "";
	const scope =
		doc === "research"
			? (config &&
				(config.mode === "idea" || (root && !hasSource(root, config)))
					? "Keep it short: use the input digests, backlog and outside references. Record stack candidates and constraints if the foundation is open. "
					: "Study the codebase, digests and outside references. Cite findings and recommend an approach. ") +
				"If the user's prompt does not say what this session delivers, for whom and what is out of scope, ask only those missing points as short Grill questions first and wait. " +
				inputResearchGuide() +
				" "
			: "";
	const delegation =
		config?.execution === "multi"
			? ` Delegate the document to a fresh ${doc === "plan" ? "planner" : "researcher"} agent and check its work. Keep the user conversation in the main session.`
			: "";
	if (doc === "plan" && feature.layeredPlan) {
		const cli =
			host ?? (config?.clis.length === 1 ? config.clis[0] : undefined);
		const native =
			"Call EnterPlanMode and prepare the plan in Claude's plan file. Use ExitPlanMode to submit it for native approval.";
		const chat = `fill ${stagePath(feature, doc)}, check the document with trume next and follow the chat approval instructions.`;
		const method =
			cli !== undefined && cli !== "claude"
				? `For chat approval, ${chat}`
				: cli === "claude"
					? `${native} If entering plan mode is declined or unavailable, ${chat}`
					: `In Claude use the native plan mode tools when available. For chat approval, ${chat}`;
		return `Prepare Product Review, Architecture, Program Design, Test Plan and Tasks. Read trume/architecture.md and complete Existing Code first. Self-review and get an independent read-only review. ${method} After approval, run trume next.`;
	}
	return (
		stagePath(feature, doc) +
		". " +
		scope +
		phaseGuide[doc] +
		stack +
		delegation
	);
}

export function featureContextLine(
	feature: Feature | undefined,
	install: InstallMode = "plugin",
	root?: string,
	host?: HookCli,
): string | undefined {
	if (!feature) return undefined;
	if (
		feature.migrationUnits &&
		feature.phase === "evaluate" &&
		feature.approvalAsked &&
		feature.approvalAsked !== feature.approvals?.cutover
	)
		return `trume: ${feature.id} is evaluating migration parity for ${feature.migrationUnits.join(", ")}. Ask the user in plain words whether to proceed with production cutover. If they say yes, run trume approve cutover in that turn and relay its notice.`;
	if (feature.route === "fix") {
		return `trume: quick fix in progress (skill ${skillName("tdd", install)}): ${feature.name}. Reproduce it with a failing test, then fix it. When verified through Stop checks, run trume done in the user turn to close the quick fix.`;
	}
	if (feature.phase === "design") {
		const selected = feature.design?.selected;
		const guide =
			selected &&
			root &&
			feature.approvals?.design === validDesignEvidence(root, feature).version
				? `Design ${selected} is selected. Run trume next to continue to Plan.`
				: feature.approvalAsked
					? `Ask the user in plain words to pick A, B, C or reject. When they answer, run trume approve ${feature.id} design with their choice.`
					: designGuide(
							feature,
							install,
							Boolean(root && readProjectConfig(root).execution === "multi"),
						);
		return `trume: feature ${feature.id} (${feature.name}) is at step DESIGN. ${guide}`;
	}
	const reference = designReference(feature);
	const migration = feature.migrationUnits
		? ` Migration units: ${feature.migrationUnits.join(", ")}. Read the legacy semantics and capture legacy runs in the parity evidence under ${parityDirectory(feature)}/ before implementation.`
		: "";
	if (feature.phase === "plan" && feature.layeredPlan) {
		const content = root ? readDoc(root, feature, "plan") : "";
		const version = root && sha256(content);
		const guide =
			version && matchesHash(content, feature.approvals?.plan ?? "")
				? "The current plan is approved. Run trume next."
				: version && feature.approvalAsked === version
					? planApprovalGuide(feature)
					: guideFor(feature, "plan", root, host);
		return `trume: feature ${feature.id} (${feature.name}) is at step PLAN (skill ${skillName("plan", install)}). ${guide}${reference}${migration}`;
	}
	const doc = docOrder.find((name) => name === feature.phase);
	if (!doc) {
		const tasks = feature.tasks ?? [];
		const progress = tasks.length
			? ` (${tasks.filter((task) => task.done).length}/${tasks.length} tasks done)`
			: "";
		return `trume: feature ${feature.id} (${feature.name}) is at step ${feature.phase.toUpperCase()}${progress}.${reference}`;
	}
	const waiting =
		approvalDocs.includes(doc) && feature.approvalAsked
			? ` Run the independent reviewer, fix any findings and run trume approve ${feature.id} ${doc} after a pass.`
			: "";
	return `trume: feature ${feature.id} (${feature.name}) is at step ${doc.toUpperCase()} (skill ${skillName(doc, install)}) — fill in ${guideFor(feature, doc, root, host)} Run trume next when it is checked.${waiting}${reference}${migration}`;
}
