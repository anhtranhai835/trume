// Feature flow: research -> brainstorm -> grill -> spec -> optional design -> plan ->
// implement. Each doc step gets its file from a template; Stop moves on once
// the file has every required section filled. A quick fix only records its
// goal and keeps the normal test verification.
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HookDecision } from "../hooks/event.ts";
import { installPathspecs } from "../install/install-paths.ts";
import {
	agentClashes,
	clashMessage,
	driftedAgentFiles,
	syncAgents,
} from "./agents.ts";
import { approveBaseline, requireBaseline } from "./baseline.ts";
import { isInheritedSource } from "./characterize.ts";
import {
	type DesignOption,
	designChoice,
	designEvidence,
	designPresentation,
	designReference,
	ensureDesignDocs,
	recordDesignChoice,
	recordSpecDesign,
} from "./design.ts";
import { foundationProblems } from "./foundation.ts";
import { gitOutput } from "./git.ts";
import {
	backlogItems,
	digestedFiles,
	duplicateSourceIds,
	initialDigestGuide,
	inputBacklog,
	inputResearchGuide,
	inputSources,
	markBacklogClosed,
	nextBacklogFeature,
	pendingInputs,
	sourceMap,
	unmappedHeadings,
} from "./inputs.ts";
import {
	designDoc,
	designGrill,
	designOptionFile,
	designPath,
	parityDirectory,
	runtimeEscalation,
	stageDirectory,
	stagedFeature,
	stagePath,
	taskEscalation,
} from "./layout.ts";
import { migrationUnits } from "./migration-baseline.ts";
import {
	ensureParityDocuments,
	legacyEvidence,
	parityEvidence,
} from "./migration-parity.ts";
import { agentFilePath } from "./models.ts";
import {
	approvedSpecRevision,
	checklistProblems,
	decisionRows,
	parallelOverlaps,
	parsePlan,
	sectionBodies,
	specProblems,
	specReqs,
	tableCells,
} from "./plan.ts";
import {
	type InstallMode,
	type ProjectConfig,
	plannedFilesOverlap,
	readProjectConfig,
} from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import { skillName } from "./skill-names.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	isReviewBlocked,
	maxAttempts,
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
	writeAtomic,
} from "./state.ts";
import {
	discardTask,
	snapshotTestFiles,
	startTask,
	verifyLockedTestHashes,
} from "./task.ts";
import { type FeatureDoc, featureDocs, renderFeatureDoc } from "./templates.ts";
import { stableFullRun, testLabel } from "./verify.ts";
import { documentOrder as docOrder } from "./workflow.ts";
import {
	type CheckDocumentReview,
	specReviewVersion,
} from "./workflow-commands.ts";
import {
	dropFeatureLocks,
	mergeTaskWorktree,
	multiTaskLine,
	pruneMergedWorktrees,
} from "./worktree.ts";

type Feature = NonNullable<RuntimeState["feature"]>;
type StopDecision = Extract<HookDecision, { type: "allow" | "continue" }>;

const approvalDocs: FeatureDoc[] = ["spec"];

const phaseGuide: Record<FeatureDoc, string> = {
	research:
		"Cite findings and feasibility constraints. Record candidate approaches for Brainstorm.",
	brainstorm:
		"Use the research evidence to compare two viable approaches and recommend one. Record the decisions still open under Questions for GRILL, then advance to Grill in the same turn.",
	grill:
		"Start with Questions for GRILL in Brainstorm, or in Research for an older feature. Resolve decisions from docs, code and reversible defaults. Ask only genuinely hard product, UX, data or risk decisions in short plain-word rounds, with a recommendation and reason. Record agent decisions and sources in the Decisions table.",
	spec: "write the goal, user stories, REQ-n requirements, interface contracts, scope, Definition of Done and Changelog. Include Screens for UI features and settle all open questions",
	plan: "split the spec into tasks (### T01 …) with REQ, Files, Depends and a checklist",
};

export function slugify(name: string): string {
	const slug = name
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/đ/gi, "d")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "feature";
}

const awaitingCutover = "Awaiting user approval";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// Required sections that have no text outside guidance comments.
export function missingSections(
	content: string,
	required: readonly string[],
): string[] {
	const sections = sectionBodies(content);
	return required.filter((section) => !sections.get(section));
}

function missingSourceCitations(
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
function docProblems(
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
			feature.specRevision?.hash === hash(content)
		)
			problems.push(
				"Update the spec and append a Changelog row before approving this revision",
			);
		return problems;
	}
	if (doc === "plan") {
		return parsePlan(content, specReqs(readDoc(projectRoot, feature, "spec")))
			.problems;
	}
	return [];
}

