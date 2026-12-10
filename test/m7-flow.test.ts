import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, statusReport } from "../src/core/project-commands.ts";
import { appendLog, appendTaskAudit } from "../src/core/raw-log.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import { nameSkills } from "../src/core/skill-names.ts";
import {
	compareOverlay,
	recordSkillSession,
	resetSkillSessions,
	skillSignalContext,
} from "../src/core/skill-signals.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { userCommand } from "../src/core/workflow-actions.ts";
import { guard } from "../src/hooks/guard.ts";
import { overlayAsset } from "../src/overlays/overlay-assets.ts";
import {
	overlayEvidence,
	pendingOverlayReviews,
	proposeOverlay,
} from "../src/overlays/overlay-drafts.ts";
import {
	applyOverlay,
	effectiveOverlay,
	rollbackOverlay,
	savedOverlay,
} from "../src/overlays/overlay-store.ts";
import claudeStop from "./fixtures/claude-code/Stop.json";
import { runCli } from "./fixtures/cli.ts";
import codexStop from "./fixtures/codex/Stop.json";
import codexSubagentStop from "./fixtures/codex/SubagentStop.json";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-m7-"));
	mkdirSync(join(root, "trume"));
	mkdirSync(join(root, ".trume", "overlay-drafts"), { recursive: true });
	writeFileSync(join(root, "trume", "project.yaml"), "mode: idea\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const draftPath = (key: string) =>
	join(root, ".trume", "overlay-drafts", `${key}.md`);
const pendingPath = (key: string) =>
	join(root, ".trume", "overlays", "pending", `${key}.json`);
const older = "2026-01-01T00:00:00.000Z";
const boundary = "2026-06-01T00:00:00.000Z";
const later = "2026-11-01T00:00:00.000Z";

function signal(ts: string, sessionId: string) {
	appendLog(root, "audit.jsonl", {
		ts,
		skill: "tdd",
		sessionId,
		action: "verify-retry",
		reason: "Tests failed.",
	});
}

function session(ts: string, sessionId: string, skill = "tdd") {
	appendLog(root, "skill-sessions.jsonl", { ts, skill, sessionId });
}

async function cli(args: string[], input?: object) {
	return runCli(root, args, input && JSON.stringify({ ...input, cwd: root }));
}

test("reviews and approves a scored skill draft, rebases it and compares activity", async () => {
	signal(older, "one");
	signal(older, "one");
	signal(older, "two");
	signal(older, "two");
	expect(statusReport(root)).toContain(
		"Skill tdd should be reviewed (4 signals across 2 sessions).",
	);

	const instructions = userCommand(root, "improve", ["skill", "tdd"])?.();
	expect(instructions).toContain("trume:tdd");
	expect(instructions).toContain("trume overlay evidence skill tdd");
	expect(instructions).toContain(".trume/overlay-drafts/skill--tdd.md");
	expect(instructions).toContain("NO CHANGE: <reason>");
	expect(instructions).toContain("trume overlay propose skill tdd");
	expect(instructions).toContain("independent reviewer");
	const asset = overlayAsset("skill", "tdd");
	const draft = asset.base.replace(
		"Work in vertical slices:",
		"Work one behavior at a time:",
	);
	const path = draftPath("skill--tdd");
	const pending = pendingPath("skill--tdd");
	const propose = () => proposeOverlay(root, asset);
	const approve = () =>
		userCommand(root, "approve", ["overlay", "skill", "tdd"])?.();
	writeFileSync(path, draft);
	const proposed = await cli(["overlay", "propose", "skill", "tdd"]);
	expect(proposed.code).toBe(0);
	expect(proposed.stdout).toContain("better");
	expect(proposed.stdout).toContain("+1/-1 lines");
	expect(proposed.stdout).toContain("Run the independent reviewer");
	expect(JSON.parse(readFileSync(pending, "utf8"))).toMatchObject({
		draftHash: expect.stringMatching(/^[a-f0-9]{64}$/),
		score: "better",
		reasons: [],
		proposedAt: expect.any(String),
	});
	expect(effectiveOverlay(root, asset)).toBe(asset.base);
	const scored = readFileSync(pending, "utf8");
	writeFileSync(pending, "{}");
	expect(approve).toThrow("pending overlay proposal for skill tdd is damaged");
	writeFileSync(pending, scored);
	applyOverlay(root, asset, `${asset.base}\nLocal review guidance.\n`);
	expect(approve).toThrow(
		"the active overlay changed after the draft was scored",
	);
	rollbackOverlay(root, asset);
	const legacyProposal = JSON.parse(scored);
	delete legacyProposal.baseHash;
	writeFileSync(pending, JSON.stringify(legacyProposal));
	expect(approve).toThrow(
		"propose the overlay again against the current asset",
	);
	expect(effectiveOverlay(root, asset)).toBe(asset.base);
	writeFileSync(pending, scored);

	for (const cli of ["claude", "codex"] as const) {
		for (const command of [
			"trume overlay apply skill tdd edit.md",
			"trume overlay rollback skill tdd",
		]) {
			expect(
				guard(
					{
						kind: "tool-pre",
						cli,
						cwd: root,
						sessionId: "one",
						tool: {
							name: "Bash",
							kind: "shell",
							input: { command },
							writes: [],
						},
					},
					root,
					{ state: { attempts: {} } },
				),
			).toMatchObject({ type: "block", category: "trume-command" });
		}
	}

	const revised = draft.replace(
		"Work one behavior at a time:",
		"Test one behavior at a time:",
	);
	writeFileSync(path, revised);
	expect(approve).toThrow(
		"the draft changed after it was scored; ask the agent to propose again",
	);
	expect(effectiveOverlay(root, asset)).toBe(asset.base);
	expect(propose().code).toBe(0);
	expect(approve()).toContain("better");
	expect(effectiveOverlay(root, asset)).toBe(revised);
	expect(existsSync(pending)).toBe(false);
	expect(existsSync(path)).toBe(false);
	const saved = savedOverlay(root, asset);
	expect(saved).toMatchObject({
		score: "better",
		appliedAt: expect.any(String),
	});
	expect(readFileSync(join(root, ".trume", "audit.jsonl"), "utf8")).toContain(
		'"action":"overlay-apply"',
	);
	expect(statusReport(root)).toContain(
		"Overlay skill tdd: unclear (0.00 → 0.00 signals/session over 0 → 0 sessions).",
	);
	expect(statusReport(root)).not.toContain("Skill tdd should be reviewed");
	expect(doctor(root).lines.join("\n")).not.toContain(
		"Skill tdd should be reviewed",
	);

	const updated = {
		...asset,
		base: asset.base.replace(
			"Reproduce the bug",
			"For a quick fix, reproduce the bug",
		),
	};
	expect(effectiveOverlay(root, updated)).toBe(
		revised.replace("Reproduce the bug", "For a quick fix, reproduce the bug"),
	);
	expect(savedOverlay(root, updated)).toMatchObject({
		appliedAt: saved?.appliedAt,
		score: "better",
	});
	rollbackOverlay(root, updated);
	expect(effectiveOverlay(root, updated)).toBe(updated.base);
	expect(statusReport(root)).not.toContain("Overlay skill tdd");

	session(older, "one");
	session(older, "two");
	session(boundary, "three");
	expect(compareOverlay(root, "tdd", boundary, 2).result).toBe("unclear");
	session(later, "four");
	session(later, "four");
	session(later, "unrelated", "review");
	signal(boundary, "three");
	signal(later, "three");
	signal(later, "three");
	expect(compareOverlay(root, "tdd", boundary, 2)).toEqual({
		result: "better",
		before: { signals: 4, sessions: 2 },
		after: { signals: 3, sessions: 2 },
	});
	signal(later, "three");
	expect(compareOverlay(root, "tdd", boundary, 2).result).toBe("unclear");
	signal(later, "four");
	expect(compareOverlay(root, "tdd", boundary, 2).result).toBe("worse");
	writeFileSync(path, revised);
	expect(propose().code).toBe(0);
	expect(approve()).toContain("better");
	const afterApproval = "2099-01-01T00:00:00.000Z";
	signal(afterApproval, "post-1");
	signal(afterApproval, "post-1");
	signal(afterApproval, "post-2");
	expect(statusReport(root)).toContain(
		"Skill tdd should be reviewed (3 signals across 2 sessions).",
	);
});

test("shows bounded evidence without reading a draft or exposing raw audit fields", () => {
	for (let i = 1; i <= 41; i++) {
		appendLog(root, "audit.jsonl", {
			ts: older,
			skill: "tdd",
			event: "tool-pre",
			cli: "codex",
			decision: "ask",
			reason: `signal #${i}!`,
			command: "private command",
		});
	}
	appendLog(root, "audit.jsonl", {
		ts: older,
		skill: "review",
		action: "review-fail",
		reason: "unrelated signal",
	});
	writeFileSync(
		join(root, ".trume", "escalation.md"),
		Array.from({ length: 41 }, (_, i) => `escalation #${i + 1}!\n`).join(""),
	);
	const stdout = overlayEvidence(root, overlayAsset("skill", "tdd"));
	expect(stdout).toContain(`${older} ask: signal #41!`);
	expect(stdout).toContain("signal #2!");
	expect(stdout).not.toContain("signal #1!");
	expect(stdout).not.toContain("unrelated signal");
	expect(stdout).not.toContain("private command");
	expect(stdout).toContain("escalation #40!");
	expect(stdout).not.toContain("escalation #41!");
	expect(stdout).toContain("trume overlay show skill tdd");
	const template = overlayEvidence(
		root,
		overlayAsset("template", "feature/research"),
	);
	expect(template).toContain("No skill signals for templates");
	expect(template).toContain("trume overlay show template feature/research");
});

test("tracks the ship skill during EVALUATE", () => {
	const feature = {
		phase: "evaluate",
		route: "feature",
	} as unknown as Parameters<typeof skillSignalContext>[0]["feature"];
	expect(skillSignalContext({ feature }, "main")).toEqual({
		skill: "ship",
		sessionId: "main",
	});
});

test("a draft that matches the active overlay has nothing to approve", () => {
	const asset = overlayAsset("template", "feature/research");
	const pending = pendingPath("template--feature_research");
	writeFileSync(draftPath("template--feature_research"), asset.base);
	expect(proposeOverlay(root, asset)).toMatchObject({
		code: 0,
		text: expect.stringContaining("nothing to approve"),
	});
	expect(existsSync(pending)).toBe(false);
});

test("a draft that differs from the active overlay only in line endings has nothing to approve", () => {
	const asset = overlayAsset("template", "feature/research");
	const pending = pendingPath("template--feature_research");
	writeFileSync(
		draftPath("template--feature_research"),
		asset.base.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"),
	);
	expect(proposeOverlay(root, asset)).toMatchObject({
		code: 0,
		text: expect.stringContaining("nothing to approve"),
	});
	expect(existsSync(pending)).toBe(false);
});

test("records a no-change reason and gives blocked proposals exit code 1", () => {
	const draft = draftPath("skill--tdd");
	const pending = pendingPath("skill--tdd");
	writeFileSync(draft, "NO CHANGE: The runner failed to start.\n");
	const propose = () => proposeOverlay(root, overlayAsset("skill", "tdd"));
	expect(propose()).toMatchObject({
		code: 0,
		text: expect.stringContaining("The runner failed to start."),
	});
	expect(existsSync(pending)).toBe(false);
	const audit = readFileSync(
		join(root, ".trume", "audit.jsonl"),
		"utf8",
	).trim();
	expect(JSON.parse(audit)).toMatchObject({
		action: "overlay-no-change",
		skill: "tdd",
		reason: "The runner failed to start.",
	});
	writeFileSync(
		draft,
		`${overlayAsset("skill", "tdd").base}\nRun trume approve spec.\n`,
	);
	expect(propose()).toMatchObject({
		code: 1,
		text: expect.stringContaining("Run trume approve spec"),
	});
	expect(existsSync(pending)).toBe(false);
	expect(() =>
		userCommand(root, "approve", ["overlay", "skill", "tdd"])?.(),
	).toThrow("No pending overlay proposal");
});

test("rejects drafts and approves reviewed template proposals", async () => {
	const asset = overlayAsset("template", "feature/research");
	const instructions = userCommand(root, "improve", [
		"template",
		"feature/research",
	])?.();
	expect(instructions).toContain(
		".trume/overlay-drafts/template--feature_research.md",
	);
	expect(instructions).not.toContain("trume:feature/research");
	const draft = draftPath("template--feature_research");
	const pending = pendingPath("template--feature_research");
	const replacement = asset.base.replace("## Context", "## Context  ");
	const propose = () => proposeOverlay(root, asset);
	writeFileSync(draft, replacement);
	expect(propose().code).toBe(0);
	expect(
		userCommand(root, "reject", [
			"overlay",
			"template",
			"feature/research",
		])?.(),
	).toContain("rejected");
	expect(existsSync(draft)).toBe(false);
	expect(existsSync(pending)).toBe(false);
	expect(effectiveOverlay(root, asset)).toBe(asset.base);
	writeFileSync(draft, replacement);
	expect(propose().code).toBe(0);
	const approval = ["approve", "overlay", "template", asset.id];
	const beforeReview = await cli(approval);
	expect(beforeReview.code).toBe(2);
	expect(beforeReview.stderr).toContain("independent reviewer");
	const reviewer = {
		kind: "subagent-start",
		cli: "codex",
		cwd: root,
		sessionId: "main",
		agentId: "document-review",
		agentType: "reviewer",
	} as const;
	updateState(stateFilePath(root), (state) => {
		state.task = {
			id: "T01",
			phase: "review",
			reviewFingerprint: null,
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: {},
		};
	});
	handleSubagentStart({ ...reviewer, agentId: "code-review" }, root);
	handleSubagentStart(reviewer, root);
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			model: "gpt-6.2-sol",
			lastMessage: "VERDICT: pass",
			stopHookActive: false,
		},
		root,
	);
	expect(readState(stateFilePath(root)).task).toMatchObject({
		phase: "review",
		activeSubagent: { agentId: "code-review" },
	});
	expect((await cli(approval)).code).toBe(2);
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			model: "gpt-6.2-sol",
			lastMessage:
				"Reviewed: .trume/overlay-drafts/template--feature_research.md\nVERDICT: pass",
			stopHookActive: true,
		},
		root,
	);
	expect((await cli(approval)).code).toBe(0);
	expect(effectiveOverlay(root, asset)).toBe(replacement);
	expect(statusReport(root)).not.toContain("Overlay template");
});

