import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HookCli } from "../hooks/types.ts";
import {
	designEvidence,
	designPresentation,
	ensureDesignDocs,
	recordDesignChoice,
	recordSpecDesign,
} from "./design.ts";
import {
	clearDesignEscalation,
	openFeature,
	remindOnce,
	setFeature,
} from "./feature.ts";
import {
	approvalDocs,
	designGuide,
	designVersion,
	docPath,
	docProblems,
	ensureDoc,
	guideFor,
	missingDocSections,
	planApprovalGuide,
	planDesignCurrent,
	planSpecCurrent,
	readDoc,
	specStillApproved,
	validDesignEvidence,
} from "./feature-documents.ts";
import { advanceTask } from "./feature-tasks.ts";
import { foundationProblems } from "./foundation.ts";
import { matchesHash, sha256 } from "./hash.ts";
import {
	initialInputsForPhase,
	pendingInitialInputs,
	sourceMap,
	unmappedHeadings,
} from "./inputs.ts";
import {
	designOptionFile,
	designPath,
	stagePath,
	taskReview,
} from "./layout.ts";
import { legacyEvidence } from "./migration-parity.ts";
import {
	approvedSpecRevision,
	parallelOverlaps,
	parsePlan,
	sameTaskScope,
	sectionBodies,
	specReqs,
} from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import {
	type Feature,
	maxAttempts,
	stateFilePath,
	updateState,
	writeAtomic,
} from "./state.ts";
import { renderFeatureDoc } from "./templates.ts";
import { completedTestReqs } from "./test-lock.ts";
import { specReviewVersion, supportingDocsVersion } from "./user-turn.ts";
import { documentOrder as docOrder, type StopDecision } from "./workflow.ts";

// The last review report of a task. It is committed, so it outlives .trume.
function reviewPassed(root: string, feature: Feature, taskId: string) {
	let report = "";
	for (let number = 1; ; number++) {
		const file = taskReview(feature, `${feature.id}-${taskId}`, number);
		if (!existsSync(join(root, file))) break;
		report = readFileSync(join(root, file), "utf8");
	}
	return /^verdict: pass\r?$/m.test(report);
}

function stopDesign(
	projectRoot: string,
	feature: Feature,
	explicit = false,
	host?: HookCli,
): StopDecision {
	const currentSpec = readDoc(projectRoot, feature, "spec");
	const approved = specStillApproved(projectRoot, feature, currentSpec);
	const screensRemoved = approved && !sectionBodies(currentSpec).has("Screens");
	if (!screensRemoved && (feature.design?.rejections ?? 0) >= maxAttempts)
		return { type: "allow" };
	if (!approved || screensRemoved) {
		const { design: previousDesign, ...approvals } = feature.approvals ?? {};
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					phase: "spec",
					approvalAsked: undefined,
					approvals: approved ? approvals : undefined,
					design: undefined,
				},
				feature,
				() => clearDesignEscalation(projectRoot, feature),
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: screensRemoved
				? "trume: the approved spec no longer has Screens.\nNext: Run trume next from Spec to continue toward Plan."
				: "trume: DESIGN — the spec changed during Design.\nNext: Run the independent reviewer on the current spec. Approve it after a pass, then run trume next.",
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
			explicit,
		);
	}
	const choice = feature.design?.selected;
	if (choice && feature.approvals?.design === evidence.version) {
		const issue = planEntryProblem(projectRoot, feature);
		if (issue) return remindOnce(projectRoot, feature, issue, issue, explicit);
		const next: Feature = {
			...feature,
			phase: "plan",
			approvalAsked: undefined,
		};
		const advanced = updateState(stateFilePath(projectRoot), (state) => {
			if (JSON.stringify(state.feature) !== JSON.stringify(feature))
				return false;
			const spec = readDoc(projectRoot, feature, "spec");
			if (!specStillApproved(projectRoot, feature, spec)) return false;
			// A mockup changed since the check: present the new set instead.
			const current = designEvidence(root, feature.design?.rejectedOptions);
			if (
				validDesignEvidence(projectRoot, feature).version !== evidence.version
			)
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
					next.approvals = {
						...feature.approvals,
						spec: revision.hash,
						specSupport: supportingDocsVersion(projectRoot, next),
					};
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
			reason: `trume: design ${choice} approved. Next step of ${feature.id}: PLAN — use ${designPath(feature, designOptionFile(choice))} as the reference for UI tasks. ${next.layeredPlan ? guideFor(next, "plan", projectRoot, host) : `Fill in ${guideFor(next, "plan", projectRoot, host)} Run trume next after checking it.`}`,
		};
	}
	if (feature.approvalAsked === evidence.version && !explicit)
		return { type: "allow" };
	const present = designPresentation(readProjectConfig(projectRoot).ui.mockups);
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				approvalAsked: evidence.version,
				planAskedAt:
					feature.approvalAsked === evidence.version
						? feature.planAskedAt
						: new Date().toISOString(),
			},
			feature,
		)
	)
		return { type: "allow" };
	return {
		type: "continue",
		reason: `trume: DESIGN — the three mockups in ${stagePath(feature, "design")} are ready for a user decision.\nNext: ${present} Ask the user in plain words to pick A, B, C or reject. When they answer, run trume approve ${feature.id} design A|B|C|reject yourself and relay its notice.`,
	};
}

