import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HookDecision, HookEvent } from "./event.ts";
import { taskEscalation, taskReview } from "./layout.ts";
import {
	type AgentRole,
	readClaudeTranscriptModels,
	resolveAgentRole,
	roleModel,
	verifySubagentModels,
} from "./models.ts";
import { markdownLines } from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	maxReviewFailures,
	readState,
	stateFilePath,
	type TaskChanges,
	type TaskPhase,
	updateState,
	withTask,
	writeAtomic,
} from "./state.ts";
import { verifyLockedTestHashes } from "./task.ts";
import { documentReviewVersions } from "./workflow-commands.ts";

type SubagentStopEvent = Extract<HookEvent, { kind: "subagent-stop" }>;
type SubagentStopDecision = Extract<
	HookDecision,
	{ type: "allow" | "continue" }
>;

type PhaseRole = Extract<AgentRole, "implementer" | "simplifier" | "reviewer">;

const phaseForRole: Record<PhaseRole, TaskPhase> = {
	implementer: "code",
	simplifier: "simplify",
	reviewer: "review",
};

const adviceFile = ".trume/advice.md";

// Markdown decoration around a verdict line (`**VERDICT:** pass`,
// `## VERDICT: pass`, `- \`VERDICT: fail\``) is ignored. Lines in fenced
// examples never count, and quoted lines (`> VERDICT: fail` from an earlier
// round) count only when no plain line gives a verdict.
const verdictLine = /^verdict\s*:\s*(pass|fail)\.?$/i;