function missingDocSections(
	feature: Feature,
	doc: FeatureDoc,
	content: string,
) {
	const required =
		doc === "spec" && feature.legacySpec
			? ["Goal", "Requirements", "Out of Scope"]
			: featureDocs[doc].sections;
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

function docPath(projectRoot: string, feature: Feature, doc: FeatureDoc) {
	return join(projectRoot, stagePath(feature, doc));
}

function ensureDoc(projectRoot: string, feature: Feature, doc: FeatureDoc) {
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

function readDoc(projectRoot: string, feature: Feature, doc: FeatureDoc) {
	try {
		return readFileSync(docPath(projectRoot, feature, doc), "utf8");
	} catch {
		return "";
	}
}

// F-numbers that already have a feature document.
function usedFeatureNumbers(projectRoot: string): Set<number> {
	const used = new Set<number>();
	for (const folder of (
		[...docOrder, "design", "implement", "evaluation"] as const
	).map(stageDirectory)) {
		try {
			for (const entry of readdirSync(join(projectRoot, folder))) {
				const match = /^F(\d+)(?:[.-]|$)/i.exec(entry);
				if (match) used.add(Number(match[1]));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return used;
}

// A named feature takes its unused backlog number, or one the backlog does
// not reserve. A migration feature must be a backlog row: its units follow
// the row's ID, so another number would carry another feature's units.
function nextFeatureId(
	projectRoot: string,
	used: Set<number>,
	name: string,
	mode: ProjectConfig["mode"],
) {
	const items = backlogItems(projectRoot);
	const listed = items.find(
		(item) => item.name.trim().toLowerCase() === name.trim().toLowerCase(),
	);
	if (listed && !used.has(Number(listed.id.slice(1)))) return listed.id;
	if (mode === "migration")
		throw new Error(
			listed
				? `${listed.id} ${listed.name} was already started.`
				: `"${name.trim()}" is not in the migration backlog. Open one of: ${items.map((item) => `${item.id} ${item.name}`).join(", ")}.`,
		);
	const max = Math.max(
		0,
		...used,
		...items.map((item) => Number(item.id.slice(1))),
	);
	return `F${String(max + 1).padStart(3, "0")}`;
}

function setFeature(
	projectRoot: string,
	next: Feature | undefined,
	expected?: Feature,
	beforeSave?: (state: RuntimeState) => void,
) {
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		if (expected && JSON.stringify(state.feature) !== JSON.stringify(expected))
			return false;
		beforeSave?.(state);
		if (next) state.feature = next;
		else delete state.feature;
		return true;
	});
}

function openFeature(projectRoot: string): Feature | undefined {
	return readState(stateFilePath(projectRoot)).feature;
}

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

// New work starts clean. An open feature blocks it; an open fix is replaced
// together with its task (as trume done would close it). Otherwise an
// unfinished task blocks it, and a finished one is dropped, or the new work
// would inherit its phase and test locks.
function assertCanOpenFeature(projectRoot: string, state: RuntimeState): void {
	const current = state.feature;
	if (current?.route === "feature" && current.phase !== "closed")
		throw new Error(
			`Feature ${current.id} (${current.name}) is still open. Finish it, or ask the user in plain words whether to close it and run trume done in their answer turn.`,
		);
	const replacingFix = current?.route === "fix" && current.phase !== "closed";
	if (!replacingFix && state.task && state.task.phase !== "done")
		throw new Error(
			`Task ${state.task.id} is still at step ${state.task.phase.toUpperCase()}. Finish it first.`,
		);
	discardTask(projectRoot, state);
}

export function startFeature(projectRoot: string, name: string): Feature {
	const feature = openNewFeature(projectRoot, name);
	if (!feature) throw new Error("Give the feature a name.");
	return feature;
}

export function startBacklogFeature(projectRoot: string): Feature | undefined {
	return openNewFeature(projectRoot);
}

function openNewFeature(
	projectRoot: string,
	name?: string,
): Feature | undefined {
	ensureRuntimeDir(projectRoot);
	const feature = updateState(
		stateFilePath(projectRoot),
		(state): Feature | undefined => {
			const backlog = name === undefined;
			if (
				backlog &&
				((state.feature && state.feature.phase !== "closed") ||
					(state.task && state.task.phase !== "done"))
			)
				return undefined;
			assertCanOpenFeature(projectRoot, state);
			const used = usedFeatureNumbers(projectRoot);
			const config = readProjectConfig(projectRoot);
			const item = backlog
				? nextBacklogFeature(projectRoot, state.feature?.id)
				: { id: nextFeatureId(projectRoot, used, name, config.mode), name };
			if (!item?.name) return undefined;
			const { id } = item;
			requireBaseline(projectRoot, id);
			const phase = docOrder[0];
			// Every input not yet digested, even when some others already are.
			const initialInputFiles = !used.size
				? pendingInputs(projectRoot).map(({ file }) => file)
				: [];
			const units =
				config.mode === "migration"
					? migrationUnits(projectRoot, id)
					: undefined;
			const feature: Feature = {
				...stagedFeature(id, `${id}-${slugify(item.name)}`),
				name: item.name.trim(),
				route: "feature",
				phase,
				...(initialInputFiles.length && { initialInputFiles }),
				...(units && { migrationUnits: units }),
			};
			// CLIs need the agent definitions before new task sessions start.
			// Sync first: a write failure then leaves no draft and no used ID.
			syncAgents(projectRoot);
			if (units) ensureParityDocuments(projectRoot, feature, units);
			ensureDoc(projectRoot, feature, phase);
			state.feature = feature;
			return feature;
		},
	);
	if (!feature) return undefined;
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: feature.id,
		reason: `started feature ${feature.id}: ${feature.name}`,
		targets: [stagePath(feature, docOrder[0])],
	});
	return feature;
}

function backlogCloseLine(root: string, closedId?: string): string {
	const item = nextBacklogFeature(root, closedId);
	return item
		? `Next in the backlog: ${item.id} ${item.name}. Say "continue" to start it.`
		: "Say what to build next.";
}

export function startFix(projectRoot: string, goal: string): Feature {
	const fix: Feature = {
		id: "FIX",
		name: goal.trim(),
		route: "fix",
		phase: "implement",
	};
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		assertCanOpenFeature(projectRoot, state);
		state.feature = fix;
	});
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: "FIX",
		reason: `started fix: ${fix.name}`,
		targets: [],
	});
	return fix;
}

export function closeWork(projectRoot: string): string {
	const current = openFeature(projectRoot);
	if (!current) return "trume: no feature or fix is open.";
	if (
		!setFeature(projectRoot, undefined, current, (state) => {
			// The feature's open plan task closes with it, or the next feature
			// (or a quick fix) would inherit its phase, test lock and file scope.
			// A fix's tasks (trume task start <id>) carry no FIX- prefix.
			if (
				current.route === "fix" ||
				state.task?.id.startsWith(`${current.id}-`)
			)
				discardTask(projectRoot, state);
			if (
				current.phase !== "design" ||
				current.design?.rejections !== maxAttempts
			)
				return;
			const escalation = join(projectRoot, runtimeEscalation);
			if (
				existsSync(escalation) &&
				readFileSync(escalation, "utf8").startsWith(
					`# Design blocked for ${current.id}\n`,
				)
			) {
				rmSync(escalation);
			}
		})
	)
		throw new Error(
			"the active feature changed. Confirm what to close before running trume done again.",
		);
	if (current.route === "feature") dropFeatureLocks(projectRoot, current.id);
	appendTaskAudit(projectRoot, {
		action: current.route === "feature" ? "feature-pause" : "feature-close",
		taskId: current.id,
		reason: `the user closed ${current.route} ${current.id}`,
		targets:
			current.route === "feature" ? [stagePath(current, "implement")] : [],
	});
	return current.route === "fix"
		? `trume: closed fix "${current.name}".`
		: `trume: paused feature ${current.id} (${current.name}).\n${backlogCloseLine(projectRoot)}`;
}

export function reviseFeature(projectRoot: string): string {
	const feature = openFeature(projectRoot);
	if (feature?.route !== "feature" || feature.phase !== "closed")
		throw new Error("Revision requires a closed feature.");
	const next: Feature = {
		...feature,
		phase: "spec",
		specRevision:
			feature.specRevision ??
			approvedSpecRevision(readDoc(projectRoot, feature, "spec")),
		revisionRequired: true,
		reminded: undefined,
		approvalAsked: undefined,
		approvals: undefined,
		design: undefined,
		tasks: undefined,
		// The old branches may be merged and gone: the revision records its own.
		repos: undefined,
		planToRevise: hash(readDoc(projectRoot, feature, "plan")),
	};
	if (
		!setFeature(projectRoot, next, feature, (state) =>
			discardTask(projectRoot, state),
		)
	)
		throw new Error("The active feature changed. Read trume status.");
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	if (existsSync(file)) {
		const report = readFileSync(file, "utf8");
		writeAtomic(
			file,
			report
				.replace(
					/^## Delivery\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m,
					"## Delivery\n\n",
				)
				.replace(/^verdict: pass$/m, "verdict: revision pending"),
		);
	}
	return (
		"trume: reopened " +
		feature.id +
		". Update the spec and append a Changelog row, then review and approve it before updating tests and code."
	);
}