export function planEntryProblem(
	root: string,
	feature: Feature,
): string | undefined {
	const config = readProjectConfig(root);
	const missing = foundationProblems(root, config);
	const unmapped = unmappedHeadings(root, config.mode === "docs");
	const undigested = pendingInitialInputs(root, initialInputsForPhase(feature));
	const digest = undigested.length
		? "Digest these inputs before Plan: " +
			undigested.join(", ") +
			". Follow the Research skill’s input digest guide."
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

export function planLegacyEvidence(root: string, feature: Feature) {
	if (!feature.migrationUnits || !feature.dir) return;
	const { version, problems } = legacyEvidence(
		root,
		feature,
		feature.migrationUnits,
	);
	const missing = problems.join("; ");
	return {
		version,
		missing,
		problem: missing
			? `trume: PLAN — legacy behavior evidence is incomplete. ${missing}.\nNext: Test the existing legacy behavior and record the results before implementing.`
			: undefined,
	};
}

// Stop while a feature is in a doc step; undefined hands Stop back to the
// normal verification (implement and later, or a quick fix).
export function featureStop(
	projectRoot: string,
	sessionId?: string,
	explicit = false,
	host?: HookCli,
	nativePlanning = false,
): StopDecision | undefined {
	const feature = openFeature(projectRoot);
	if (feature?.route !== "feature") return undefined;
	if (feature.phase === "design")
		return stopDesign(projectRoot, feature, explicit, host);
	const doc = docOrder.find((name) => name === feature.phase);
	if (!doc) return undefined;
	if (doc === "plan") {
		if (nativePlanning && feature.layeredPlan) return { type: "allow" };
		const issue = planEntryProblem(projectRoot, feature);
		if (issue) return remindOnce(projectRoot, feature, issue, issue, explicit);
	}

	ensureDoc(projectRoot, feature, doc);
	const content = readDoc(projectRoot, feature, doc);
	const untouched =
		content === renderFeatureDoc(doc, feature) ||
		content === renderFeatureDoc(doc, feature, projectRoot);
	if (
		doc === "plan" &&
		matchesHash(content, feature.planToRevise ?? "") &&
		!untouched
	) {
		return remindOnce(
			projectRoot,
			feature,
			`stale-plan:${content}`,
			"trume: PLAN — the plan predates the current spec or design.\nNext: Review and update this plan before starting tasks. If it still fits, add a line to it that says so.",
			explicit,
		);
	}
	// Leaving Plan: a spec edited (or re-approved) since then decides again
	// whether Design is needed, so an added or dropped ## Screens counts too.
	if (doc === "plan" && !planSpecCurrent(projectRoot, feature)) {
		const {
			design: previousDesign,
			plan: previousPlan,
			...approvals
		} = feature.approvals ?? {};
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					phase: "spec",
					approvalAsked: undefined,
					planAskedAt: undefined,
					nativePlanReview: undefined,
					approvals,
					...(feature.design && {
						design: { ...feature.design, selected: undefined },
					}),
					planToRevise: sha256(content),
				},
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: PLAN — the spec or its supporting documents for ${feature.id} changed during Plan.\nNext: Run the independent reviewer on ${stagePath(feature, "spec")}, approve it again after a pass and run trume next.`,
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
	if (
		approvalDocs.includes(doc) &&
		!specStillApproved(projectRoot, feature, content)
	) {
		// approvalAsked keys the reminder to the version that needs review.
		const version = specReviewVersion(projectRoot, feature, content);
		if (feature.approvalAsked === version && !explicit)
			return { type: "allow" };
		if (
			!setFeature(projectRoot, { ...feature, approvalAsked: version }, feature)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: SPEC — ${stagePath(feature, doc)} is complete and needs a passing review.\nNext: Run the independent reviewer against Research, Brainstorm (if present) and Grill. Fix and re-review any issues. On a pass, run trume approve ${feature.id} ${doc}, relay its notice and run trume next.`,
		};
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
		if (!planDesignCurrent(projectRoot, feature)) {
			const {
				design: previousApproval,
				plan: previousPlan,
				...approvals
			} = feature.approvals ?? {};
			if (
				!setFeature(
					projectRoot,
					{
						...feature,
						phase: "design",
						approvalAsked: undefined,
						planAskedAt: undefined,
						nativePlanReview: undefined,
						approvals,
						design: { ...feature.design, selected: undefined },
						planToRevise: sha256(content),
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
		const next: Feature = {
			...feature,
			phase: nextDoc,
			approvalAsked: undefined,
			...(nextDoc === "plan" && {
				planSpecVersion: specReviewVersion(projectRoot, feature),
			}),
		};
		ensureDoc(projectRoot, next, nextDoc);
		if (!setFeature(projectRoot, next, feature)) return { type: "allow" };
		const guide = guideFor(next, nextDoc, projectRoot, host);
		return {
			type: "continue",
			reason: `trume: ${stagePath(feature, doc)} is complete. Next step of ${feature.id}: ${nextDoc.toUpperCase()} — ${nextDoc === "plan" && next.layeredPlan ? guide : `fill in ${guide} Run trume next when it is checked.`}`,
		};
	}

	// A valid plan: store its tasks; the first one starts in a fresh session.
	const observed = planLegacyEvidence(projectRoot, feature);
	if (observed?.problem) {
		return remindOnce(
			projectRoot,
			feature,
			`legacy:${observed.missing}`,
			observed.problem,
			explicit,
		);
	}
	if (feature.layeredPlan) {
		const version = sha256(content);
		if (!matchesHash(content, feature.approvals?.plan ?? ""))
			return requestPlanApproval(projectRoot, feature, version, explicit);
		if (!explicit)
			return remindOnce(
				projectRoot,
				feature,
				`plan-approved:${version}`,
				"trume: PLAN — the current plan is approved. Run trume next to advance.",
			);
	}
	const { tasks, checkedTaskIds } = parsePlan(
		content,
		specReqs(readDoc(projectRoot, feature, "spec")),
		feature.layeredPlan,
	);
	const planned = tasks.map((task) => {
		const previous = feature.tasks?.find(({ id }) => id === task.id);
		const sameScope = previous && sameTaskScope(previous, task);
		return {
			...task,
			done:
				checkedTaskIds.has(task.id) &&
				(feature.tasks
					? Boolean(sameScope && previous.done)
					: reviewPassed(projectRoot, feature, task.id)),
			...(sameScope && {
				blockedTask: previous.blockedTask,
				testReqs: previous.testReqs,
			}),
		};
	});
	const phase = planned.every((task) => task.done) ? "evaluate" : "implement";
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				phase,
				approvalAsked: undefined,
				planAskedAt: undefined,
				nativePlanReview: undefined,
				...(observed && {
					legacyVersion: observed.version,
					testReqs: completedTestReqs(projectRoot, {
						...feature,
						tasks: planned,
					}),
				}),
				// Nothing recorded which tests the recovered tasks added.
				...(!feature.tasks &&
					planned.some((task) => task.done) && { testReqs: undefined }),
				planToRevise: undefined,
				planSpecVersion: undefined,
				tasks: planned,
				...(sessionId && { lastSession: sessionId }),
			},
			feature,
			() => {
				if (
					feature.layeredPlan &&
					(readDoc(projectRoot, feature, "plan") !== content ||
						!planSpecCurrent(projectRoot, feature) ||
						!planDesignCurrent(projectRoot, feature))
				)
					throw new Error(
						"The plan, spec or design changed. Review the current plan before advancing.",
					);
			},
		)
	)
		return { type: "allow" };
	if (phase === "evaluate")
		return {
			type: "continue",
			reason: `trume: the plan of ${feature.id} is valid and every task is done. Run trume next to evaluate the feature.`,
		};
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

function requestPlanApproval(
	root: string,
	feature: Feature,
	version: string,
	explicit: boolean,
): StopDecision {
	if (feature.approvalAsked === version && feature.planAskedAt) {
		if (!explicit) return { type: "allow" };
	} else if (
		!setFeature(
			root,
			{
				...feature,
				approvalAsked: version,
				planAskedAt: new Date().toISOString(),
			},
			feature,
		)
	) {
		return { type: "allow" };
	}
	return {
		type: "continue",
		reason: `trume: PLAN — the current plan is ready and needs user approval.\nNext: ${planApprovalGuide(feature)}`,
	};
}
