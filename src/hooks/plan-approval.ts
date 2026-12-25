import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { openFeature, setFeature } from "../core/feature.ts";
import {
	docPath,
	docProblems,
	planDesignCurrent,
	planSpecCurrent,
} from "../core/feature-documents.ts";
import { planEntryProblem, planLegacyEvidence } from "../core/feature-stop.ts";
import { matchesHash, sha256 } from "../core/hash.ts";
import { stagePath } from "../core/layout.ts";
import { appendTaskAudit } from "../core/raw-log.ts";
import { writeAtomic } from "../core/state.ts";
import { featureDocFrontmatter } from "../core/templates.ts";
import { specReviewVersion } from "../core/user-turn.ts";
import type { HookDecision, HookEvent, HookTool } from "./event.ts";
import { planExitResponse } from "./types.ts";

type ToolEvent = Extract<HookEvent, { kind: "tool-pre" | "tool-post" }>;
type PlanTool = Extract<HookTool, { kind: "plan-exit" }>;

function submittedPlan({ plan, planFilePath }: PlanTool["input"]): string {
	if (plan !== undefined) return plan;
	if (!planFilePath) return "";
	try {
		return readFileSync(planFilePath, "utf8");
	} catch {
		return "";
	}
}

export function claudePlanExit(
	root: string,
	event: ToolEvent,
	tool: PlanTool,
): HookDecision {
	const feature = openFeature(root);
	if (
		event.cli !== "claude" ||
		event.agentId ||
		feature?.route !== "feature" ||
		feature.phase !== "plan" ||
		!feature.layeredPlan
	)
		return { type: "allow" };
	if (event.kind === "tool-post" && event.result.ok !== true)
		return { type: "allow" };

	const rejection = (reason: string): HookDecision => {
		const message = reason.startsWith("trume:")
			? reason
			: `trume: PLAN — ${reason}`;
		return event.kind === "tool-pre"
			? { type: "block", reason: message }
			: {
					type: "context",
					text: `${message} Submit the current plan again for approval.`,
				};
	};
	const issue = planEntryProblem(root, feature);
	if (issue) return rejection(issue);
	const proof = {
		sessionId: event.sessionId,
		toolUseId: tool.toolUseId,
		specVersion: specReviewVersion(root, feature),
	};
	if (
		!proof.sessionId ||
		!proof.toolUseId ||
		!planSpecCurrent(root, feature) ||
		!planDesignCurrent(root, feature)
	)
		return rejection(
			"The current spec and any selected design must be approved.",
		);
	const plan =
		event.kind === "tool-pre"
			? submittedPlan(tool.input)
			: planExitResponse.safeParse(
					event.result.ok === true ? event.result.output : undefined,
				).data?.plan;
	if (!plan?.trim())
		return rejection("Claude did not provide the plan text for validation.");
	const body = plan.replace(
		/^---\r?\n(?:[^\n]*\n)*?---(?:\r?\n|$)(?:[ \t]*\r?\n)*/,
		"",
	);
	const content = featureDocFrontmatter("plan", feature.id) + body;
	if (matchesHash(content, feature.planToRevise ?? ""))
		return rejection(
			"Update the plan to match the current spec and design. If it still fits, add a line to it that says so.",
		);
	const problems = docProblems(root, feature, "plan", content);
	if (problems.length)
		return rejection(
			`Fix the plan before submitting it: ${problems.join("; ")}.`,
		);

	const legacy = planLegacyEvidence(root, feature);
	if (legacy?.problem) return rejection(legacy.problem);

	if (event.kind === "tool-pre") {
		return setFeature(root, { ...feature, nativePlanReview: proof }, feature)
			? { type: "allow" }
			: rejection("The active feature changed during validation.");
	}

	const pending = feature.nativePlanReview;
	if (
		pending?.sessionId !== proof.sessionId ||
		pending.toolUseId !== proof.toolUseId ||
		pending.specVersion !== proof.specVersion
	)
		return rejection(
			"The approved plan no longer matches the active feature review.",
		);
	const path = docPath(root, feature, "plan");
	const file = stagePath(feature, "plan");
	if (
		!setFeature(
			root,
			{
				...feature,
				approvals: { ...feature.approvals, plan: sha256(content) },
				approvalAsked: undefined,
				planAskedAt: undefined,
				nativePlanReview: undefined,
			},
			feature,
			() => {
				if (
					proof.specVersion !== specReviewVersion(root, feature) ||
					!planSpecCurrent(root, feature) ||
					!planDesignCurrent(root, feature)
				)
					throw new Error(
						"The spec or design changed while saving the approved plan.",
					);
				mkdirSync(dirname(path), { recursive: true });
				writeAtomic(path, content);
			},
		)
	)
		return rejection(
			"The active feature changed before saving the approved plan.",
		);
	appendTaskAudit(root, {
		action: "approve",
		taskId: feature.id,
		reason: "the user approved the plan in Claude Code",
		targets: [file],
	});
	return {
		type: "context",
		text: `trume: saved and approved ${file}. Run trume next.`,
	};
}