export function approveDoc(
	projectRoot: string,
	featureId: string | undefined,
	doc: FeatureDoc,
	checkReview?: CheckDocumentReview,
): string {
	const feature = openFeature(projectRoot);
	if (feature?.route !== "feature") {
		throw new Error("No feature is open to approve.");
	}
	if (featureId && featureId.toUpperCase() !== feature.id) {
		throw new Error(`The open feature is ${feature.id}, not ${featureId}.`);
	}
	const file = stagePath(feature, doc);
	const content = readDoc(projectRoot, feature, doc);
	const missing = missingDocSections(feature, doc, content);
	if (!content || missing.length) {
		throw new Error(
			`${file} is not ready for approval (missing: ${missing.join(", ") || "file"}).`,
		);
	}
	const problems = docProblems(projectRoot, feature, doc, content);
	if (problems.length) {
		throw new Error(`${file} does not pass: ${problems.join("; ")}.`);
	}
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				approvals: {
					...feature.approvals,
					[doc]: hash(content),
					...(doc === "spec" && {
						specReview: specReviewVersion(projectRoot, feature, content),
					}),
				},
				...(doc === "spec" && {
					specRevision: approvedSpecRevision(content),
					revisionRequired: undefined,
				}),
			},
			feature,
			() => {
				if (doc === "spec")
					checkReview?.(file, specReviewVersion(projectRoot, feature, content));
			},
		)
	)
		throw new Error(
			"The active feature changed. Review the current spec before approving.",
		);
	appendTaskAudit(projectRoot, {
		action: "approve",
		taskId: feature.id,
		reason: `approved ${file} after review`,
		targets: [file],
	});
	return `trume: approved ${file} after review`;
}

export function approveFeature(
	projectRoot: string,
	args: readonly string[],
	sessionId?: string,
	checkReview?: CheckDocumentReview,
): string {
	const [first, ...rest] = args;
	const featureId = first && /^F\d+$/i.test(first) ? first : undefined;
	const [doc, option, ...extra] = featureId ? rest : args;
	if (!featureId && doc?.toLowerCase() === "baseline" && !option) {
		return approveBaseline(projectRoot, checkReview);
	}
	if (doc?.toLowerCase() === "spec" && !option) {
		return approveDoc(projectRoot, featureId, "spec", checkReview);
	}
	if (doc?.toLowerCase() === "cutover" && !option) {
		const feature = openFeature(projectRoot);
		if (
			!feature?.migrationUnits ||
			feature.phase !== "evaluate" ||
			(featureId && featureId.toUpperCase() !== feature.id)
		)
			throw new Error("The feature is not waiting for migration cutover.");
		const proof = cutoverEvidence(projectRoot, feature);
		if (proof.problems.length || proof.version !== feature.approvalAsked)
			throw new Error(
				"Review the current parity evidence after evaluation passes before approving cutover.",
			);
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					approvals: { ...feature.approvals, cutover: proof.version },
				},
				feature,
			)
		)
			throw new Error(
				"The active feature changed. Review the current cutover evidence.",
			);
		appendTaskAudit(projectRoot, {
			action: "approve",
			taskId: feature.id,
			reason: "the user approved migration cutover",
			targets: proof.targets,
		});
		return `trume: approved migration cutover for ${feature.id}`;
	}
	const choice = designChoice(option);
	if (doc?.toLowerCase() === "design" && choice && !extra.length) {
		return approveDesign(projectRoot, featureId, choice, sessionId);
	}
	throw new Error(
		"Usage: trume approve baseline | trume approve [F001] spec|cutover | trume approve [F001] design A|B|C|reject",
	);
}

function validDesignEvidence(projectRoot: string, feature: Feature) {
	const evidence = designEvidence(
		join(projectRoot, stagePath(feature, "design")),
		feature.design?.rejectedOptions,
	);
	return { ...evidence, version: designVersion(feature, evidence.version) };
}

const designVersion = (feature: Feature, evidenceVersion: string) =>
	hash(
		JSON.stringify([
			feature.approvals?.spec,
			feature.design?.rejectedOptions ?? [],
			evidenceVersion,
		]),
	);

const designChanged =
	"The active design changed. Review the current options before choosing.";

function approveDesign(
	projectRoot: string,
	featureId: string | undefined,
	choice: DesignOption | "reject",
	sessionId?: string,
) {
	const feature = openFeature(projectRoot);
	if (
		feature?.phase !== "design" ||
		(featureId && featureId.toUpperCase() !== feature.id)
	) {
		throw new Error("That feature is not waiting for a design choice.");
	}
	const design = feature.design ?? { rejections: 0 };
	if (design.rejections >= maxAttempts)
		throw new Error(
			`Design is blocked. Read ${runtimeEscalation} and run trume resume when ready.`,
		);
	const evidence = validDesignEvidence(projectRoot, feature);
	if (
		evidence.problems.length ||
		evidence.version !== feature.approvalAsked ||
		!specStillApproved(projectRoot, feature)
	) {
		throw new Error(
			"The current spec and three design options must be ready and presented before you choose.",
		);
	}
	if (choice === "reject") {
		const rejections = design.rejections + 1;
		const blocked = rejections === maxAttempts;
		const next = {
			...feature,
			approvalAsked: undefined,
			design: {
				rejections,
				rejectedOptions: [
					...new Set([
						...(design.rejectedOptions ?? []),
						...evidence.fingerprints,
					]),
				],
			},
		};
		if (
			!setFeature(projectRoot, next, feature, () => {
				if (!blocked) return;
				const escalation = join(projectRoot, runtimeEscalation);
				if (!existsSync(escalation))
					writeAtomic(
						escalation,
						`# Design blocked for ${feature.id}\n\nThe user rejected all three design rounds. Review the feedback in ${designPath(feature, designGrill)}. Run trume resume to start a new set of rounds when ready.\n`,
					);
			})
		)
			throw new Error(designChanged);
		appendTaskAudit(projectRoot, {
			action: "approve",
			taskId: feature.id,
			reason: `the user rejected design round ${rejections}`,
			targets: [designGrill, designDoc].map((file) =>
				designPath(feature, file),
			),
		});
		if (blocked) {
			appendTaskAudit(projectRoot, {
				action: "escalation",
				taskId: feature.id,
				reason: "design escalated",
				targets: [],
				...skillSignalContext({ feature }, sessionId),
			});
		}
		return blocked
			? `trume: design is blocked after three rejections. See ${runtimeEscalation}.`
			: `trume: design round ${rejections} rejected. Record the user's feedback and prepare three new options for round ${rejections + 1}.`;
	}
	const next = {
		...feature,
		approvals: { ...feature.approvals, design: evidence.version },
		design: { ...design, selected: choice },
	};
	if (!setFeature(projectRoot, next, feature)) throw new Error(designChanged);
	appendTaskAudit(projectRoot, {
		action: "approve",
		taskId: feature.id,
		reason: `the user chose design ${choice}`,
		targets: [designPath(feature, designOptionFile(choice))],
	});
	return `trume: picked design ${choice} for ${feature.id}`;
}

function specStillApproved(projectRoot: string, feature: Feature) {
	const spec = readDoc(projectRoot, feature, "spec");
	return (
		hash(spec) === feature.approvals?.spec &&
		!missingSourceCitations(projectRoot, feature, spec).length
	);
}

function designGuide(feature: Feature, install: InstallMode, multi = false) {
	const rejections = feature.design?.rejections ?? 0;
	if (rejections >= maxAttempts)
		return `Design is blocked. Read ${runtimeEscalation}, ask for direction in plain words, then run trume resume in the answer turn.`;
	return `Use ${skillName("design", install)} for round ${rejections + 1} in ${stagePath(feature, "design")}. Record the UI decisions. ${multi ? "Delegate to a fresh designer to fill" : "Fill"} design.md and create option-a.html, option-b.html and option-c.html, then run trume next to present the options. ${rejections ? "Record the rejection feedback and prepare three new options." : ""}`.trimEnd();
}

