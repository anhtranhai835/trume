import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { HookDecision, HookEvent } from "../hooks/event.ts";
import { baselineEvidence, baselineFile } from "./baseline.ts";
import { taskEscalation, taskReview } from "./layout.ts";
import { type AgentRole, resolveAgentRole } from "./models.ts";
import { markdownLines, stripComments } from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { productSnapshot, reviewedCodeChanged } from "./review-diff.ts";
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
import { verifyLockedTestHashes } from "./test-lock.ts";
import { inGitCheckout } from "./test-runner.ts";
import { documentReviewVersions } from "./user-turn.ts";

type SubagentStopEvent = Extract<HookEvent, { kind: "subagent-stop" }>;
type SubagentStopDecision = Extract<
	HookDecision,
	{ type: "allow" | "continue" }
>;

type PhaseRole = Extract<
	AgentRole,
	"implementer" | "code-simplifier" | "reviewer"
>;

const phaseForRole: Record<PhaseRole, TaskPhase> = {
	implementer: "code",
	"code-simplifier": "refactor",
	reviewer: "review",
};

const adviceFile = ".trume/advice.md";

// Markdown decoration around a verdict line (`**VERDICT:** pass`,
// `## VERDICT: pass`, `- \`VERDICT: fail\``) is ignored. Lines in fenced
// examples never count, and quoted lines (`> VERDICT: fail` from an earlier
// round) count only when no plain line gives a verdict, readable or not.
const verdictLine = /^verdict\s*:\s*(pass|fail)\.?$/i;

function reviewLines(text: string): { line: string; quoted: boolean }[] {
	return markdownLines(stripComments(text, true))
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
	let unreadable = false;
	for (const { line, quoted: isQuoted } of reviewLines(text)) {
		const value = verdictLine.exec(line)?.[1]?.toLowerCase();
		if (value === "pass" || value === "fail")
			(isQuoted ? quoted : plain).add(value);
		// `VERDICT: fail — 2 blockers` is this round's answer, so an earlier
		// quoted verdict cannot stand in for it.
		if (!value && !isQuoted && /^verdict\s*:/i.test(line)) unreadable = true;
	}
	const found = plain.size || unreadable ? plain : quoted;
	if (found.size !== 1) return null;
	return found.has("pass") ? "pass" : "fail";
}

// Apply `changes` to the task only while it is still in `phase`.
function patchTask(
	projectRoot: string,
	phase: TaskPhase,
	changes: TaskChanges,
	taskId?: string,
): void {
	updateState(stateFilePath(projectRoot), (state) => {
		if (state.task?.phase !== phase) return;
		// A late or parallel subagent result must not land on another task.
		if (taskId !== undefined && state.task.id !== taskId) return;
		state.task = withTask(state.task, changes);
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
			: role === "code-simplifier"
				? { refactorRejectedReason: reason, refactorFinished: undefined }
				: { reviewRejectedReason: reason },
		taskId,
	);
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
	const run = cursorRun(event);
	if (run && role) {
		ensureRuntimeDir(projectRoot);
		updateState(stateFilePath(projectRoot), (state) => {
			state.agentTypes = { ...state.agentTypes, [run]: event.agentType };
		});
	}
	if (role === "debugger") {
		const taskId = readState(stateFilePath(projectRoot)).task?.id;
		if (!taskId) return { type: "allow" };
		ensureRuntimeDir(projectRoot);
		updateState(stateFilePath(projectRoot), (state) => {
			state.debuggerRuns = {
				...state.debuggerRuns,
				[event.agentId ?? event.sessionId]: taskId,
			};
		});
		return { type: "allow" };
	}
	if (!isPhaseRole(role)) return { type: "allow" };
	const phase = phaseForRole[role];
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		const agentId = event.agentId ?? event.sessionId;
		if (role === "reviewer") {
			const versions = documentReviewVersions(projectRoot, state);
			if (Object.keys(versions).length)
				state.documentReviewRuns = {
					...state.documentReviewRuns,
					[agentId]: versions,
				};
		}
		if (state.task?.phase !== phase) return;
		if (role === "reviewer")
			state.task.reviewerRuns = { ...state.task.reviewerRuns, [agentId]: true };
		state.task = withTask(state.task, {
			...(role === "code-simplifier" && { refactorFinished: undefined }),
			activeSubagent: (role === "reviewer" && state.task.activeSubagent) || {
				agentId,
				agentType: event.agentType,
				role,
				startedAt: new Date().toISOString(),
				waited: false,
			},
		});
	});
	return { type: "allow" };
}