function reviewLines(text: string): { line: string; quoted: boolean }[] {
	return markdownLines(text)
		.filter(({ fenced }) => !fenced)
		.map(({ line }) => ({
			quoted: /^\s*>/.test(line),
			line: line
				.replace(/[*`]/g, "")
				.replace(/^\s*(?:>\s*)*(?:#+|[-+])?\s*/, "")
				.trim(),
		}));
}

export function parseReviewVerdict(
	text: string | undefined,
): "pass" | "fail" | null {
	if (!text?.trim()) return null;
	const plain = new Set<"pass" | "fail">();
	const quoted = new Set<"pass" | "fail">();
	for (const { line, quoted: isQuoted } of reviewLines(text)) {
		const value = verdictLine.exec(line)?.[1]?.toLowerCase();
		if (value === "pass" || value === "fail")
			(isQuoted ? quoted : plain).add(value);
	}
	const found = plain.size ? plain : quoted;
	if (found.size !== 1) return null;
	return found.has("pass") ? "pass" : "fail";
}

// Apply `changes` to the task only while it is still in `phase`.
function patchTask(
	projectRoot: string,
	phase: TaskPhase,
	changes: TaskChanges,
	resetAttempts = false,
	taskId?: string,
): void {
	updateState(stateFilePath(projectRoot), (state) => {
		if (state.task?.phase !== phase) return;
		// A late or parallel subagent result must not land on another task.
		if (taskId !== undefined && state.task.id !== taskId) return;
		state.task = withTask(state.task, changes);
		if (resetAttempts) state.attempts = {};
	});
}

function rejectRun(
	projectRoot: string,
	role: PhaseRole,
	reason: string,
	taskId?: string,
): void {
	patchTask(
		projectRoot,
		phaseForRole[role],
		role === "implementer"
			? { implementerRejectedReason: reason, codeVerifiedBy: undefined }
			: role === "simplifier"
				? { simplifierFinished: undefined, simplifierRejectedReason: reason }
				: { reviewRejectedReason: reason },
		false,
		taskId,
	);
}

function actualSubagentModels(event: SubagentStopEvent): string[] {
	if (event.cli === "codex") {
		return event.model?.trim() ? [event.model.trim()] : [];
	}
	return readClaudeTranscriptModels(event.agentTranscriptPath);
}

function formatReviewDocument(options: {
	taskId: string;
	attempt: number;
	verdict: "pass" | "fail";
	model: string;
	agentType: string;
	body: string;
}): string {
	const today = new Date().toISOString().slice(0, 10);
	return [
		"---",
		"template: task/review",
		`task: ${options.taskId}`,
		"status: done",
		`date: ${today}`,
		`attempt: ${options.attempt}`,
		`verdict: ${options.verdict}`,
		`model: ${options.model}`,
		`agent: ${options.agentType}`,
		"---",
		"",
		options.body.trim(),
		"",
	].join("\n");
}

export function handleSubagentStart(
	event: Extract<HookEvent, { kind: "subagent-start" }>,
	projectRoot: string,
): Extract<HookDecision, { type: "allow" }> {
	const role = resolveAgentRole(event.agentType, projectRoot, event.cli);
	if (role !== "implementer" && role !== "simplifier" && role !== "reviewer")
		return { type: "allow" };
	const phase = phaseForRole[role];
	const state = readState(stateFilePath(projectRoot));
	// A reviewer may check a document (an overlay draft, a handoff) even while
	// a task waits in REVIEW: record both, and SubagentStop routes by its
	// Reviewed: line.
	if (role === "reviewer") {
		const versions = documentReviewVersions(projectRoot, state);
		if (Object.keys(versions).length) {
			ensureRuntimeDir(projectRoot);
			updateState(stateFilePath(projectRoot), (latest) => {
				latest.documentReviewRuns = {
					...latest.documentReviewRuns,
					[event.agentId ?? event.sessionId]: versions,
				};
			});
		}
	}
	if (state.task?.phase !== phase) return { type: "allow" };

	ensureRuntimeDir(projectRoot);
	patchTask(projectRoot, phase, {
		activeSubagent: {
			agentId: event.agentId ?? event.sessionId,
			agentType: event.agentType,
			role,
			startedAt: new Date().toISOString(),
			waited: false,
		},
	});
	return { type: "allow" };
}

export function handleSubagentToolFailure(
	event: Extract<HookEvent, { kind: "tool-post" }>,
	projectRoot: string,
): void {
	if (
		event.agentId ||
		event.result.ok !== false ||
		event.tool.name !== "Agent"
	) {
		return;
	}
	if (typeof event.tool.input !== "object" || event.tool.input === null) return;
	const subagentType = (event.tool.input as Record<string, unknown>)
		.subagent_type;
	if (typeof subagentType !== "string") return;
	const role = resolveAgentRole(subagentType, projectRoot, event.cli);
	if (role !== "implementer" && role !== "simplifier" && role !== "reviewer")
		return;
	if (
		readState(stateFilePath(projectRoot)).task?.phase !== phaseForRole[role]
	) {
		return;
	}

	const detail = event.result.error.replace(/\s+/g, " ").trim().slice(0, 200);
	ensureRuntimeDir(projectRoot);
	rejectRun(
		projectRoot,
		role,
		`subagent ${subagentType} call failed: ${detail || "unknown error"}`,
	);
}

// Keep the debugger's diagnosis for the next fix attempt.
function saveDiagnosis(event: SubagentStopEvent, projectRoot: string): void {
	const taskId = readState(stateFilePath(projectRoot)).task?.id;
	const config = readProjectConfig(projectRoot);
	const modelCheck = verifySubagentModels(
		event.cli,
		roleModel(config.models, event.cli, "debugger"),
		actualSubagentModels(event),
	);
	if (!modelCheck.ok) {
		ensureRuntimeDir(projectRoot);
		appendTaskAudit(projectRoot, {
			action: "model-mismatch",
			taskId: taskId ?? "-",
			reason: modelCheck.reason,
			targets: [event.agentType],
		});
		return;
	}
	const body = event.lastMessage?.trim();
	if (!body) return;
	ensureRuntimeDir(projectRoot);
	writeAtomic(
		join(projectRoot, adviceFile),
		[
			"---",
			"template: advice",
			`date: ${new Date().toISOString().slice(0, 10)}`,
			`model: ${modelCheck.model}`,
			`agent: ${event.agentType}`,
			...(taskId ? [`task: ${taskId}`] : []),
			"---",
			"",
			"# Debugger diagnosis",
			"",
			body,
			"",
		].join("\n"),
	);
	appendTaskAudit(projectRoot, {
		action: "advice",
		taskId: taskId ?? "-",
		reason: `Debugger (${modelCheck.model})`,
		targets: [adviceFile],
	});
}

// The document a reviewer names on its `Reviewed: <path>` line.
export function reviewedDocument(
	message: string | undefined,
): string | undefined {
	if (!message) return undefined;
	for (const { line } of reviewLines(message)) {
		const path = /^Reviewed:\s*(.+)$/i.exec(line)?.[1]?.trim();
		if (path) return path.replace(/^["']|["']$/g, "");
	}
	return undefined;
}

function finishDocumentReview(
	event: SubagentStopEvent,
	root: string,
): SubagentStopDecision {
	const agent = event.agentId ?? event.sessionId;
	const config = readProjectConfig(root);
	const model = verifySubagentModels(
		event.cli,
		roleModel(config.models, event.cli, "reviewer"),
		actualSubagentModels(event),
	);
	const verdict = parseReviewVerdict(event.lastMessage);
	const reviewed = reviewedDocument(event.lastMessage);
	const path = stateFilePath(root);
	const current = readState(path);
	const versions = current.documentReviewRuns?.[agent] ?? {};
	const targets = Object.keys(versions);
	const target = reviewed ?? (targets.length === 1 ? targets[0] : undefined);
	if (
		model.ok &&
		(!target || !Object.hasOwn(versions, target) || !verdict) &&
		!event.stopHookActive
	)
		return {
			type: "continue",
			reason:
				"trume: REVIEW — the document or verdict is missing.\nNext: Identify the document with Reviewed: <project-relative path> and finish with VERDICT: pass or VERDICT: fail.",
		};
	updateState(path, (state) => {
		// This run was tracked as the task's reviewer at SubagentStart; it
		// reviewed a document, so the task waits for its own reviewer again.
		if (state.task?.activeSubagent?.agentId === agent)
			state.task = withTask(state.task, {});
		const version =
			target &&
			Object.hasOwn(state.documentReviewRuns?.[agent] ?? {}, target) &&
			state.documentReviewRuns?.[agent]?.[target];
		delete state.documentReviewRuns?.[agent];
		if (
			!model.ok ||
			!target ||
			!version ||
			!verdict ||
			documentReviewVersions(root, state)[target] !== version
		)
			return;
		state.documentReviews ??= {};
		if (verdict === "pass") state.documentReviews[target] = version;
		else delete state.documentReviews[target];
		appendTaskAudit(root, {
			action: verdict === "pass" ? "review-pass" : "review-fail",
			taskId: state.feature?.id ?? "-",
			reason: `Independent document review (${model.model}): ${verdict}`,
			targets: [target],
		});
	});
	return { type: "allow" };
}

export function handleSubagentStop(
	event: SubagentStopEvent,
	projectRoot: string,
): SubagentStopDecision {
	const role = resolveAgentRole(event.agentType, projectRoot, event.cli);
	if (role === "debugger") {
		saveDiagnosis(event, projectRoot);
		return { type: "allow" };
	}
	if (role !== "implementer" && role !== "simplifier" && role !== "reviewer")
		return { type: "allow" };

	const current = readState(stateFilePath(projectRoot));
	const agent = event.agentId ?? event.sessionId;
	const documentRun =
		role === "reviewer" ? current.documentReviewRuns?.[agent] : undefined;
	// A code review names no document: any run with a Reviewed: line is a
	// document review, even when that document is not one trume tracks.
	const named =
		role === "reviewer" ? reviewedDocument(event.lastMessage) : undefined;
	if (documentRun || named !== undefined) {
		if (current.task?.phase !== "review" || named !== undefined)
			return finishDocumentReview(event, projectRoot);
		updateState(stateFilePath(projectRoot), (state) => {
			delete state.documentReviewRuns?.[agent];
		});
	}
	if (!current.task || current.task.phase !== phaseForRole[role])
		return { type: "allow" };
	const taskId = current.task.id;
	// SubagentStart recorded which run this phase waits for; another run of
	// the same role (a parallel session, a late result) is not its verdict.
	const active = current.task.activeSubagent;
	if (
		active?.role === role &&
		active.agentId !== (event.agentId ?? event.sessionId)
	)
		return { type: "allow" };

	const config = readProjectConfig(projectRoot);
	const modelCheck = verifySubagentModels(
		event.cli,
		roleModel(config.models, event.cli, role),
		actualSubagentModels(event),
	);

	ensureRuntimeDir(projectRoot);
	if (!modelCheck.ok) {
		rejectRun(projectRoot, role, modelCheck.reason, taskId);
		appendTaskAudit(projectRoot, {
			action: "model-mismatch",
			taskId: current.task.id,
			reason: modelCheck.reason,
			targets: [event.agentType],
		});
		return { type: "allow" };
	}

	if (role === "implementer") {
		patchTask(
			projectRoot,
			"code",
			{
				codeVerifiedBy: {
					agentId: event.agentId ?? event.sessionId,
					agentType: event.agentType,
					model: modelCheck.model,
					at: new Date().toISOString(),
				},
				implementerRejectedReason: undefined,
			},
			false,
			taskId,
		);
		return { type: "allow" };
	}
	if (role === "simplifier") {
		patchTask(
			projectRoot,
			"simplify",
			{ simplifierFinished: true, simplifierRejectedReason: undefined },
			false,
			taskId,
		);
		return { type: "allow" };
	}

	const tampered = verifyLockedTestHashes(
		projectRoot,
		current.task.lockedTests,
	);
	if (tampered.length > 0) {
		rejectRun(
			projectRoot,
			"reviewer",
			`locked test files were changed without permission: ${tampered.join(", ")}`,
			taskId,
		);
		return { type: "allow" };
	}

	const verdict = parseReviewVerdict(event.lastMessage);
	if (verdict === null) {
		if (!event.stopHookActive) {
			return {
				type: "continue",
				reason:
					"trume: REVIEW — the reviewer's answer does not have exactly one `VERDICT: pass` or `VERDICT: fail` line.\nNext: Add the final verdict.",
			};
		}
		rejectRun(
			projectRoot,
			"reviewer",
			"the reviewer did not return exactly one VERDICT: pass or VERDICT: fail line.",
			taskId,
		);
		return { type: "allow" };
	}

	const attempt = (current.task.reviewAttempts ?? 0) + 1;
	const relReviewPath = taskReview(current.feature, current.task.id, attempt);
	const absReviewPath = join(projectRoot, relReviewPath);
	mkdirSync(dirname(absReviewPath), { recursive: true });
	writeAtomic(
		absReviewPath,
		formatReviewDocument({
			taskId: current.task.id,
			attempt,
			verdict,
			model: modelCheck.model,
			agentType: event.agentType,
			body: event.lastMessage ?? "",
		}),
	);

	appendTaskAudit(projectRoot, {
		action: verdict === "pass" ? "review-pass" : "review-fail",
		...(verdict === "fail" && skillSignalContext(current, event.sessionId)),
		taskId: current.task.id,
		reason: `Review attempt ${attempt} (${modelCheck.model}): ${verdict}`,
		targets: [relReviewPath],
	});

	const reviewed = {
		reviewAttempts: attempt,
		lastReviewFile: relReviewPath,
		reviewRejectedReason: undefined,
	};

	if (verdict === "pass") {
		patchTask(
			projectRoot,
			"review",
			{ ...reviewed, phase: "done", reviewStatus: "approved" },
			true,
			taskId,
		);
		return { type: "allow" };
	}

	// A failed review always sends the task back to CODE; after the last
	// attempt it waits for the user there (escalation.md) instead.
	const failed = {
		...reviewed,
		reviewStatus: "failed" as const,
		codeVerifiedBy: undefined,
	};
	if (attempt >= maxReviewFailures) {
		const excerpt = (event.lastMessage ?? "")
			.trim()
			.split(/\r?\n/)
			.slice(0, 40)
			.map((line) => `    ${line}`)
			.join("\n");
		writeAtomic(
			join(projectRoot, taskEscalation(current.feature, current.task.id)),
			[
				`# trume — Task ${current.task.id} stuck in REVIEW after ${maxReviewFailures} failed reviews`,
				"",
				`Latest review: ${relReviewPath}`,
				`Reviewer model: ${modelCheck.model}`,
				"",
				`Requirements: ${current.task.reqs.join(", ")}`,
				"",
				"Last review",
				"",
				excerpt || "    (empty)",
				"",
				`${config.debugger ? "Give the debugger this review and the related code for root-cause diagnosis. " : ""}Explain the failing requirements to the user in plain words. Continue any independent tasks. When the user gives direction, run trume resume in that turn to return this task to CODE.`,
				"",
			].join("\n"),
		);
		patchTask(
			projectRoot,
			"review",
			{ ...failed, phase: "blocked", blockedFrom: "code" },
			true,
			taskId,
		);
		return { type: "allow" };
	}

	patchTask(projectRoot, "review", { ...failed, phase: "code" }, true, taskId);
	return { type: "allow" };
}