function stopDesign(
	projectRoot: string,
	feature: Feature,
	explicit = false,
): StopDecision {
	if ((feature.design?.rejections ?? 0) >= maxAttempts)
		return { type: "allow" };
	if (!specStillApproved(projectRoot, feature)) {
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					phase: "spec",
					approvalAsked: undefined,
					approvals: undefined,
					design: undefined,
				},
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason:
				"trume: DESIGN — the spec changed during Design.\nNext: Run the independent reviewer on the current spec. Approve it after a pass, then run trume next.",
		};
	}
	const root = join(projectRoot, stagePath(feature, "design"));
	ensureDesignDocs(projectRoot, feature);
	const evidence = validDesignEvidence(projectRoot, feature);
	if (evidence.problems.length) {
		return remindOnce(
			projectRoot,
			feature,
			`design:${evidence.version}`,
			`trume: DESIGN — the design options are not ready: ${evidence.problems.join("; ")}.\nNext: ${designGuide(feature, readProjectConfig(projectRoot).install)}`,
		);
	}
	const choice = feature.design?.selected;
	if (choice && feature.approvals?.design === evidence.version) {
		const issue = planEntryProblem(projectRoot, feature);
		if (issue) return remindOnce(projectRoot, feature, issue, issue, explicit);
		const next: Feature = { ...feature, phase: "plan" };
		const advanced = updateState(stateFilePath(projectRoot), (state) => {
			if (JSON.stringify(state.feature) !== JSON.stringify(feature))
				return false;
			const spec = readDoc(projectRoot, feature, "spec");
			if (hash(spec) !== feature.approvals?.spec) return false;
			// A mockup changed since the check: present the new set instead.
			const current = designEvidence(root, feature.design?.rejectedOptions);
			if (designVersion(feature, current.version) !== evidence.version)
				return false;
			if (!recordDesignChoice(root, evidence.document, choice)) return false;
			if (!feature.legacySpec) {
				const selected = recordSpecDesign(
					spec,
					feature,
					choice,
					evidence.document,
				);
				if (selected !== spec) {
					const revision = approvedSpecRevision(selected);
					next.specRevision = revision;
					next.approvals = { ...feature.approvals, spec: revision.hash };
					next.approvals.design = designVersion(next, current.version);
					writeAtomic(docPath(projectRoot, feature, "spec"), selected);
				}
			}
			ensureDoc(projectRoot, next, "plan");
			state.feature = next;
			return true;
		});
		if (!advanced) return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: design ${choice} approved. Next step of ${feature.id}: PLAN — use ${designPath(feature, designOptionFile(choice))} as the reference for UI tasks. Fill in ${guideFor(next, "plan", projectRoot)} and run trume next after checking it.`,
		};
	}
	if (feature.approvalAsked === evidence.version && !explicit)
		return { type: "allow" };
	const present = designPresentation(readProjectConfig(projectRoot).ui.mockups);
	if (
		!setFeature(
			projectRoot,
			{ ...feature, approvalAsked: evidence.version },
			feature,
		)
	)
		return { type: "allow" };
	return {
		type: "continue",
		reason: `trume: DESIGN — the three mockups in ${stagePath(feature, "design")} are ready for a user decision.\nNext: ${present} Ask the user in plain words to pick A, B, C or reject. When they answer, run trume approve ${feature.id} design A|B|C|reject yourself and relay its notice.`,
	};
}

function guideFor(feature: Feature, doc: FeatureDoc, root?: string): string {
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
	return (
		stagePath(feature, doc) +
		". " +
		scope +
		phaseGuide[doc] +
		stack +
		delegation
	);
}

function planEntryProblem(root: string, feature: Feature): string | undefined {
	const missing = foundationProblems(root, readProjectConfig(root));
	const unmapped =
		feature.id === "F001" || feature.initialInputFiles?.length
			? unmappedHeadings(root)
			: [];
	const indexed = digestedFiles(root);
	const undigested = (feature.initialInputFiles ?? []).filter(
		(file) => !indexed.has(file),
	);
	const digest = undigested.length
		? "Digest these inputs before Plan: " +
			undigested.join(", ") +
			". " +
			initialDigestGuide()
		: undefined;
	const problems = [
		...(missing.length
			? [
					missing.join(", ") +
						". Ask the user about the stack in plain words, then fill the architecture and configure the test runner.",
				]
			: []),
		...(unmapped.length
			? [
					"Map these input headings in " +
						sourceMap +
						": " +
						unmapped.join(", ") +
						".",
				]
			: []),
		...(digest ? [digest] : []),
	];
	return problems.length
		? `trume: cannot enter PLAN because the foundation or inputs are incomplete.\nNext: ${problems.join(" ")}`
		: undefined;
}

// Stop while a feature is in a doc step; undefined hands Stop back to the
// normal verification (implement and later, or a quick fix).
export function featureStop(
	projectRoot: string,
	sessionId?: string,
	explicit = false,
): StopDecision | undefined {
	const feature = openFeature(projectRoot);
	if (feature?.route !== "feature") return undefined;
	if (feature.phase === "design")
		return stopDesign(projectRoot, feature, explicit);
	const doc = docOrder.find((name) => name === feature.phase);
	if (!doc) return undefined;
	if (doc === "plan") {
		const issue = planEntryProblem(projectRoot, feature);
		if (issue) return remindOnce(projectRoot, feature, issue, issue, explicit);
	}

	ensureDoc(projectRoot, feature, doc);
	const content = readDoc(projectRoot, feature, doc);
	const untouched =
		content === renderFeatureDoc(doc, feature) ||
		content === renderFeatureDoc(doc, feature, projectRoot);
	if (doc === "plan" && feature.planToRevise === hash(content) && !untouched) {
		return remindOnce(
			projectRoot,
			feature,
			`stale-plan:${content}`,
			"trume: PLAN — the plan predates the current spec or design.\nNext: Review and update this plan before starting tasks.",
			explicit,
		);
	}
	// Leaving Plan: a spec edited (or re-approved) since then decides again
	// whether Design is needed, so an added or dropped ## Screens counts too.
	const screens =
		doc === "plan" &&
		sectionBodies(readDoc(projectRoot, feature, "spec")).has("Screens");
	if (
		doc === "plan" &&
		(!specStillApproved(projectRoot, feature) ||
			screens !== Boolean(feature.design?.selected))
	) {
		const { design: previousDesign, ...approvals } = feature.approvals ?? {};
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					phase: "spec",
					approvalAsked: undefined,
					approvals,
					...(feature.design && {
						design: { ...feature.design, selected: undefined },
					}),
					planToRevise: hash(content),
				},
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: PLAN — the spec of ${feature.id} changed during Plan.\nNext: Run the independent reviewer on ${stagePath(feature, "spec")}, approve it again after a pass and run trume next.`,
		};
	}
	const missing = missingDocSections(feature, doc, content);
	if (missing.length) {
		// Still the untouched template: the agent has not started yet.
		if (untouched) return { type: "allow" };
		return remindOnce(
			projectRoot,
			feature,
			`missing:${doc}:${content}`,
			`trume: ${doc.toUpperCase()} — ${stagePath(feature, doc)} of ${feature.id} still has empty sections: ${missing.map((name) => `## ${name}`).join(", ")}.\nNext: Keep those headings, fill them in and run trume next.`,
			explicit,
		);
	}
	const problems = docProblems(projectRoot, feature, doc, content);
	if (problems.length) {
		return remindOnce(
			projectRoot,
			feature,
			`${doc}:${content}`,
			`trume: ${doc.toUpperCase()} — ${stagePath(feature, doc)} of ${feature.id} does not pass: ${problems.join("; ")}.\nNext: Fix it, then run trume next.`,
			explicit,
		);
	}
	if (approvalDocs.includes(doc)) {
		// The review also covers Research, Brainstorm and Grill: a change to
		// any of them after approval needs a new review. Older approvals
		// recorded only the spec hash.
		const reviewed = feature.approvals?.specReview;
		const current =
			reviewed && specReviewVersion(projectRoot, feature, content);
		const reviewStale = Boolean(current && current !== reviewed);
		// approvalAsked keys the reminder to the version that needs review.
		const version = reviewStale && current ? current : hash(content);
		if (feature.approvals?.[doc] !== hash(content) || reviewStale) {
			if (feature.approvalAsked === version && !explicit)
				return { type: "allow" };
			if (
				!setFeature(
					projectRoot,
					{ ...feature, approvalAsked: version },
					feature,
				)
			)
				return { type: "allow" };
			return {
				type: "continue",
				reason: `trume: SPEC — ${stagePath(feature, doc)} is complete and needs a passing review.\nNext: Run the independent reviewer against Research, Brainstorm (if present) and Grill. Fix and re-review any issues. On a pass, run trume approve ${feature.id} ${doc}, relay its notice and run trume next.`,
			};
		}
	}
	if (doc === "spec" && sectionBodies(content).has("Screens")) {
		ensureDesignDocs(projectRoot, feature);
		const next: Feature = {
			...feature,
			phase: "design",
			approvalAsked: undefined,
		};
		if (!setFeature(projectRoot, next, feature)) return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: next step of ${feature.id}: DESIGN. ${designGuide(next, readProjectConfig(projectRoot).install)}`,
		};
	}
	if (doc === "plan" && feature.design?.selected) {
		const evidence = validDesignEvidence(projectRoot, feature);
		if (
			feature.approvals?.design !== evidence.version ||
			feature.design.selected !== evidence.chosen
		) {
			const { design: previousApproval, ...approvals } =
				feature.approvals ?? {};
			if (
				!setFeature(
					projectRoot,
					{
						...feature,
						phase: "design",
						approvalAsked: undefined,
						approvals,
						design: { ...feature.design, selected: undefined },
						planToRevise: hash(content),
					},
					feature,
				)
			)
				return { type: "allow" };
			return {
				type: "continue",
				reason:
					"trume: PLAN — the approved spec or mockups changed during Plan.\nNext: Reconfirm the current options with the user in Design.",
			};
		}
	}

	let nextDoc = docOrder[docOrder.indexOf(doc) + 1];
	// Older features could start at Grill before writing Research.
	if (feature.grillFirst) {
		if (
			doc === "grill" &&
			!existsSync(docPath(projectRoot, feature, "research"))
		)
			nextDoc = "research";
		if (doc === "research") nextDoc = "grill";
	}
	if (nextDoc === "plan") {
		const issue = planEntryProblem(projectRoot, feature);
		if (issue) return remindOnce(projectRoot, feature, issue, issue, explicit);
	}
	if (nextDoc) {
		const next: Feature = { ...feature, phase: nextDoc };
		ensureDoc(projectRoot, next, nextDoc);
		if (!setFeature(projectRoot, next, feature)) return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: ${stagePath(feature, doc)} is complete. Next step of ${feature.id}: ${nextDoc.toUpperCase()} — fill in ${guideFor(feature, nextDoc, projectRoot)}. Run trume next when it is checked.`,
		};
	}

	// A valid plan: store its tasks; the first one starts in a fresh session.
	const observed =
		feature.migrationUnits && feature.dir
			? legacyEvidence(projectRoot, feature, feature.migrationUnits)
			: undefined;
	if (observed?.problems.length) {
		const missing = observed.problems.join("; ");
		return remindOnce(
			projectRoot,
			feature,
			`legacy:${missing}`,
			`trume: PLAN — legacy behavior evidence is incomplete. ${missing}.\nNext: Test the existing legacy behavior and record the results before implementing.`,
			explicit,
		);
	}
	const { tasks } = parsePlan(
		content,
		specReqs(readDoc(projectRoot, feature, "spec")),
	);
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				phase: "implement",
				...(observed && { legacyVersion: observed.version }),
				planToRevise: undefined,
				tasks: tasks.map((task) => ({ ...task, done: false })),
				...(sessionId && { lastSession: sessionId }),
			},
			feature,
		)
	)
		return { type: "allow" };
	syncAgents(projectRoot);
	// Only parallel runs can clash on a shared file; single mode runs in order.
	const overlaps =
		readProjectConfig(projectRoot).execution === "multi"
			? parallelOverlaps(tasks)
			: [];
	const overlapWarning = overlaps.length
		? ` Warning (execution: multi): ${overlaps.join("; ")}. These tasks could run in parallel while writing the same files: add Depends so they run in order, or split the files.`
		: "";
	return {
		type: "continue",
		reason: `trume: the plan of ${feature.id} is valid (${tasks.length} tasks).${overlapWarning} ${advanceTask}`,
	};
}