test("reports a worse rate when signals appear after a clean baseline", () => {
	session(older, "one");
	session(older, "two");
	session(boundary, "three");
	session(later, "four");
	expect(compareOverlay(root, "tdd", boundary, 2)).toEqual({
		result: "unclear",
		before: { signals: 0, sessions: 2 },
		after: { signals: 0, sessions: 2 },
	});
	signal(later, "four");
	expect(compareOverlay(root, "tdd", boundary, 2).result).toBe("worse");
});

test("keeps pending drafts separate across task worktrees", () => {
	const checkout = join(root, "worktree");
	const worktreeDraft = join(
		checkout,
		"trume",
		"overlay-drafts",
		"skill--tdd.md",
	);
	mkdirSync(join(checkout, ".trume"), { recursive: true });
	mkdirSync(join(checkout, "trume", "overlay-drafts"), { recursive: true });
	updateState(stateFilePath(checkout), (state) => {
		state.parent = { root, task: "T01", branch: "feature" };
	});
	const asset = overlayAsset("skill", "tdd");
	const first = asset.base.replace(
		"Work in vertical slices:",
		"Verify one behavior:",
	);
	const second = asset.base.replace(
		"Work in vertical slices:",
		"Check one behavior:",
	);
	mkdirSync(join(checkout, "trume", "overlays"), { recursive: true });
	writeFileSync(
		join(checkout, "trume", "overlays", "skill--tdd.json"),
		JSON.stringify({ base: asset.base, content: second }),
	);
	writeFileSync(draftPath("skill--tdd"), first);
	writeFileSync(worktreeDraft, second);
	expect(proposeOverlay(root, asset).code).toBe(0);
	expect(proposeOverlay(checkout, asset).code).toBe(0);
	expect(
		userCommand(checkout, "reject", ["overlay", "skill", "tdd"])?.(),
	).toContain("rejected");
	expect(
		userCommand(root, "approve", ["overlay", "skill", "tdd"])?.(),
	).toContain("approved");
	expect(effectiveOverlay(checkout, asset)).toBe(first);
	recordSkillSession(checkout, "review", "main");
	appendTaskAudit(checkout, {
		action: "review-fail",
		taskId: "T01",
		reason: "Review needs changes",
		targets: [],
		skill: "review",
		sessionId: "main",
	});
	expect(compareOverlay(root, "review", boundary, 1).after).toEqual({
		signals: 1,
		sessions: 1,
	});
	expect(compareOverlay(checkout, "review", boundary, 1).after).toEqual({
		signals: 1,
		sessions: 1,
	});
});

