import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { approveBaseline } from "./baseline.ts";
import { type DesignOption, designChoice } from "./design.ts";
import { openFeature, setFeature } from "./feature.ts";
import {
	designChanged,
	docProblems,
	missingDocSections,
	missingSourceCitations,
	readDoc,
	validDesignEvidence,
} from "./feature-documents.ts";
import { cutoverEvidence } from "./feature-evaluation.ts";
import { sha256 } from "./hash.ts";
import {
	designDoc,
	designGrill,
	designOptionFile,
	designPath,
	runtimeEscalation,
	stagePath,
} from "./layout.ts";
import { approvedSpecRevision } from "./plan.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { skillSignalContext } from "./skill-signals.ts";
import { type Feature, maxAttempts, writeAtomic } from "./state.ts";
import { discardTask } from "./task.ts";
import type { FeatureDoc } from "./templates.ts";
import { type CheckDocumentReview, specReviewVersion } from "./user-turn.ts";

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
		planToRevise: sha256(readDoc(projectRoot, feature, "plan")),
	};
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	if (
		!setFeature(projectRoot, next, feature, (state) => {
			// An unfinished task is not the closed feature's to discard.
			if (state.task && state.task.phase !== "done")
				throw new Error(
					`Task ${state.task.id} is still at step ${state.task.phase.toUpperCase()}. Finish it first.`,
				);
			discardTask(projectRoot, state);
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
	if (
		!setFeature(
			projectRoot,
			{
				...feature,
				approvals: {
					...feature.approvals,
					[doc]: sha256(content),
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

export function specStillApproved(projectRoot: string, feature: Feature) {
	const spec = readDoc(projectRoot, feature, "spec");
	return (
		sha256(spec) === feature.approvals?.spec &&
		!missingSourceCitations(projectRoot, feature, spec).length
	);
}