// One task per session: hand off, then the next task starts in a new one.
const advanceTask =
	"Run trume next yourself and continue with the next ready task.";

// Remind once per state of what is wrong: the same problem on unchanged
// content lets the agent stop instead of looping. (stop_hook_active cannot
// tell: it is already set by the hook's earlier step-to-step continues.)
function remindOnce(
	projectRoot: string,
	feature: Feature,
	key: string,
	reason: string,
	explicit = false,
): StopDecision {
	const version = hash(key);
	if (feature.reminded === version)
		return explicit ? { type: "continue", reason } : { type: "allow" };
	if (!setFeature(projectRoot, { ...feature, reminded: version }, feature))
		return { type: "allow" };
	return { type: "continue", reason };
}

// Start the next plan task whose dependencies are done, in a session other
// than the one that finished the previous step unless the user forces it.
export function startNextTask(
	projectRoot: string,
	sessionId: string,
	force = false,
): string | undefined {
	const state = readState(stateFilePath(projectRoot));
	const feature = state.feature;
	if (state.parent) return undefined;
	// The last merged workspace task may leave files the user should see.
	if (
		feature?.route === "feature" &&
		(feature.phase === "evaluate" || feature.phase === "closed")
	) {
		const config = readProjectConfig(projectRoot);
		if (config.repos && config.execution === "multi") {
			const left: string[] = [];
			pruneMergedWorktrees(projectRoot, left);
			return left.join("\n") || undefined;
		}
	}
	if (feature?.route !== "feature" || feature.phase !== "implement") {
		return undefined;
	}
	const blocked = isReviewBlocked(state.task) ? state.task : undefined;
	if (state.task && state.task.phase !== "done" && !blocked) return undefined;
	// A task worktree runs only its own task; the main checkout in multi mode
	// opens one worktree per task instead of running tasks in place.
	const config = readProjectConfig(projectRoot);
	if (config.execution === "multi") {
		return multiTaskLine(projectRoot, feature);
	}
	if (!force && sessionId === feature.lastSession) return undefined;
	const tasks = feature.tasks ?? [];
	if (
		state.task?.phase === "done" &&
		tasks.some(
			(task) => !task.done && state.task?.id === `${feature.id}-${task.id}`,
		)
	)
		return "trume: finish the reviewed task checklist and run trume next again, or let Stop record the task.";
	const done = new Set(tasks.filter((task) => task.done).map((t) => t.id));
	const next = tasks.find(
		(task) =>
			!task.done &&
			!task.blockedTask &&
			blocked?.id !== `${feature.id}-${task.id}` &&
			!task.files.some((file) =>
				[
					...(blocked?.files ?? []),
					...tasks.flatMap((other) => other.blockedTask?.files ?? []),
				].some((other) => plannedFilesOverlap(file, other)),
			) &&
			task.depends.every((dep) => done.has(dep)),
	);
	if (!next) return undefined;
	// This session loaded its agents when it started; files written now only
	// reach the next session.
	const clashes = agentClashes(projectRoot).filter(
		(path) =>
			path !== agentFilePath("claude", "designer") &&
			path !== agentFilePath("codex", "designer"),
	);
	if (clashes.length) {
		return `trume: cannot start task ${next.id}: ${clashMessage(clashes)} Tell the user, then stop.`;
	}
	if (driftedAgentFiles(projectRoot).length) {
		syncAgents(projectRoot);
		return `trume: trume's agent files were just created or updated, and this session has not loaded them. Start a fresh agent session for task ${next.id} if the host needs one to load the agents, then continue.`;
	}
	if (blocked) {
		const parked = tasks.map((task) =>
			blocked.id === `${feature.id}-${task.id}`
				? { ...task, blockedTask: blocked }
				: task,
		);
		if (
			!setFeature(
				projectRoot,
				{ ...feature, tasks: parked },
				feature,
				(latest) => {
					if (latest.task?.id !== blocked.id || latest.task.phase !== "blocked")
						throw new Error(
							"The blocked task changed. Read trume status and retry.",
						);
					delete latest.task;
				},
			)
		)
			return undefined;
		feature.tasks = parked;
	}
	const id = `${feature.id}-${next.id}`;
	startTask(projectRoot, { id, reqs: next.reqs, files: next.files });
	// Another session may have closed or paused the feature meanwhile (trume
	// done): never write the old feature back, and drop the task just opened.
	if (
		!setFeature(projectRoot, { ...feature, lastSession: sessionId }, feature)
	) {
		updateState(stateFilePath(projectRoot), (latest) => {
			if (latest.task?.id === id) discardTask(projectRoot, latest);
		});
		return "trume: the feature changed while its next task was starting. Run trume status.";
	}
	const inherit =
		config.mode === "inherit"
			? " First pin the current behavior of any inherited task files that lack verified characterization and stop to record the passing tests."
			: "";
	return `trume: starting task ${next.id} (${next.title}) of ${feature.id}: ${next.reqs.join(", ")}; planned files: ${next.files.join(", ")}. TEST step.${inherit} Write tests that mention ${next.reqs.join(", ")}, run them red, then stop.`;
}

