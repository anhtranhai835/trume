import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	approveBaseline,
	baselineApproved,
	baselineEvidence,
	requireBaseline,
} from "./baseline.ts";
import { type DesignOption, designChoice } from "./design.ts";
import {
	assertCanOpenFeature,
	closedFeaturePath,
	keepClosedFeature,
	openFeature,
	setFeature,
	writeDesignEscalation,
} from "./feature.ts";
import {
	designChanged,
	docProblems,
	missingDocSections,
	planDesignCurrent,
	planSpecCurrent,
	readDoc,
	specStillApproved,
	validDesignEvidence,
} from "./feature-documents.ts";
import {
	cutoverApprovalVersion,
	cutoverEvidence,
	featureMentionedReqs,
	markBacklog,
	readEvaluation,
	taskHint,
} from "./feature-evaluation.ts";
import { matchesHash, sha256 } from "./hash.ts";
import {
	backlogItems,
	markBaselineBacklogOpen,
	passedEvaluations,
} from "./inputs.ts";
import {
	designDoc,
	designGrill,
	designOptionFile,
	designPath,
	runtimeEscalation,
	stagedFeature,
	stagePath,
} from "./layout.ts";
import { refreshMigrationUnits } from "./migration-parity.ts";
import {
	approvedSpecRevision,
	parsePlan,
	sectionBodies,
	specReqs,
} from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	type Feature,
	maxAttempts,
	readState,
	stateFilePath,
	type UserPrompt,
	writeAtomic,
} from "./state.ts";
import { discardTask } from "./task.ts";
import type { FeatureDoc } from "./templates.ts";
import { unknownTestRequirements } from "./test-lock.ts";
import {
	type CheckDocumentReview,
	needsUserAnswer,
	specReviewVersion,
	supportingDocsVersion,
} from "./user-turn.ts";

// A feature closed by trume 1.0.2, or in another clone, left only documents.
function closedFromDocuments(root: string, id: string, name = id): Feature {
	const feature: Feature = {
		...stagedFeature(id, name),
		name:
			backlogItems(root).find((item) => item.id === id)?.name ??
			name.replace(/^F\d+-?/i, "").replaceAll("-", " "),
		route: "feature",
		phase: "closed",
	};
	const plan = readDoc(root, feature, "plan");
	if (sectionBodies(plan).has("Test Plan")) feature.layeredPlan = true;
	const reqs = specReqs(readDoc(root, feature, "spec"));
	const { tasks } = parsePlan(plan, reqs, feature.layeredPlan);
	feature.tasks = tasks.map((task) => ({ ...task, done: true }));
	return feature;
}

// The closed feature to revise: the last one, or an earlier one by its ID.
function closedFeature(projectRoot: string, current?: Feature, id?: string) {
	if (current && current.phase !== "closed")
		throw new Error(
			`Revision requires a closed feature. ${current.id} (${current.name}) is still open.`,
		);
	if (current?.route === "feature" && (!id || id === current.id))
		return current;
	const runtime = join(projectRoot, ".trume");
	const passed = passedEvaluations(projectRoot);
	const kept = [
		...new Set([
			...(existsSync(runtime) ? readdirSync(runtime) : []).flatMap(
				(file) => /^closed-(F\d+)\.json$/.exec(file)?.[1] ?? [],
			),
			...passed.keys(),
		]),
	];
	const wanted = id ?? (kept.length === 1 ? kept[0] : undefined);
	if (wanted && kept.includes(wanted)) {
		const { feature } = readState(closedFeaturePath(projectRoot, wanted));
		if (feature) return feature;
		return closedFromDocuments(projectRoot, wanted, passed.get(wanted));
	}
	throw new Error(
		`Revision requires a closed feature.${kept.length ? ` Run trume revise with one of: ${kept.join(", ")}.` : ""}`,
	);
}