test("records activity once per skill and session only on main-thread Stop", async () => {
	userCommand(root, "fix", ["Track", "skill", "activity"])?.();
	const stop = (host: string, input: object, sessionId: string) =>
		cli(["hook", host], { ...input, session_id: sessionId });
	expect((await stop("codex", codexSubagentStop, "subagent")).code).toBe(0);
	expect((await stop("codex", codexStop, "codex-main")).code).toBe(0);
	expect((await stop("codex", codexStop, "codex-main")).code).toBe(0);
	expect((await stop("claude", claudeStop, "claude-main")).code).toBe(0);
	const activity = readFileSync(
		join(root, ".trume", "skill-sessions.jsonl"),
		"utf8",
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(activity).toEqual([
		{ ts: expect.any(String), sessionId: "codex-main", skill: "tdd" },
		{ ts: expect.any(String), sessionId: "claude-main", skill: "tdd" },
	]);
	expect(readState(stateFilePath(root)).skillSessionsSeen).toEqual([
		"codex-main:tdd",
		"claude-main:tdd",
	]);
	const path = join(root, ".trume", "skill-sessions.jsonl");
	rmSync(path);
	mkdirSync(path);
	expect(await stop("codex", codexStop, "activity-log-error")).toMatchObject({
		code: 0,
		stdout: "",
	});
	expect(readFileSync(join(root, ".trume", "errors.jsonl"), "utf8")).toContain(
		"skill activity",
	);
});

test("counts reviewer activity once per session, even outside task REVIEW", async () => {
	const hook = (id: string) =>
		cli(["hook", "codex"], {
			...codexSubagentStop,
			session_id: "main",
			agent_id: id,
			agent_type: "reviewer",
		});
	expect((await hook("first")).code).toBe(0);
	expect((await hook("second")).code).toBe(0);
	expect(readState(stateFilePath(root)).skillSessionsSeen).toEqual([
		"main:review",
	]);
});

test("a link install's unchanged `overlay show` copy is not blocked and saves trume: names", () => {
	const asset = overlayAsset("skill", "spec");
	const shown = nameSkills(asset.base, "link");
	expect(shown).toContain("trume-review");
	writeFileSync(draftPath("skill--spec"), shown);
	expect(proposeOverlay(root, asset).code).toBe(0);
	applyOverlay(root, asset, shown);
	expect(effectiveOverlay(root, asset)).toBe(asset.base);
});

test("an overlay draft reviewed while a task waits in REVIEW does not review the task", () => {
	mkdirSync(join(root, ".trume"), { recursive: true });
	updateState(stateFilePath(root), (state) => {
		state.task = {
			id: "F001-T01",
			phase: "review",
			reviewFingerprint: null,
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: {},
			reviewStatus: "pending",
			reviewAttempts: 0,
		};
	});
	const asset = overlayAsset("skill", "tdd");
	writeFileSync(
		draftPath("skill--tdd"),
		asset.base.replace(
			"Work in vertical slices:",
			"Work one behavior at a time:",
		),
	);
	expect(proposeOverlay(root, asset).code).toBe(0);
	const reviewer = {
		agentType: "reviewer",
		agentId: "review-1",
		cli: "codex",
		cwd: root,
		sessionId: "one",
		model: "gpt-6.2-sol",
	} as const;
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			stopHookActive: false,
			lastMessage:
				"Reviewed: .trume/overlay-drafts/skill--tdd.md\nVERDICT: pass",
		},
		root,
	);
	const state = readState(stateFilePath(root));
	expect(state.task).toMatchObject({
		phase: "review",
		reviewStatus: "pending",
	});
	// The document run no longer stands in for the task's own reviewer.
	expect(state.task?.activeSubagent).toBeUndefined();
	expect(
		state.documentReviews?.[".trume/overlay-drafts/skill--tdd.md"],
	).toEqual(expect.any(String));
	// A Reviewed: line naming a document trume does not track is still not
	// the task's code review.
	const other = { ...reviewer, agentId: "review-2" };
	handleSubagentStart({ ...other, kind: "subagent-start" }, root);
	handleSubagentStop(
		{
			...other,
			kind: "subagent-stop",
			stopHookActive: true,
			lastMessage: "Reviewed: notes/draft.md\nVERDICT: pass",
		},
		root,
	);
	expect(readState(stateFilePath(root)).task?.phase).toBe("review");

	const document = { ...reviewer, agentId: "document-first" };
	const code = { ...reviewer, agentId: "code-second" };
	handleSubagentStart({ ...document, kind: "subagent-start" }, root);
	handleSubagentStart({ ...code, kind: "subagent-start" }, root);
	handleSubagentStop(
		{
			...code,
			kind: "subagent-stop",
			stopHookActive: false,
			lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
		},
		root,
	);
	expect(readState(stateFilePath(root)).task?.phase).toBe("done");
});