// A Cursor run is "<subagent_id>#<task digest>"; its stop has no subagent_id.
function cursorRun(event: HookEvent): string | undefined {
	return event.cli === "cursor" && event.agentId?.includes("#")
		? event.agentId
		: undefined;
}

function isPhaseRole(role: AgentRole | undefined): role is PhaseRole {
	return !!role && Object.hasOwn(phaseForRole, role);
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
	if (!isPhaseRole(role)) return;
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
	const agent = event.agentId ?? event.sessionId;
	const state = readState(stateFilePath(projectRoot));
	const current = state.task?.id;
	const taskId = state.debuggerRuns?.[agent] ?? current;
	if (state.debuggerRuns?.[agent])
		updateState(stateFilePath(projectRoot), (latest) => {
			delete latest.debuggerRuns?.[agent];
			if (!Object.keys(latest.debuggerRuns ?? {}).length)
				delete latest.debuggerRuns;
		});
	const model = event.model?.trim() || "unknown";
	const body = event.lastMessage?.trim();
	if (!body) return;
	ensureRuntimeDir(projectRoot);
	// The task moved on: keep the open task's own advice.
	if (taskId !== current) {
		appendTaskAudit(projectRoot, {
			action: "advice",
			taskId: taskId ?? "-",
			reason: `Debugger (${model}) result arrived after ${taskId} was left; not applied to ${current ?? "the next task"}`,
			targets: [],
		});
		return;
	}
	writeAtomic(
		join(projectRoot, adviceFile),
		[
			"---",
			"template: advice",
			`date: ${new Date().toISOString().slice(0, 10)}`,
			`model: ${model}`,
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
		reason: `Debugger (${model})`,
		targets: [adviceFile],
	});
}