export function reviseFeature(projectRoot: string, id?: string): string {
	const current = openFeature(projectRoot);
	const feature = closedFeature(projectRoot, current, id?.toUpperCase());
	const migration = readProjectConfig(projectRoot).mode === "migration";
	if (migration) requireBaseline(projectRoot, feature.id);
	const next: Feature = {
		...(migration ? refreshMigrationUnits(projectRoot, feature) : feature),
		phase: "spec",
		specRevision:
			feature.specRevision ??
			approvedSpecRevision(readDoc(projectRoot, feature, "spec")),
		revisionRequired: true,
		reminded: undefined,
		approvalAsked: undefined,
		planAskedAt: undefined,
		nativePlanReview: undefined,
		approvals: undefined,
		design: undefined,
		tasks: feature.tasks?.filter((task) => task.done),
		// The old branches may be merged and gone: the revision records its own.
		repos: undefined,
		planToRevise: sha256(readDoc(projectRoot, feature, "plan")),
	};
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	if (
		!setFeature(projectRoot, next, current, (state) => {
			// An unfinished task is not the closed feature's to discard.
			assertCanOpenFeature(state);
			if (feature !== current) keepClosedFeature(projectRoot, state);
			rmSync(closedFeaturePath(projectRoot, feature.id), { force: true });
			discardTask(projectRoot, state);
			const { mode } = readProjectConfig(projectRoot);
			const baseline =
				state.baselineApproval && (mode === "inherit" || mode === "migration")
					? baselineEvidence(projectRoot, mode)
					: undefined;
			const baselineChanged = markBacklog(projectRoot, feature.id, true);
			if (
				baselineChanged &&
				baseline &&
				baselineApproved(baseline, state.baselineApproval)
			) {
				// Carry forward only the reviewed evidence and our backlog edit.
				const reopened = markBaselineBacklogOpen(baseline.content, feature.id);
				if (reopened !== baseline.content)
					state.baselineApproval = baseline.versionFor(reopened);
			}
			if (!existsSync(file)) return;
			writeAtomic(
				file,
				readFileSync(file, "utf8")
					.replace(
						/^## Delivery\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m,
						"## Delivery\n\n",
					)
					.replace(/^verdict: pass$/m, "verdict: revision pending"),
			);
		})
	)
		throw new Error("The active feature changed. Read trume status.");
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: feature.id,
		reason: `reopened ${feature.id} for revision`,
		targets: [stagePath(feature, "spec")],
	});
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
	const { feature, parent } = readState(stateFilePath(projectRoot));
	if (doc === "spec" && parent)
		throw new Error(
			`Revise and approve the spec in the main checkout (${parent.root}).`,
		);
	if (feature?.route !== "feature") {
		throw new Error("No feature is open to approve.");
	}
	if (feature.phase === "closed")
		throw new Error(
			`${feature.id} is closed. Run trume revise to change its spec.`,
		);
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
	const approvals: Record<string, string> = {
		...feature.approvals,
		[doc]: sha256(content),
	};
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				approvals,
				...(doc === "spec" && {
					specRevision: approvedSpecRevision(content),
					revisionRequired: undefined,
				}),
			},
			feature,
			(state) => {
				if (doc !== "spec") return;
				if (feature.phase === "evaluate") {
					const { scoped, mentioned } = featureMentionedReqs(
						projectRoot,
						feature,
						readProjectConfig(projectRoot),
						state.task,
					);
					const reqs = specReqs(content);
					const missing = reqs.filter((id) => !mentioned.has(id));
					const mismatches = missing.map(
						(id) =>
							`${id} is not covered by this feature's tests${taskHint(feature, id)}`,
					);
					if (scoped)
						mismatches.push(...unknownTestRequirements(mentioned, reqs));
					const planned =
						mismatches.length === missing.length &&
						missing.every((id) => taskHint(feature, id));
					if (mismatches.length)
						throw new Error(
							`Cannot approve ${file} in Evaluate. ${mismatches.join(". ")}.${planned ? "" : ` Revert the edit, close ${feature.id}, then run trume revise.`}`,
						);
				}
				approvals.specSupport = supportingDocsVersion(projectRoot, feature);
				const version = specReviewVersion(projectRoot, feature, content);
				checkReview?.(file, version);
				approvals.specReview = version;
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

// The user can only decide on what they were already shown: in a turn that
// began, or a question they answered, after trume asked.
// State from older versions has no request time for a design or cutover.
function requireLaterAnswer(feature: Feature, prompt: UserPrompt | undefined) {
	if (prompt && (prompt.answeredAt ?? prompt.at) <= (feature.planAskedAt ?? ""))
		throw new Error(needsUserAnswer);
}

export function approveFeature(
	projectRoot: string,
	args: readonly string[],
	sessionId?: string,
	checkReview?: CheckDocumentReview,
	prompt?: UserPrompt,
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
	if (doc?.toLowerCase() === "plan" && !option)
		return approvePlan(projectRoot, featureId, prompt);
	if (doc?.toLowerCase() === "cutover" && !option) {
		const feature = openFeature(projectRoot);
		if (
			!feature?.migrationUnits ||
			feature.phase !== "evaluate" ||
			(featureId && featureId.toUpperCase() !== feature.id)
		)
			throw new Error("The feature is not waiting for migration cutover.");
		requireLaterAnswer(feature, prompt);
		const proof = cutoverEvidence(projectRoot, feature);
		const report = readEvaluation(projectRoot, feature);
		const version = cutoverApprovalVersion(proof.version, report);
		if (
			proof.problems.length ||
			!/^verdict: cutover pending\r?$/m.test(report) ||
			version !== feature.approvalAsked
		)
			throw new Error(
				"Review the current parity evidence after evaluation passes before approving cutover.",
			);
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					approvals: { ...feature.approvals, cutover: version },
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
		return approveDesign(projectRoot, featureId, choice, sessionId, prompt);
	}
	throw new Error(
		"Usage: trume approve baseline | trume approve [F001] spec|plan|cutover | trume approve [F001] design A|B|C|reject",
	);
}

function approvePlan(
	root: string,
	featureId: string | undefined,
	prompt: UserPrompt | undefined,
): string {
	const { feature, parent } = readState(stateFilePath(root));
	if (
		parent ||
		feature?.route !== "feature" ||
		feature.phase !== "plan" ||
		!feature.layeredPlan ||
		(featureId && featureId.toUpperCase() !== feature.id)
	)
		throw new Error("That feature is not waiting for plan approval.");
	if (!prompt) throw new Error(needsUserAnswer);
	const content = readDoc(root, feature, "plan");
	const version = sha256(content);
	const changed =
		"Present the current valid plan before asking the user to approve it.";
	if (
		!matchesHash(content, feature.approvalAsked ?? "") ||
		!feature.planAskedAt ||
		matchesHash(content, feature.planToRevise ?? "") ||
		!planSpecCurrent(root, feature) ||
		!planDesignCurrent(root, feature) ||
		docProblems(root, feature, "plan", content).length
	)
		throw new Error(changed);
	requireLaterAnswer(feature, prompt);
	if (
		!setFeature(
			root,
			{
				...feature,
				approvals: { ...feature.approvals, plan: version },
				approvalAsked: undefined,
				planAskedAt: undefined,
				nativePlanReview: undefined,
			},
			feature,
			(state) => {
				if (state.userPrompts?.[prompt.sessionId]?.at !== prompt.at)
					throw new Error(needsUserAnswer);
				if (
					readDoc(root, feature, "plan") !== content ||
					!planSpecCurrent(root, feature) ||
					!planDesignCurrent(root, feature)
				)
					throw new Error(changed);
			},
		)
	)
		throw new Error(changed);
	const file = stagePath(feature, "plan");
	appendTaskAudit(root, {
		action: "approve",
		taskId: feature.id,
		reason: "the user approved the plan in chat",
		targets: [file],
	});
	return `trume: approved ${file}. Run trume next.`;
}

function approveDesign(
	projectRoot: string,
	featureId: string | undefined,
	choice: DesignOption | "reject",
	sessionId?: string,
	prompt?: UserPrompt,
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
	requireLaterAnswer(feature, prompt);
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
				if (blocked) writeDesignEscalation(projectRoot, feature);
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