test("a damaged pending proposal does not stop other reviews", () => {
	const draft = draftPath("skill--tdd");
	mkdirSync(join(root, ".trume", "overlay-drafts"), { recursive: true });
	mkdirSync(join(root, ".trume", "overlays", "pending"), { recursive: true });
	writeFileSync(draft, "# TDD draft\n");
	writeFileSync(pendingPath("skill--tdd"), '{"draftHash": "ab');
	expect(pendingOverlayReviews(root)).toEqual({});
	rmSync(draft);
	expect(() => proposeOverlay(root, overlayAsset("skill", "tdd"))).toThrow(
		"Overlay draft not found: .trume/overlay-drafts/skill--tdd.md.",
	);
});

test("an applied overlay lets an open session count again", () => {
	recordSkillSession(root, "tdd", "s1");
	expect(readState(stateFilePath(root)).skillSessionsSeen).toContain("s1:tdd");
	resetSkillSessions(root, "tdd");
	expect(readState(stateFilePath(root)).skillSessionsSeen).not.toContain(
		"s1:tdd",
	);
});

test("ignores and rejects stale pending overlay drafts for retired skills", () => {
	const draft = draftPath("skill--ui-craft");
	const pending = pendingPath("skill--ui-craft");
	mkdirSync(join(root, ".trume", "overlays", "pending"), { recursive: true });
	const content = "# Old ui-craft draft\n";
	writeFileSync(draft, content);
	const draftHash = new Bun.CryptoHasher("sha256")
		.update(content)
		.digest("hex");
	writeFileSync(
		pending,
		JSON.stringify({
			draftHash,
			score: "better",
			reasons: [],
			proposedAt: new Date().toISOString(),
		}),
	);
	expect(pendingOverlayReviews(root)).toEqual({});
	const reply = userCommand(root, "reject", [
		"overlay",
		"skill",
		"ui-craft",
	])?.();
	expect(reply).toContain("rejected the overlay draft for skill ui-craft");
	expect(existsSync(draft)).toBe(false);
	expect(existsSync(pending)).toBe(false);
});