// The document a reviewer names on its `Reviewed: <path>` line.
export function reviewedDocument(
	message: string | undefined,
): string | undefined {
	if (!message) return undefined;
	// Like the verdict, a quoted earlier review only counts without a plain line.
	const verdicts = { plain: false, quoted: false };
	let quotedPath: string | undefined;
	for (const { line, quoted } of reviewLines(message)) {
		if (verdictLine.test(line)) verdicts[quoted ? "quoted" : "plain"] = true;
		const path = /^Reviewed:\s*(.+)$/i
			.exec(line)?.[1]
			?.trim()
			.replace(/\.$/, "")
			.replace(/^["']|["']$/g, "");
		if (!path) continue;
		if (!quoted) return path;
		quotedPath ??= path;
	}
	// The quoted path belongs to the quoted verdict, not to the plain one.
	return verdicts.plain && verdicts.quoted ? undefined : quotedPath;
}

// Reviewers also write ./paths, backslashes and absolute paths.
function projectPath(root: string, path: string): string {
	const absolute = resolve(root, path.replaceAll("\\", "/"));
	return relative(root, absolute).replaceAll("\\", "/");
}

// "F001-T01", "task T01" and "task `F001-T01` (Login)" all name F001-T01.
function namesTask(subject: string, taskId: string): boolean {
	const named = subject
		.toLowerCase()
		.replace(/[`"'*]/g, "")
		.replace(/^the /, "")
		.replace(/^task\s+/, "");
	const id = taskId.toLowerCase();
	return [id, id.replace(/^f\d+-(?=t\d+$)/, "")].some(
		(name) =>
			named.startsWith(name) && /^(?:$|[\s:,(])/.test(named.slice(name.length)),
	);
}

function finishDocumentReview(
	event: SubagentStopEvent,
	root: string,
): SubagentStopDecision {
	const agent = event.agentId ?? event.sessionId;
	const config = readProjectConfig(root);
	const model = event.model?.trim() || "unknown";
	const verdict = parseReviewVerdict(event.lastMessage);
	const reviewed = reviewedDocument(event.lastMessage);
	const path = stateFilePath(root);
	const current = readState(path);
	const versions = current.documentReviewRuns?.[agent] ?? {};
	const baselineTargets =
		Object.hasOwn(versions, baselineFile) &&
		(config.mode === "inherit" || config.mode === "migration")
			? baselineEvidence(root, config.mode).targets
			: [];
	const target =
		reviewed && reviewed === baselineTargets.join(" and ")
			? baselineFile
			: reviewed && projectPath(root, reviewed);
	// A plan or branch reviewer can start while documents await review.
	// Only a named, tracked document needs a verdict. Keep the task retry.
	// So does one whose path carries extra words.
	const named = Object.keys(versions).some(
		(file) => file === target || reviewed?.includes(file),
	);
	if (
		(target
			? named && !(verdict && Object.hasOwn(versions, target))
			: current.task?.reviewerRuns?.[agent]) &&
		!event.stopHookActive
	)
		return {
			type: "continue",
			reason:
				"trume: REVIEW — the review subject or verdict is missing.\nNext: Use Reviewed: <project-relative path> for a document or Reviewed: task <task ID> for code. Finish with VERDICT: pass or VERDICT: fail.",
		};
	ensureRuntimeDir(root);
	updateState(path, (state) => {
		// A task that registered this run still needs its own review.
		if (state.task?.activeSubagent?.agentId === agent)
			state.task = withTask(state.task, {});
		delete state.task?.reviewerRuns?.[agent];
		const version =
			target &&
			Object.hasOwn(state.documentReviewRuns?.[agent] ?? {}, target) &&
			state.documentReviewRuns?.[agent]?.[target];
		delete state.documentReviewRuns?.[agent];
		if (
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
			skill: "review",
			sessionId: event.sessionId,
			taskId: state.feature?.id ?? "-",
			reason: `Independent document review (${model}): ${verdict}`,
			targets: [target],
		});
	});
	return { type: "allow" };
}

// The latest entry of a transcript first. An unreadable one has none.
function transcriptLines(path: string): string[] {
	try {
		return readFileSync(path, "utf8").split("\n").reverse();
	} catch {
		return [];
	}
}

// A Claude subagent that reports through SubagentHandback ends with closing
// text after the report. Only use handback calls from the latest turn.
function handbackReport(event: SubagentStopEvent): string | undefined {
	if (event.cli !== "claude" || !event.agentTranscriptPath) return undefined;
	for (const line of transcriptLines(event.agentTranscriptPath)) {
		if (!line.trim()) continue;
		try {
			const { role, content } = JSON.parse(line)?.message ?? {};
			const parts = Array.isArray(content) ? content : [];
			// Tool results are user-role entries within the same assistant turn.
			if (
				role === "user" &&
				(!parts.length || parts.some((part) => part?.type !== "tool_result"))
			)
				break;
			if (role !== "assistant") continue;
			for (const part of [...parts].reverse()) {
				if (part?.type === "tool_use" && part.name === "SubagentHandback") {
					const report = part.input?.message;
					if (typeof report === "string" && report.trim()) return report;
				}
			}
		} catch {
			// A line that is not a transcript entry cannot hold the report.
		}
	}
	return undefined;
}

// A Cursor subagent's closing text is the last text of its own transcript.
function cursorReport(event: SubagentStopEvent): string | undefined {
	if (event.lastMessage || !event.agentTranscriptPath) return undefined;
	for (const line of transcriptLines(event.agentTranscriptPath)) {
		try {
			const { role, message } = JSON.parse(line);
			if (role !== "assistant") continue;
			const text = message.content
				.map((part: { text?: unknown }) => part.text)
				.filter((part: unknown) => typeof part === "string")
				.join("\n");
			if (text.trim()) return text;
		} catch {
			// A line that is not a transcript entry cannot hold the report.
		}
	}
	return undefined;
}

// agy's Stop carries no answer. A subagent reports through send_message, its
// closing text or both, so read the latest turn of its own transcript.
function agyReport(event: SubagentStopEvent): string | undefined {
	if (!event.transcriptPath) return undefined;
	// transcript.jsonl can shorten long answers; the full copy sits beside it.
	const full = event.transcriptPath.replace(
		/transcript\.jsonl$/,
		"transcript_full.jsonl",
	);
	const closing: string[] = [];
	const sent: string[] = [];
	for (const line of transcriptLines(
		existsSync(full) ? full : event.transcriptPath,
	)) {
		if (!line.trim()) continue;
		try {
			const { source, type, content, tool_calls } = JSON.parse(line) ?? {};
			if (source !== "MODEL") break;
			if (type !== "PLANNER_RESPONSE") continue;
			if (typeof content === "string" && content.trim()) closing.push(content);
			for (const call of Array.isArray(tool_calls) ? tool_calls : []) {
				const message = call?.args?.Message;
				if (call?.name === "send_message" && typeof message === "string")
					// agy also writes tool arguments as JSON strings.
					sent.push(message.startsWith('"') ? JSON.parse(message) : message);
			}
		} catch {
			// A line that is not a transcript entry cannot hold the report.
		}
	}
	return (
		[...closing.slice(0, 1), ...sent].find(
			(text) => parseReviewVerdict(text) !== null,
		) ??
		sent[0] ??
		closing[0]
	);
}

export function handleSubagentStop(
	stop: SubagentStopEvent,
	projectRoot: string,
): SubagentStopDecision {
	const run = cursorRun(stop);
	const finish = (event: SubagentStopEvent): SubagentStopDecision =>
		event.failed ? { type: "allow" } : finishSubagent(event, projectRoot);
	if (!run) return finish(stop);
	const path = stateFilePath(projectRoot);
	const types = readState(path).agentTypes ?? {};
	const open = Object.keys(types).filter(
		(id) => types[id] === stop.agentType && id.endsWith(run),
	);
	// Two open runs with the same task text cannot be told apart. Keep both:
	// dropping one would let the other's late answer pass as a newer run's.
	if (open.length > 1) {
		if (stop.stopHookActive || stop.failed) return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: more than one ${stop.agentType} run has this task text, so this result cannot be matched to its run and was not recorded.\nNext: Start one ${stop.agentType} again with a different task text.`,
		};
	}
	const agentId = open[0] ?? run;
	const decision = finish({ ...stop, agentId });
	if (open.length && decision.type === "allow")
		updateState(path, (state) => {
			delete state.agentTypes?.[agentId];
		});
	return decision;
}

function finishSubagent(
	stop: SubagentStopEvent,
	projectRoot: string,
): SubagentStopDecision {
	const lastMessage =
		(stop.cli === "agy"
			? agyReport(stop)
			: stop.cli === "cursor"
				? cursorReport(stop)
				: handbackReport(stop)) ?? stop.lastMessage;
	const event: SubagentStopEvent = {
		...stop,
		...(lastMessage !== undefined && { lastMessage }),
	};
	const role = resolveAgentRole(event.agentType, projectRoot, event.cli);
	if (role === "debugger") {
		saveDiagnosis(event, projectRoot);
		return { type: "allow" };
	}
	if (!isPhaseRole(role)) return { type: "allow" };

	const current = readState(stateFilePath(projectRoot));
	const agent = event.agentId ?? event.sessionId;
	const documentRun =
		role === "reviewer" ? current.documentReviewRuns?.[agent] : undefined;
	const named =
		role === "reviewer" ? reviewedDocument(event.lastMessage) : undefined;
	const registeredReviewer =
		role === "reviewer" &&
		Object.hasOwn(current.task?.reviewerRuns ?? {}, agent);
	const reviewsTask =
		current.task?.phase === "review" &&
		((named !== undefined && namesTask(named, current.task.id)) ||
			(registeredReviewer &&
				current.task.reviewerRuns?.[agent] === "task-verdict" &&
				event.stopHookActive &&
				named === undefined));
	if (!reviewsTask && (documentRun || registeredReviewer))
		return finishDocumentReview(event, projectRoot);
	if (documentRun) {
		updateState(stateFilePath(projectRoot), (state) => {
			delete state.documentReviewRuns?.[agent];
		});
	}
	if (!current.task || current.task.phase !== phaseForRole[role])
		return { type: "allow" };
	const taskId = current.task.id;
	// SubagentStart recorded which run this phase waits for. A run that started
	// before the task entered this phase, another run of the same role (a
	// parallel session, a late result) cannot give its verdict. A registered
	// reviewer can finish a retry without repeating the task name.
	const active = current.task.activeSubagent;
	const tracked =
		role === "reviewer"
			? reviewsTask && (registeredReviewer || active?.agentId === agent)
			: active?.agentId === agent;
	if (!tracked) return { type: "allow" };

	const config = readProjectConfig(projectRoot);
	const model = event.model?.trim() || "unknown";

	ensureRuntimeDir(projectRoot);

	if (role !== "reviewer") {
		updateState(stateFilePath(projectRoot), (state) => {
			if (
				state.task?.phase !== phaseForRole[role] ||
				state.task.id !== taskId ||
				state.task.activeSubagent?.agentId !== agent ||
				state.task.activeSubagent.role !== role
			)
				return;
			if (role === "code-simplifier") {
				state.task = withTask(state.task, {
					refactorFinished: true,
					refactorRejectedReason: undefined,
				});
				return;
			}
			state.task = withTask(state.task, {
				codeVerifiedBy: {
					agentId: agent,
					agentType: event.agentType,
					model,
					at: new Date().toISOString(),
				},
				implementerRejectedReason: undefined,
			});
		});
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
			updateState(stateFilePath(projectRoot), (state) => {
				const task = state.task;
				if (
					task?.phase === "review" &&
					task.id === taskId &&
					(Object.hasOwn(task.reviewerRuns ?? {}, agent) ||
						task.activeSubagent?.agentId === agent)
				) {
					task.reviewerRuns = { ...task.reviewerRuns, [agent]: "task-verdict" };
				}
			});
			return {
				type: "continue",
				reason: `trume: REVIEW — the reviewer's answer does not have exactly one VERDICT: pass or VERDICT: fail line.\nNext: Include Reviewed: task ${taskId} and finish with VERDICT: pass or VERDICT: fail.`,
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

	const reviewedProduct =
		verdict === "pass" ? productSnapshot(projectRoot, current.task) : undefined;
	// A verdict covers only the code the reviewer was given.
	if (
		reviewedCodeChanged(projectRoot, current.task, reviewedProduct) ||
		(verdict === "pass" &&
			reviewedProduct === undefined &&
			inGitCheckout(projectRoot, config))
	) {
		patchTask(
			projectRoot,
			"review",
			{
				phase: "code",
				reviewStatus: "pending",
				codeVerifiedBy: undefined,
				reviewFingerprint: undefined,
				reviewedProduct: undefined,
				reviewRejectedReason:
					"the code changed after the reviewer got its diff",
			},
			taskId,
		);
		return {
			type: "continue",
			reason:
				"trume: REVIEW — the code changed after the reviewer got its diff, so this verdict does not cover it.\nNext: Stop again to rerun the tests, then have the reviewer review the new diff.",
		};
	}

	return updateState(
		stateFilePath(projectRoot),
		(latest): SubagentStopDecision => {
			const task = latest.task;
			if (
				task?.phase !== "review" ||
				task.id !== taskId ||
				(registeredReviewer && !Object.hasOwn(task.reviewerRuns ?? {}, agent))
			)
				return { type: "allow" };

			const attempt = (task.reviewAttempts ?? 0) + 1;
			// resume resets the attempt count; never overwrite an earlier report.
			let report = attempt;
			while (
				existsSync(
					join(projectRoot, taskReview(latest.feature, task.id, report)),
				)
			)
				report++;
			const relReviewPath = taskReview(latest.feature, task.id, report);
			const absReviewPath = join(projectRoot, relReviewPath);
			mkdirSync(dirname(absReviewPath), { recursive: true });
			writeAtomic(
				absReviewPath,
				formatReviewDocument({
					taskId: task.id,
					attempt,
					verdict,
					model,
					agentType: event.agentType,
					body: event.lastMessage ?? "",
				}),
			);

			appendTaskAudit(projectRoot, {
				action: verdict === "pass" ? "review-pass" : "review-fail",
				...(verdict === "fail" && skillSignalContext(latest, event.sessionId)),
				taskId: task.id,
				reason: `Review attempt ${attempt} (${model}): ${verdict}`,
				targets: [relReviewPath],
			});

			const reviewed = {
				reviewAttempts: attempt,
				lastReviewFile: relReviewPath,
				reviewRejectedReason: undefined,
			};
			latest.attempts = {};

			if (verdict === "pass") {
				latest.task = withTask(task, {
					...reviewed,
					phase: "done",
					reviewStatus: "approved",
					reviewedProduct,
				});
				return { type: "allow" };
			}

			// A failed review always sends the task back to CODE; after the last
			// attempt it waits for the user there (escalation.md) instead.
			const failed = {
				...reviewed,
				reviewStatus: "failed" as const,
				reviewedProduct: undefined,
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
					join(projectRoot, taskEscalation(latest.feature, task.id)),
					[
						`# trume — Task ${task.id} stuck in REVIEW after ${maxReviewFailures} failed reviews`,
						"",
						`Latest review: ${relReviewPath}`,
						`Reviewer model: ${model}`,
						"",
						`Requirements: ${task.reqs.join(", ")}`,
						"",
						"Last review",
						"",
						excerpt || "    (empty)",
						"",
						`${config.debugger ? "Give the debugger this review and the related code for root-cause diagnosis. " : ""}Explain the failing requirements to the user in plain words. Continue any independent tasks. When the user gives direction, run trume resume in that turn to return this task to CODE.`,
						"",
					].join("\n"),
				);
				latest.task = withTask(task, {
					...failed,
					phase: "blocked",
					blockedFrom: "code",
				});
				return { type: "allow" };
			}

			latest.task = withTask(task, { ...failed, phase: "code" });
			return { type: "allow" };
		},
	);
}