// Stop during implement/evaluate: a finished task needs its checklist, then
// hands off; after the last task the feature is evaluated and closed.
export async function featureTaskStop(
	projectRoot: string,
	sessionId: string,
	config: ProjectConfig,
): Promise<StopDecision | undefined> {
	const state = readState(stateFilePath(projectRoot));
	let feature = state.feature;
	if (feature?.route !== "feature") return undefined;

	if (feature.phase === "implement") {
		const prefix = `${feature.id}-`;
		const taskId = state.task?.id.startsWith(prefix)
			? state.task.id.slice(prefix.length)
			: undefined;
		const planTask = feature.tasks?.find((task) => task.id === taskId);
		if (state.task && isReviewBlocked(state.task)) {
			const path = taskEscalation(feature, state.task.id);
			return remindOnce(
				projectRoot,
				feature,
				"review-blocked:" +
					state.task.id +
					":" +
					(state.task.lastReviewFile ?? ""),
				"trume: two failed reviews blocked " +
					state.task.id +
					". Read " +
					path +
					" and report the failing requirements (" +
					state.task.reqs.join(", ") +
					") in plain words. Run trume next for independent work. When the user gives direction, run trume resume yourself in that turn.",
			);
		}
		if (state.task?.phase !== "done" || !planTask || planTask.done) {
			return undefined;
		}
		// The reviewed tests must still be the locked ones before the task lands.
		const tampered = verifyLockedTestHashes(
			projectRoot,
			state.task.lockedTests,
		);
		if (tampered.length) {
			return remindOnce(
				projectRoot,
				feature,
				`locked:${planTask.id}:${tampered.join(",")}`,
				`trume: IMPLEMENT — task ${planTask.id} passed review, but locked test files changed afterwards: ${tampered.join(", ")}.\nNext: Restore the locked version, then stop again.`,
			);
		}
		const planText = readDoc(projectRoot, feature, "plan");
		const problems = checklistProblems(
			planText,
			planTask.id,
			planTask.checkItems,
		);
		if (problems.length) {
			return remindOnce(
				projectRoot,
				feature,
				`checklist:${planTask.id}:${planText}`,
				`trume: IMPLEMENT — task ${planTask.id} passed review but its checklist in ${stagePath(feature, "plan")} is not done: ${problems.join("; ")}.\nNext: Tick [x] the items that are done, or write "— changed: reason" / "— skipped: reason", then stop.`,
			);
		}
		const tasks = (feature.tasks ?? []).map((task) =>
			task.id === planTask.id ? { ...task, done: true } : task,
		);
		if (state.parent) {
			const target = config.repos
				? "the workspace feature branches"
				: `branch ${state.parent.branch}`;
			const failure = mergeTaskWorktree(projectRoot, state, planTask);
			if (failure) {
				return remindOnce(
					projectRoot,
					feature,
					`merge:${planTask.id}:${failure}`,
					`trume: IMPLEMENT — task ${planTask.id} passed review but could not be merged into ${target}: ${failure}.\nNext: Resolve the conflict in ${state.parent.root} and stop to retry. Ask in plain words if the resolution needs a product decision.`,
				);
			}
			setFeature(projectRoot, { ...feature, tasks, lastSession: sessionId });
			return {
				type: "continue",
				reason: `trume: task ${planTask.id} is committed and merged into ${target} (${state.parent.root}). Report back to the orchestrator in the main checkout so it can start the next tasks or evaluate the feature.`,
			};
		}
		const remaining = tasks.find((task) => !task.done);
		feature = {
			...feature,
			tasks,
			lastSession: sessionId,
			phase: remaining ? "implement" : "evaluate",
		};
		setFeature(projectRoot, feature);
		if (remaining) {
			return {
				type: "continue",
				reason: `trume: task ${planTask.id} is done. ${advanceTask}`,
			};
		}
	}
	if (feature.phase !== "evaluate") return undefined;
	// Every task is merged: drop the task worktrees (multi mode) first.
	const left: string[] = [];
	if (!state.parent) pruneMergedWorktrees(projectRoot, left);
	const cleanup = left.length ? `\n${left.join("\n")}` : "";

	const { problems, test, exitCode } = await evaluationProblems(
		projectRoot,
		feature,
		config,
	);
	const cutover = feature.migrationUnits
		? cutoverEvidence(projectRoot, feature)
		: undefined;
	if (cutover) problems.push(...cutover.problems);
	// approvals.migrationCutover: false lets a passing evaluation cut over,
	// unless a unit cites a deviation from the legacy behavior.
	const needsCutoverApproval =
		cutover &&
		(config.migrationCutover !== false || cutover.deviations) &&
		feature.approvals?.cutover !== cutover.version;
	const cutoverStatus = cutover
		? problems.length
			? "Blocked by evaluation"
			: needsCutoverApproval
				? awaitingCutover
				: config.migrationCutover === false &&
						feature.approvals?.cutover !== cutover.version
					? "Approved by configuration (approvals.migrationCutover: false)"
					: "Approved by user"
		: undefined;
	const report = writeEvaluation(
		projectRoot,
		feature,
		problems,
		test,
		exitCode,
		cutoverStatus,
	);
	if (problems.length) {
		const decision = remindOnce(
			projectRoot,
			feature,
			`evaluate:${problems.join("\n")}`,
			`trume: EVALUATE — the evaluation of ${feature.id} does not pass: ${problems.join("; ")}.\nNext: Fix the listed problems and run the checks again, then stop.${cleanup}`,
		);
		return decision.type === "allow" && cleanup
			? { type: "continue", reason: left.join("\n") }
			: decision;
	}
	if (cutover && needsCutoverApproval) {
		if (feature.approvalAsked === cutover.version) return { type: "allow" };
		if (
			!setFeature(
				projectRoot,
				{ ...feature, approvalAsked: cutover.version },
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: EVALUATE — ${feature.id} passed evaluation and needs a cutover decision. Evidence: ${cutover.targets.join(", ")}.\nNext: Review parity, deviations and rollback with the user. Ask in plain words whether to proceed. When they say yes, run trume approve ${feature.id} cutover yourself and relay its notice.`,
		};
	}
	const closeProblems = [
		...evaluationReportProblems(
			report,
			config.repos && {
				repos: Object.keys(config.repos),
				shipped: shippedRepos(projectRoot, config, feature),
			},
		),
		...staleDeliveryRows(projectRoot, config, report),
	];
	if (closeProblems.length) {
		// Not delivered yet: a fresh clone must not read this report as closed.
		writeAtomic(
			join(projectRoot, stagePath(feature, "evaluation")),
			report.replace(/^verdict: pass$/m, "verdict: delivery pending"),
		);
		return remindOnce(
			projectRoot,
			feature,
			`ship:${closeProblems.join(",")}`,
			`trume: EVALUATE — verification passed and the delivery record is incomplete. ${closeProblems.join(". ")}.\nNext: Use ${skillName("ship", config.install)} and record the commit, branch, PR and green CI in ## Delivery of ${stagePath(feature, "evaluation")}, then stop to close the feature.`,
		);
	}
	const evaluation = stagePath(feature, "evaluation");
	const closeReport = `${report.trimEnd()}\n\n${backlogCloseLine(projectRoot, feature.id)}\n`;
	// The tests ran for a while: close only the feature that was evaluated.
	if (
		!setFeature(projectRoot, { ...feature, phase: "closed" }, feature, () => {
			writeAtomic(join(projectRoot, evaluation), closeReport);
			markBacklog(projectRoot, feature.id);
		})
	)
		return { type: "allow" };
	appendTaskAudit(projectRoot, {
		action: "feature-close",
		taskId: feature.id,
		reason: cutover
			? `${feature.id} passed migration evaluation and the user approved cutover`
			: `${feature.id} passed evaluation and closed`,
		targets: [evaluation, ...(cutover?.targets ?? [])],
	});
	return {
		type: "continue",
		reason: `trume: ${feature.id} is closed.\nNext: Give the user the same report as ${evaluation} in your final message.${cleanup}\n\n${closeReport}`,
	};
}

function markBacklog(root: string, featureId: string): void {
	const backlog = join(root, inputBacklog);
	if (!existsSync(backlog)) return;
	const before = readFileSync(backlog, "utf8");
	const after = markBacklogClosed(before, featureId);
	if (after !== before) writeAtomic(backlog, after);
}

function cutoverEvidence(root: string, feature: Feature) {
	const units = feature.migrationUnits ?? [];
	const proof = parityEvidence(root, feature, units);
	if (proof.legacyVersion !== feature.legacyVersion)
		proof.problems.push(
			"restore the legacy observations recorded before implementation and put target results in the target fields",
		);
	try {
		requireBaseline(root, feature.id);
		if (
			JSON.stringify([...units].sort()) !==
			JSON.stringify(migrationUnits(root, feature.id).sort())
		)
			proof.problems.push(
				"the current unit map differs from the units assigned to this feature",
			);
	} catch (error) {
		proof.problems.push(error instanceof Error ? error.message : String(error));
	}
	return {
		...proof,
		version: hash(
			JSON.stringify([
				feature.id,
				proof.version,
				readDoc(root, feature, "spec"),
				readState(stateFilePath(root)).baselineApproval,
			]),
		),
	};
}

// Full test run plus REQ coverage: every spec REQ appears in a test file.
async function evaluationProblems(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
) {
	const problems: string[] = [];
	let exitCode: number | undefined;
	const test = testLabel(projectRoot, config);
	if (test === undefined) {
		problems.push("trume/project.yaml has no commands.test");
	} else {
		const result = await stableFullRun(projectRoot, config);
		exitCode = result.exitCode;
		if (!result.passed) problems.push(`test command fails (${test})`);
		else if (!result.stable)
			problems.push(
				"files kept changing while the tests ran (or the code is not in a git checkout), so no green run covers the current code",
			);
	}
	const spec = readDoc(projectRoot, feature, "spec");
	if (feature.approvals?.spec && hash(spec) !== feature.approvals.spec)
		problems.push(
			`${stagePath(feature, "spec")} differs from the approved spec; restore it or approve the change again`,
		);
	const mentioned = new Set<string>();
	for (const file of Object.keys(
		snapshotTestFiles(projectRoot, config.paths.tests, config.paths.ignore),
	)) {
		const text = readFileSync(join(projectRoot, file), "utf8");
		for (const id of text.match(/\bREQ-\d+\b/g) ?? []) mentioned.add(id);
	}
	for (const id of specReqs(spec)) {
		if (!mentioned.has(id)) problems.push(`${id} is not mentioned by any test`);
	}
	for (const task of feature.tasks ?? []) {
		if (!task.blockedTask) continue;
		const changed = verifyLockedTestHashes(
			projectRoot,
			task.blockedTask.lockedTests,
		);
		if (changed.length)
			problems.push(`Locked tests changed: ${changed.join(", ")}`);
	}
	return { problems, test, exitCode };
}

function writeEvaluation(
	projectRoot: string,
	feature: Feature,
	problems: string[],
	test: string | undefined,
	exitCode: number | undefined,
	cutoverStatus?: string,
) {
	const spec = readDoc(projectRoot, feature, "spec");
	const reqs = specReqs(spec);
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	mkdirSync(dirname(file), { recursive: true });
	const previous = existsSync(file) ? readFileSync(file, "utf8") : "";
	const prior = sectionBodies(previous);
	const built =
		prior.get("What Was Built") ||
		sectionBodies(spec).get("Goal") ||
		feature.name;
	const delivery =
		prior.get("Delivery") ||
		"| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |";
	const assumptions = decisionRows(spec).filter((row) => row[5] === "assumed");
	const sources = inputSources(projectRoot, feature.id);
	const sourceLine = ([id, file, heading, target, why]: string[]) =>
		"- " +
		id +
		" " +
		file +
		" §" +
		heading +
		(target === feature.id ? "" : ` (${target}${why ? ` — ${why}` : ""})`);
	const report = [
		"---",
		"template: feature/evaluation",
		`feature: ${feature.id}`,
		`date: ${new Date().toISOString().slice(0, 10)}`,
		// A fresh clone treats "pass" as closed: a pending cutover is not.
		`verdict: ${problems.length ? "fail" : cutoverStatus === awaitingCutover ? "cutover pending" : "pass"}`,
		"---",
		"",
		`# ${feature.id} — Evaluation`,
		"",
		"## What Was Built",
		built,
		"",
		"## Tests",
		`- Command: ${test ?? "(missing)"}`,
		`- Exit code: ${exitCode ?? "(unavailable)"}`,
		"",
		"## Assumptions To Check",
		...(assumptions.length
			? assumptions.map(
					(row) => `- ${row[0]} ${row[1]} — ${row[2]} (${row[4]})`,
				)
			: ["None."]),
		"",
		"## Input Sections Used",
		...(sources.used.length ? sources.used.map(sourceLine) : ["None."]),
		"",
		"## Input Sections Skipped",
		...(sources.skipped.length ? sources.skipped.map(sourceLine) : ["None."]),
		"",
		"## Delivery",
		delivery,
		"",
		"## Requirements",
		...reqs.map(
			(id) =>
				`- ${id}: ${problems.some((p) => p.startsWith(`${id} `)) ? "no test" : "tested"}`,
		),
		"",
		"## Problems",
		...(problems.length ? problems.map((p) => `- ${p}`) : ["None."]),
		...(cutoverStatus
			? [
					"",
					"## Migration cutover",
					"",
					`Units: ${feature.migrationUnits?.join(", ")}`,
					`Decision: ${cutoverStatus}.`,
				]
			: []),
		"",
	].join("\n");
	if (report !== previous) writeAtomic(file, report);
	return report;
}

// Workspace repos the feature changed: recorded with changes (no base), or
// whose feature branch moved past the commit a task started from.
function shippedRepos(
	root: string,
	config: ProjectConfig,
	feature: Feature,
): string[] {
	return projectRepos(root, config)
		.filter((repo) => {
			const recorded = feature.repos?.[repo.key];
			if (!recorded) return false;
			// Uncommitted work still has to be committed and shipped.
			if (!recorded.base || gitOutput(repo.dir, codeStatus)?.length)
				return true;
			const head = gitOutput(repo.dir, ["rev-parse", recorded.branch]);
			return head?.toString("utf8").trim() !== recorded.base;
		})
		.map((repo) => repo.key);
}

// The code a Delivery row vouches for, without trume's own files (this
// report, the runtime folder, installed assets).
const codePaths = [
	"--",
	".",
	":(exclude)trume",
	":(exclude).trume",
	...installPathspecs,
];
const codeStatus = ["status", "--porcelain", ...codePaths];

// Each row's commit must hold the code in the checkout now: CI on an older
// commit, or a checkout with later edits, does not cover what closes.
function staleDeliveryRows(
	root: string,
	config: ProjectConfig,
	report: string,
): string[] {
	const repos = projectRepos(root, config);
	const rows = (sectionBodies(report).get("Delivery") ?? "")
		.split(/\r?\n/)
		.map(tableCells)
		.slice(2);
	return rows.flatMap(([name = "", commit = ""]) => {
		const key = name.replaceAll("`", "");
		const repo = config.repos
			? repos.find((candidate) => candidate.key === key)
			: repos[0];
		if (!repo || !/^[0-9a-f]{7,64}$/i.test(commit)) return [];
		if (!gitOutput(repo.dir, ["rev-parse", "--git-dir"])) return [];
		const same =
			gitOutput(repo.dir, ["diff", "--quiet", commit, ...codePaths]) &&
			!gitOutput(repo.dir, [
				"ls-files",
				"--others",
				"--exclude-standard",
				...codePaths,
			])?.length;
		return same
			? []
			: [
					`Delivery commit ${commit} for ${key} does not hold the current code; commit and push every change, then record the commit CI passed on`,
				];
	});
}

// Workspace only: rows must name its repos, and each repo the feature
// changed (shipped) needs its own row.
export function evaluationReportProblems(
	report: string,
	workspace?: { repos: readonly string[]; shipped: readonly string[] },
): string[] {
	const sections = sectionBodies(report);
	const required = [
		"What Was Built",
		"Tests",
		"Assumptions To Check",
		"Input Sections Used",
		"Input Sections Skipped",
		"Delivery",
	];
	const problems = required
		.filter((section) => !sections.get(section))
		.map((section) => `Fill ## ${section}`);
	const tests = sections.get("Tests") ?? "";
	if (
		!/^- Command: (?!\(missing\))\S/m.test(tests) ||
		!/^- Exit code: 0$/m.test(tests)
	)
		problems.push("Tests needs the actual passing command and exit code");
	const rows = (sections.get("Delivery") ?? "").split(/\r?\n/).map(tableCells);
	const [header, separator, ...entries] = rows;
	if (
		header?.join("|") !== "Repository|Commit|Branch|PR|CI" ||
		separator?.length !== 5 ||
		!separator.every((value) => /^:?-+:?$/.test(value)) ||
		!entries.length ||
		entries.some(
			([repo, commit, branch, pr, ci]) =>
				!repo ||
				!commit ||
				!/^[0-9a-f]{7,64}$/i.test(commit) ||
				!branch ||
				!pr ||
				!/^https:\/\/[^\s/]+\/.+\/pull\/\d+$/.test(pr) ||
				!ci ||
				!/^(?:pass|passed|green|success)(?:\s|$)/i.test(ci),
		)
	)
		problems.push(
			"Delivery needs a Repository | Commit | Branch | PR | CI table with a row for each shipped repository",
		);
	if (!workspace) return problems;
	const listed = entries.map(([repo]) => repo?.replaceAll("`", "") ?? "");
	const unknown = listed.filter((repo) => !workspace.repos.includes(repo));
	if (unknown.length)
		problems.push(
			`Delivery names ${unknown.join(", ")}, which is not a workspace repo (${workspace.repos.join(", ")})`,
		);
	const missing = workspace.shipped.filter((repo) => !listed.includes(repo));
	if (missing.length)
		problems.push(`Delivery has no row for ${missing.join(", ")}`);
	return problems;
}

export function featureContextLine(
	feature: Feature | undefined,
	install: InstallMode = "plugin",
	root?: string,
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
		return `trume: quick fix in progress (skill ${skillName("tdd", install)}): ${feature.name}. Reproduce it with a failing test, then fix it. When verified, run trume done in the user turn or close through the normal Stop checks.`;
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
	const migration = feature.migrationUnits
		? ` Migration units: ${feature.migrationUnits.join(", ")}. Read the legacy semantics and capture legacy runs in the parity evidence under ${parityDirectory(feature)}/ before implementation.`
		: "";
	return `trume: feature ${feature.id} (${feature.name}) is at step ${doc.toUpperCase()} (skill ${skillName(doc, install)}) — fill in ${guideFor(feature, doc, root)}. Run trume next when it is checked.${waiting}${reference}${migration}`;
}
