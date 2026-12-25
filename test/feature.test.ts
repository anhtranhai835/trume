import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { designEvidence, recordSpecDesign } from "../src/core/design.ts";
import * as featureState from "../src/core/feature.ts";
import {
	closeWork,
	slugify,
	startBacklogFeature,
	startFeature,
	startFix,
} from "../src/core/feature.ts";
import { approveDoc, approveFeature } from "../src/core/feature-approval.ts";
import {
	designVersion,
	ensureDoc,
	featureContextLine,
	missingSections,
	missingSourceCitations,
	validDesignEvidence,
} from "../src/core/feature-documents.ts";
import * as featureEvaluation from "../src/core/feature-evaluation.ts";
import {
	evaluationProblems,
	featureMentionedReqs,
} from "../src/core/feature-evaluation.ts";
import { featureStop } from "../src/core/feature-stop.ts";
import { featureTaskStop, startNextTask } from "../src/core/feature-tasks.ts";
import { setOverride } from "../src/core/gates.ts";
import { sha256 } from "../src/core/hash.ts";
import {
	inputBacklog,
	nextBacklogFeature,
	sourceMap,
} from "../src/core/inputs.ts";
import { designPath, stagedFeature, stagePath } from "../src/core/layout.ts";
import { parsePlan } from "../src/core/plan.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { resume, statusReport } from "../src/core/project-commands.ts";
import { appendTaskAudit } from "../src/core/raw-log.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import { productSnapshot } from "../src/core/review-diff.ts";
import * as runtimeState from "../src/core/state.ts";
import { startTask, taskContextLine } from "../src/core/task.ts";
import { filesOutsideScope } from "../src/core/task-changes.ts";
import { updateLocks } from "../src/core/task-locks.ts";
import { featureDocFrontmatter } from "../src/core/templates.ts";
import {
	hashFile,
	reopenTest,
	verifyLockedTestHashes,
} from "../src/core/test-lock.ts";
import {
	documentReviewVersions,
	recordQuestionAnswer,
	recordUserPrompt,
	specVersionApproved,
} from "../src/core/user-turn.ts";
import { verifyStop } from "../src/core/verify.ts";
import { userCommand } from "../src/core/workflow-actions.ts";
import { guard } from "../src/hooks/guard.ts";
import { runCli } from "./fixtures/cli.ts";
import { commitAll, headCommit } from "./fixtures/git.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";

import {
	completedArchitecture,
	decisions,
	deliveryRow,
	mockPassingDelivery,
	setDeliveryRemote,
	specSections,
} from "./fixtures/spec.ts";

const {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = fs;
const { readState, stateFilePath, updateState } = runtimeState;
let root: string;
let delivery: ReturnType<typeof mockPassingDelivery> | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-feature-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	writeFileSync(
		join(root, "trume", "project.yaml"),
		"schemaVersion: 1\nmode: docs\ncommands:\n  test: node --test\n",
	);
	writeFileSync(join(root, "trume", "architecture.md"), completedArchitecture);
});

test("done leaves a closed feature available for revision", () => {
	startFeature(root, "Login");
	const state = stateFilePath(root);
	updateState(state, (current) => {
		if (current.feature) current.feature.phase = "closed";
	});
	const previous = readFileSync(state, "utf8");
	const audit = join(root, ".trume/audit.jsonl");
	const previousAudit = readFileSync(audit, "utf8");
	expect(closeWork(root)).toBe("trume: no feature or fix is open.");
	expect(readFileSync(state, "utf8")).toBe(previous);
	expect(readFileSync(audit, "utf8")).toBe(previousAudit);
});

describe("UI design", () => {
	function beginDesign() {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		const spec = doc("spec");
		fill(spec);
		writeFileSync(
			spec,
			`${readFileSync(spec, "utf8")}\n## Screens\nLogin form.\n`,
		);
		approveDoc(root, "F001", "spec");
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("DESIGN"),
		});
		expect(feature()?.phase).toBe("design");
		expect(existsSync(doc("plan"))).toBe(false);
	}

	function writeOptions(round: number) {
		for (const option of ["a", "b", "c"]) {
			writeFileSync(
				design(`option-${option}.html`),
				`<!doctype html><html lang="en"><title>Option ${option}</title><main>Round ${round}: ${option}</main></html>`,
			);
		}
	}

	function prepareDesign() {
		for (const [file, sections] of [
			[
				"grill-ui.md",
				{
					Answers: "Desktop and mobile.",
					Directions: "A: split. B: centered. C: full width.",
				},
			],
			[
				"design.md",
				{
					Options: "- A: split.\n- B: centered.\n- C: full width.",
					"UI States":
						"Show a spinner while authenticating and a message on errors.",
					"UI Review": "No blockers.",
				},
			],
		] as const) {
			const path = design(file);
			let text = readFileSync(path, "utf8");
			for (const [section, body] of Object.entries(sections)) {
				text = text.replace(`## ${section}\n`, `## ${section}\n\n${body}\n`);
			}
			writeFileSync(path, text);
		}
		writeOptions(1);
	}

	test("requires a user choice on the current evidence before creating the plan", () => {
		beginDesign();
		expect(() => userCommand(root, "approve", ["design", "A"])?.()).toThrow(
			"must be ready",
		);
		prepareDesign();
		rmSync(design("option-c.html"));
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("option-c.html is missing"),
		});
		writeOptions(1);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("approve F001 design A"),
		});
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(() =>
			userCommand(root, "approve", ["F002", "design", "B"])?.(),
		).toThrow("not waiting");
		expect(userCommand(root, "approve", ["F001", "design", "B"])?.()).toContain(
			"picked design B",
		);
		writeOptions(2);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("mockups"),
		});
		expect(feature()?.phase).toBe("design");
		userCommand(root, "approve", ["design", "C"])?.();
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("04-design/F001-login/option-c.html"),
		});
		expect(feature()?.phase).toBe("plan");
		expect(feature()?.approvalAsked).toBeUndefined();
		expect(readFileSync(design("design.md"), "utf8")).toContain("chosen: C");
		expect(featureContextLine(feature())).toContain(
			"04-design/F001-login/option-c.html",
		);
		const spec = readFileSync(doc("spec"), "utf8");
		expect(spec).toContain("[Option C](../04-design/F001-login/option-c.html)");
		expect(spec).toContain("Rejected option A: split.");
		expect(spec).toContain("Record design option C");
		const versions = documentReviewVersions(
			root,
			readState(stateFilePath(root)),
		);
		expect(versions[stagePath(login, "spec")]).toBeUndefined();
		fill(doc("plan"));
		approvePresentedPlan();
		expect(feature()?.phase).toBe("implement");
	});

	test("clears a blocked Design when the re-approved spec drops Screens", () => {
		beginDesign();
		prepareDesign();
		for (const round of [1, 2, 3]) {
			writeOptions(round);
			featureStop(root);
			userCommand(root, "approve", ["design", "reject"])?.();
		}
		const escalation = join(root, ".trume/escalation.md");
		expect(readFileSync(escalation, "utf8")).toContain("Design blocked");
		const spec = doc("spec");
		writeFileSync(
			spec,
			readFileSync(spec, "utf8").replace(
				"\n## Screens\nLogin form.\n",
				`${revisionRow}\n`,
			),
		);
		approveDoc(root, "F001", "spec");
		const approved = feature()?.approvals?.spec;
		expect(featureStop(root)?.type).toBe("continue");
		expect(feature()?.phase).toBe("spec");
		expect(feature()?.design).toBeUndefined();
		expect(feature()?.approvals?.design).toBeUndefined();
		expect(feature()?.approvals?.spec).toBe(approved);
		expect(existsSync(escalation)).toBe(false);
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
	});

	test("an explicit trume next repeats unchanged design problems", () => {
		beginDesign();
		prepareDesign();
		rmSync(design("option-c.html"));
		expect(featureStop(root)).toMatchObject({ type: "continue" });
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(featureStop(root, undefined, true)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("option-c.html is missing"),
		});
	});

	test("a changed spec and design require a new choice and a revised plan", () => {
		beginDesign();
		prepareDesign();
		featureStop(root);
		userCommand(root, "approve", ["design", "A"])?.();
		featureStop(root);
		fill(doc("plan"));
		const spec = doc("spec");
		writeFileSync(
			spec,
			readFileSync(spec, "utf8")
				.replace("\n## Screens\n", `${revisionRow}\n## Screens\n`)
				.replace("Login form.", "Login and password recovery."),
		);
		approveDoc(root, "F001", "spec");
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("Reconfirm"),
		});
		expect(feature()?.phase).toBe("design");
		featureStop(root);
		expect(userCommand(root, "approve", ["design", "C"])?.()).toContain(
			"picked design C",
		);
		featureStop(root);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("update this plan"),
		});
		const plan = doc("plan");
		writeFileSync(
			plan,
			readFileSync(plan, "utf8").replace(
				"Keep the same writer.",
				"use option C for login",
			),
		);
		approvePresentedPlan();
		expect(feature()?.phase).toBe("implement");
	});

	test("records a plain-word design answer and preserves the version gate", () => {
		beginDesign();
		prepareDesign();
		featureStop(root);
		const prompt = recordUserPrompt(root, "session-1", "  I pick B.  ");
		if (!prompt) throw new Error("Expected the recorded design answer");
		const choose = userCommand(
			root,
			"approve",
			["design", "B"],
			prompt.sessionId,
			prompt,
		);
		writeOptions(2);
		expect(() => choose?.()).toThrow("current spec and three design options");
		featureStop(root);
		// The user has not seen the changed options yet.
		expect(() => choose?.()).toThrow("needs the user's answer");
		prompt.at = "2099-01-01T00:00:00.000Z";
		expect(choose?.()).toContain(
			'picked design B for F001 (user\'s message: "I pick B.")',
		);
		const audit: unknown[] = readFileSync(
			join(root, ".trume", "audit.jsonl"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(audit).toContainEqual(
			expect.objectContaining({ action: "prompt-command", prompt }),
		);
		featureStop(root);
		expect(feature()?.design?.selected).toBe("B");
		expect(feature()?.phase).toBe("plan");
	});

	test("status names the chosen design until the mockups change", () => {
		beginDesign();
		prepareDesign();
		featureStop(root);
		userCommand(root, "approve", ["design", "B"])?.();
		const line = () => featureContextLine(feature(), "plugin", root);
		expect(line()).toContain("Design B is selected. Run trume next");
		expect(line()).not.toContain("pick A, B, C");
		writeFileSync(design("option-b.html"), "<main>Changed B</main>\n");
		expect(line()).not.toContain("Design B is selected");
	});

	test("presents no mockups until the UI Review is filled", () => {
		beginDesign();
		expect(featureContextLine(feature(), "link", root)).toContain("DESIGN");
		prepareDesign();
		const path = design("design.md");
		const ready = readFileSync(path, "utf8");
		writeFileSync(
			path,
			ready.replace("## UI Review\n\nNo blockers.\n", "## UI Review\n"),
		);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("design.md needs ## UI Review"),
		});
		writeFileSync(path, ready);
		const firstOption = readFileSync(design("option-a.html"), "utf8");
		writeFileSync(design("option-b.html"), firstOption);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining(
				"the three HTML options must be different",
			),
		});
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8") + "\nA changed spec.\n",
		);
		expect(featureStop(root)).toMatchObject({
			reason: expect.stringContaining("spec changed during Design"),
		});
		expect(feature()?.phase).toBe("spec");
	});

	test("a rejected set saved with CRLF line endings is still rejected", () => {
		beginDesign();
		prepareDesign();
		const save = (eol: string) => {
			for (const option of ["a", "b", "c"])
				writeFileSync(
					design(`option-${option}.html`),
					["<!doctype html>", `<main>Option ${option}</main>`, ""].join(eol),
				);
		};
		save("\n");
		featureStop(root);
		userCommand(root, "approve", ["design", "reject"])?.();
		save("\r\n");
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("still matches a rejected option"),
		});
	});

	test("REQ-1 line endings do not void a design choice", () => {
		beginDesign();
		prepareDesign();
		const folder = dirname(design("design.md"));
		const { version, problems } = designEvidence(folder);
		expect(problems).toEqual([]);
		for (const file of ["grill-ui.md", "design.md"])
			writeFileSync(
				design(file),
				readFileSync(design(file), "utf8").replace(/\r?\n/g, "\r\n"),
			);
		const evidence = designEvidence(folder);
		expect(evidence.version).toBe(version);
		// An approval that 1.0.2 saved for these documents stays valid.
		const current = feature();
		if (!current) throw new Error("missing feature");
		expect(evidence.legacyVersion).not.toBe(version);
		const approved = designVersion(current, evidence.legacyVersion);
		expect(
			validDesignEvidence(root, {
				...current,
				approvals: { ...current.approvals, design: approved },
			}).version,
		).toBe(approved);
	});

	test("records the design choice in an indented Changelog table", () => {
		const spec =
			"## Changelog\n\n | Date | Change | Reason |\n | --- | --- | --- |\n | 2026-01-01 | Initial | Agreed |\n\n## Screens\nLogin form.\n";
		const updated = recordSpecDesign(
			spec,
			login,
			"B",
			"## Options\n- A: split.\n- B: centered.\n- C: full width.\n",
		);
		expect(updated).toMatch(
			/^ \| \d{4}-\d{2}-\d{2} \| Record design option B \| User approved the design \|$/m,
		);
	});

	test("requires replacement mockups after rejection and escalates on the third round", () => {
		beginDesign();
		prepareDesign();
		featureStop(root);
		userCommand(root, "approve", ["design", "reject"])?.();
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("still matches a rejected option"),
		});
		for (const round of [2, 3]) {
			writeOptions(round);
			featureStop(root);
			userCommand(root, "approve", ["design", "reject"])?.();
		}
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(existsSync(join(root, ".trume", "escalation.md"))).toBe(true);
		expect(() => userCommand(root, "approve", ["design", "A"])?.()).toThrow(
			"blocked",
		);
		expect(resume(root)).toContain("new round");
		writeOptions(4);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("mockups"),
		});
		for (const round of [4, 5, 6]) {
			writeOptions(round);
			featureStop(root);
			userCommand(root, "approve", ["design", "reject"])?.();
		}
		const backlog = join(root, inputBacklog);
		mkdirSync(dirname(backlog), { recursive: true });
		writeFileSync(backlog, "- [ ] F001 Login\n");
		const escalation = join(root, ".trume", "escalation.md");
		const notice = readFileSync(escalation, "utf8");
		expect(closeWork(root)).toContain("paused feature");
		expect(existsSync(escalation)).toBe(false);
		userCommand(root, "next", [])?.();
		expect(readFileSync(escalation, "utf8")).toBe(notice);
		expect(resume(root)).toContain("new round");
	});

	test("a pre-upgrade spec approval with Screens stays in Plan after Design", () => {
		beginDesign();
		updateState(stateFilePath(root), (state) => {
			delete state.feature?.approvals?.specSupport;
		});
		prepareDesign();
		featureStop(root);
		userCommand(root, "approve", ["design", "A"])?.();
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("PLAN"),
		});
		expect(feature()?.phase).toBe("plan");
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(feature()?.phase).toBe("plan");
	});
});

afterEach(() => {
	delivery?.mockRestore();
	delivery = undefined;
	rmSync(root, { recursive: true, force: true });
});

const feature = () => readState(stateFilePath(root)).feature;
const login = stagedFeature("F001", "F001-login");
const doc = (stage: Parameters<typeof stagePath>[1]) =>
	join(root, stagePath(login, stage));
const design = (file: string) => join(root, designPath(login, file));
const revisionRow = "| 2026-11-27 | Update login | Clarify user intent |\n";

function planAnswer() {
	const answer = recordUserPrompt(root, "plan", "Approve the Login plan");
	if (!answer) throw new Error("Expected the user's answer");
	// Use a later timestamp without depending on the test runner's clock resolution.
	answer.at = "2099-01-01T00:00:00.000Z";
	updateState(stateFilePath(root), (state) => {
		if (!state.userPrompts) throw new Error("Expected a user turn");
		state.userPrompts.plan = answer;
	});
	return answer;
}

function approvePresentedPlan() {
	expect(featureStop(root, "plan", true)).toMatchObject({
		reason: expect.stringContaining("needs user approval"),
	});
	userCommand(root, "approve", ["plan"], "plan", planAnswer())?.();
	userCommand(root, "next", [], "plan")?.();
}

// Replace every template guidance comment with real content.
// Spec and plan also need content their validators accept.
function fill(path: string) {
	if (path === doc("spec")) {
		writeFileSync(
			path,
			"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
				specSections,
		);
		return;
	}
	if (path === doc("plan")) {
		writeFileSync(path, layeredLoginPlan);
		return;
	}
	const text = readFileSync(path, "utf8")
		.replace("## Decisions", "## Prior decisions placeholder")
		.replace(/<!--[\s\S]*?-->/g, "Real content for this section.")
		.replace(
			/## Prior decisions placeholder[\s\S]*?(?=^## )/m,
			`## Decisions\n${decisions}\n\n`,
		);
	writeFileSync(path, text);
}

describe("slugify", () => {
	test("drops Vietnamese accents and punctuation", () => {
		expect(slugify("Đăng nhập")).toBe("dang-nhap");
		expect(slugify("  Giỏ hàng: thêm/xoá món!  ")).toBe(
			"gio-hang-them-xoa-mon",
		);
		expect(slugify("!!!")).toBe("feature");
	});
});

describe("missingSections", () => {
	test("treats a section with only guidance comments as empty", () => {
		const text =
			"## Goal\n<!-- write the goal -->\n\n## Requirements\n- REQ-1: x\n";
		expect(
			missingSections(text, ["Goal", "Requirements", "Out of Scope"]),
		).toEqual(["Goal", "Out of Scope"]);
	});
});

describe("feature flow", () => {
	test("starts F001 at research with a template file", () => {
		const started = startFeature(root, "Login");
		expect(started).toMatchObject({
			id: "F001",
			route: "feature",
			phase: "research",
			dir: "trume/06-implementation/F001-login",
		});
		const text = readFileSync(doc("research"), "utf8");
		expect(text).toContain("template: feature/research");
		expect(text).toContain("feature: F001");
		expect(text).toContain("## Findings");
		expect(text).toContain("Write this file in English");
	});

	test("numbers features after the existing folders", () => {
		mkdirSync(join(root, "trume", "04-design", "F007-cu"), { recursive: true });
		expect(startFeature(root, "New").id).toBe("F008");
	});

	test("refuses a second open feature but can replace an open fix", () => {
		startFix(root, "fix the logout button");
		expect(startFeature(root, "Login").id).toBe("F001");
		expect(() => startFeature(root, "Other")).toThrow("F001");
	});

	test("does not overwrite a doc that already exists", () => {
		const feature = startFeature(root, "Login");
		mkdirSync(dirname(doc("research")), { recursive: true });
		writeFileSync(doc("research"), "mine\n");
		featureStop(root);
		const exists = spyOn(fs, "existsSync").mockReturnValueOnce(false);
		try {
			ensureDoc(root, feature, "research");
		} finally {
			exists.mockRestore();
		}
		expect(readFileSync(doc("research"), "utf8")).toBe("mine\n");
	});

	test("Stop stays quiet until the doc is filled, then moves on", () => {
		startFeature(root, "Login");
		expect(featureStop(root)).toEqual({ type: "allow" });
		fill(doc("research"));
		const next = featureStop(root);
		expect(next?.type).toBe("continue");
		expect(feature()?.phase).toBe("brainstorm");
		expect(existsSync(doc("brainstorm"))).toBe(true);
		if (next?.type === "continue")
			expect(next.reason).toContain("01a-brainstorm/F001-login.md");
	});

	test("spec waits for independent review and approval, which a later edit invalidates", () => {
		expect(() => approveFeature(root, ["spec"])).toThrow("No feature is open");
		expect(() => approveFeature(root, ["invalid"])).toThrow(
			"Usage: trume approve",
		);
		startFeature(root, "Login");
		expect(() => approveFeature(root, ["F002", "spec"])).toThrow(
			"open feature is F001",
		);
		fill(doc("research"));
		featureStop(root);
		fill(doc("brainstorm"));
		featureStop(root);
		fill(doc("grill"));
		featureStop(root);
		fill(doc("spec"));

		const ask = featureStop(root);
		expect(ask?.type).toBe("continue");
		if (ask?.type === "continue")
			expect(ask.reason).toContain("approve F001 spec");
		// Asked once per spec version.
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(feature()?.phase).toBe("spec");

		const save = spyOn(featureState, "setFeature").mockReturnValueOnce(false);
		try {
			expect(() => approveFeature(root, ["F001", "spec"])).toThrow(
				"The active feature changed",
			);
		} finally {
			save.mockRestore();
		}
		approveFeature(root, ["F001", "spec"]);
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8").replace("Login.", "Quick login."),
		);
		expect(featureStop(root)?.type).toBe("continue");
		expect(feature()?.phase).toBe("spec");

		expect(() => approveDoc(root, undefined, "spec")).toThrow("Changelog");
		writeFileSync(doc("spec"), readFileSync(doc("spec"), "utf8") + revisionRow);
		approveDoc(root, undefined, "spec");
		const moved = featureStop(root);
		expect(moved?.type).toBe("continue");
		expect(feature()?.phase).toBe("plan");
		expect(existsSync(doc("plan"))).toBe(true);
	});

	test("refuses to approve a spec that is still empty", () => {
		startFeature(root, "Login");
		expect(() => approveDoc(root, "F001", "spec")).toThrow(
			"03-specs/F001-login.md",
		);
	});

	test("an approved spec leaves ship review alone and returns to review after edits", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		const target = stagePath(login, "spec");
		const statePath = stateFilePath(root);
		const reviewable = () =>
			Object.keys(documentReviewVersions(root, readState(statePath)));
		const setPhase = (phase: runtimeState.Feature["phase"]) =>
			updateState(statePath, (state) => {
				if (state.feature) state.feature.phase = phase;
			});
		const reviewer = {
			cli: "claude",
			cwd: root,
			sessionId: "ship-session",
			agentId: "ship-reviewer",
			agentType: "reviewer",
		} as const;
		handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
		expect(
			handleSubagentStop(
				{
					...reviewer,
					kind: "subagent-stop",
					stopHookActive: false,
					lastMessage: `Reviewed: ${target}\nVERDICT: pass`,
				},
				root,
			),
		).toEqual({ type: "allow" });
		approveDoc(root, "F001", "spec");
		const approvedReviews = readState(statePath).documentReviews;
		expect(approvedReviews?.[target]).toBeDefined();

		setPhase("evaluate");
		for (const lastMessage of [
			"Reviewed: PR diff\nNo findings.",
			"VERDICT: fail",
		]) {
			handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
			expect(
				handleSubagentStop(
					{
						...reviewer,
						kind: "subagent-stop",
						stopHookActive: false,
						lastMessage,
					},
					root,
				),
			).toEqual({ type: "allow" });
			expect(readState(statePath).documentReviews).toEqual(approvedReviews);
		}

		const phases = ["spec", "design", "plan", "implement", "evaluate"] as const;
		for (const phase of phases) {
			setPhase(phase);
			expect(reviewable()).not.toContain(target);
		}
		writeFileSync(doc("spec"), readFileSync(doc("spec"), "utf8") + revisionRow);
		for (const phase of phases) {
			setPhase(phase);
			expect(reviewable()).toContain(target);
		}
		setPhase("closed");
		expect(reviewable()).not.toContain(target);
		expect(() => approveDoc(root, "F001", "spec")).toThrow("is closed");
	});

	test("older spec approvals use the evidence they recorded", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		approveDoc(root, "F001", "spec");
		updateState(stateFilePath(root), (state) => {
			delete state.feature?.approvals?.specSupport;
		});
		writeFileSync(
			doc("grill"),
			`${readFileSync(doc("grill"), "utf8")}\nCorrected answer.\n`,
		);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("needs a passing review"),
		});
		expect(feature()?.phase).toBe("spec");
		approveDoc(root, "F001", "spec");
		updateState(stateFilePath(root), (state) => {
			delete state.feature?.approvals?.specReview;
			delete state.feature?.approvals?.specSupport;
		});
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
	});

	test("a question asked in one step is not carried into the next ones", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		expect(feature()?.approvalAsked).toBeString();
		approveDoc(root, "F001", "spec");
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
		expect(feature()?.approvalAsked).toBeUndefined();
		fill(doc("plan"));
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.approvalAsked = "a".repeat(64);
		});
		approvePresentedPlan();
		expect(feature()?.phase).toBe("implement");
		expect(feature()?.approvalAsked).toBeUndefined();
	});

	test("an undigested original blocks Plan until the user withdraws it", () => {
		const original = join(root, "trume/00-inputs/brief.md");
		mkdirSync(dirname(original), { recursive: true });
		writeFileSync(original, "Login requirements.\n");
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		approveDoc(root, "F001", "spec");
		expect(featureStop(root)).toMatchObject({
			reason: expect.stringContaining(
				"Digest these inputs before Plan: brief.md",
			),
		});
		expect(feature()?.phase).toBe("spec");
		rmSync(original);
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
		writeFileSync(original, "Login requirements.\n");
		expect(featureStop(root, undefined, true)).toMatchObject({
			reason: expect.stringContaining(
				"Digest these inputs before Plan: brief.md",
			),
		});
		expect(
			guard(
				{
					cli: "claude",
					kind: "tool-pre",
					cwd: root,
					sessionId: "plan",
					tool: {
						name: "Read",
						kind: "read",
						input: { file_path: original },
						writes: [],
					},
				},
				root,
				{ state: readState(stateFilePath(root)) },
			),
		).toEqual({ type: "allow" });
		rmSync(original);
		fill(doc("plan"));
		approvePresentedPlan();
		expect(feature()?.phase).toBe("implement");
		expect(featureStop(root)).toBeUndefined();
	});

	test("an edited original with a mapped digest does not block Plan", () => {
		const original = join(root, "trume/00-inputs/brief.md");
		const digest = "trume/00-baseline/inputs/brief.md.md";
		mkdirSync(dirname(original), { recursive: true });
		writeFileSync(original, "Login requirements.\n");
		startFeature(root, "Login");
		mkdirSync(dirname(join(root, digest)), { recursive: true });
		writeFileSync(join(root, digest), "## Source Headings\n- Login\n");
		writeFileSync(
			join(root, sourceMap),
			"| SRC-1 | brief.md | Login | out of scope | Saved for later |\n",
		);
		writeFileSync(
			join(dirname(original), "INDEX.md"),
			"| brief.md | 0123456789ab | trume/00-baseline/inputs/brief.md.md | digested: 2026-11-28 |\n",
		);
		writeFileSync(original, "Edited login requirements.\n");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		approveDoc(root, "F001", "spec");
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
	});

	test("a Grill edit during Plan requires a fresh spec review", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill", "spec"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		approveDoc(root, "F001", "spec");
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
		fill(doc("plan"));
		writeFileSync(
			doc("grill"),
			`${readFileSync(doc("grill"), "utf8")}\nCorrected answer.\n`,
		);
		expect(featureStop(root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("independent reviewer"),
		});
		expect(feature()?.phase).toBe("spec");
		expect(featureStop(root)).toMatchObject({
			reason: expect.stringContaining("needs a passing review"),
		});
	});

	test("closeWork ends a fix or a feature", () => {
		startFix(root, "fix the logout button");
		const save = spyOn(runtimeState, "updateState").mockImplementationOnce(
			<T>(path: string, operation: (state: runtimeState.RuntimeState) => T) => {
				updateState(path, (state) => {
					if (state.feature) state.feature.lastSession = "another turn";
				});
				return updateState(path, operation);
			},
		);
		try {
			expect(() => closeWork(root)).toThrow("the active feature changed");
			expect(feature()?.lastSession).toBe("another turn");
		} finally {
			save.mockRestore();
		}
		expect(closeWork(root)).toContain("fix");
		expect(feature()).toBeUndefined();
		expect(closeWork(root)).toContain("no feature or fix is open");
	});

	test("a closed fix takes its task along, and new work never inherits a task", () => {
		startFix(root, "login crash");
		startTask(root, { id: "login-crash", reqs: [] });
		expect(closeWork(root)).toContain("fix");
		expect(readState(stateFilePath(root)).task).toBeUndefined();

		// A feature that replaces an open fix drops the fix's task too.
		startFix(root, "login crash");
		startTask(root, { id: "login-crash", reqs: [] });
		const replaced = startFeature(root, "Intake");
		expect(readState(stateFilePath(root)).task).toBeUndefined();
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.phase = "closed";
		});
		expect(replaced.id).toBe("F001");

		startTask(root, { id: "standalone", reqs: [] });
		expect(() => startFeature(root, "Reception")).toThrow(
			"Task standalone is still at step TEST",
		);
		updateState(stateFilePath(root), (state) => {
			if (state.task) state.task.phase = "done";
		});
		startFeature(root, "Reception");
		expect(readState(stateFilePath(root)).task).toBeUndefined();
	});

	test("closing or replacing a fix removes its escalation, advice and counters", () => {
		const escalation = join(root, ".trume", "escalation.md");
		const advice = join(root, ".trume", "advice.md");
		const stuck = () => {
			writeFileSync(escalation, "# stuck\n");
			writeFileSync(advice, "diagnosis\n");
			updateState(stateFilePath(root), (state) => {
				state.attempts = { s1: [new Date().toISOString()] };
			});
		};
		startFix(root, "login crash");
		stuck();
		expect(closeWork(root)).toContain("fix");
		expect(existsSync(escalation)).toBe(false);
		expect(existsSync(advice)).toBe(false);
		expect(readState(stateFilePath(root)).attempts).toEqual({});

		startFix(root, "login crash");
		stuck();
		startFix(root, "logout crash");
		expect(existsSync(escalation)).toBe(false);
		expect(readState(stateFilePath(root)).attempts).toEqual({});
	});

	test("a blank feature or fix name leaves the state untouched and readable", () => {
		expect(() => startFeature(root, "  \t")).toThrow("Give the feature a name");
		expect(() => startFix(root, "   ")).toThrow("Say what to fix");
		expect(feature()).toBeUndefined();
		expect(startFeature(root, " Login ").name).toBe("Login");
		expect(feature()?.name).toBe("Login");
	});

	test("a revision leaves an unfinished task and the evaluation report alone", () => {
		startFeature(root, "Login");
		for (const stage of ["spec", "plan", "evaluation"] as const) {
			mkdirSync(dirname(doc(stage)), { recursive: true });
			writeFileSync(doc(stage), "# Doc\n");
		}
		const report = "---\nverdict: pass\n---\n\n## Delivery\n\nOld commit.\n";
		writeFileSync(doc("evaluation"), report);
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.phase = "closed";
		});
		startTask(root, { id: "standalone", reqs: [] });
		expect(() => userCommand(root, "revise", [])?.()).toThrow(
			"Task standalone is still at step TEST",
		);
		expect(feature()?.phase).toBe("closed");
		expect(readState(stateFilePath(root)).task?.id).toBe("standalone");
		expect(readFileSync(doc("evaluation"), "utf8")).toBe(report);
	});

	test("a revision forgets the closed feature's repo branches", () => {
		startFeature(root, "Login");
		for (const stage of ["spec", "plan", "evaluation"] as const) {
			mkdirSync(dirname(doc(stage)), { recursive: true });
			writeFileSync(doc(stage), "# Doc\n");
		}
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) return;
			state.feature.phase = "closed";
			state.feature.repos = {
				api: { branch: "feat/F001-login", lastCommit: "abc" },
			};
		});
		writeFileSync(
			doc("evaluation"),
			"---\nverdict: pass\n---\n\n## Delivery\n\nOld commit.\n\n## Problems\nNone.",
		);
		fill(doc("spec"));
		expect(userCommand(root, "revise", [])?.()).toContain("reopened F001");
		expect(() => approveDoc(root, "F001", "spec")).toThrow(
			"Update the spec and append a Changelog row",
		);
		expect(feature()?.phase).toBe("spec");
		expect(feature()?.repos).toBeUndefined();
		const revised = readFileSync(doc("evaluation"), "utf8");
		expect(revised).toContain("verdict: revision pending");
		expect(revised).not.toContain("Old commit.");
	});

	test("pausing a revised backlog feature keeps it resumable as the next backlog feature", () => {
		const backlog = join(root, inputBacklog);
		const baseline = join(dirname(backlog), "baseline.md");
		mkdirSync(dirname(backlog), { recursive: true });
		writeFileSync(
			baseline,
			"## Feature Backlog\r\n- [x] F001: Login\r\n- F001: Sign-in\r\n\r\n## Examples\r\n- [x] F001: Login\r\n",
		);
		writeFileSync(
			backlog,
			[
				"| ID | Feature | Status | Inputs |",
				"| --- | --- | --- | --- |",
				"| F001 | Login | done | brief.md |",
				"| F002 | Signup | open | brief.md |",
				"",
			].join("\n"),
		);
		startFeature(root, "Login");
		for (const stage of ["spec", "plan", "evaluation"] as const) {
			mkdirSync(dirname(doc(stage)), { recursive: true });
			writeFileSync(doc(stage), "# Doc\n");
		}
		writeFileSync(
			doc("evaluation"),
			"---\nverdict: pass\n---\n\n## Delivery\n",
		);
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.phase = "closed";
		});
		appendTaskAudit(root, {
			action: "feature-close",
			taskId: "F001",
			reason: "F001 passed evaluation and closed",
			targets: [stagePath(login, "evaluation")],
		});

		expect(userCommand(root, "revise", [])?.()).toContain("reopened F001");
		expect(readFileSync(backlog, "utf8")).toContain(
			"| F001 | Login | open | brief.md |",
		);
		expect(readFileSync(baseline, "utf8")).toBe(
			"## Feature Backlog\r\n- [ ] F001: Login\r\n- F001: Sign-in\r\n\r\n## Examples\r\n- [x] F001: Login\r\n",
		);
		expect(userCommand(root, "done", [])?.()).toContain("paused feature F001");
		expect(
			readState(join(root, ".trume", "paused-F001.json")).feature?.id,
		).toBe("F001");
		expect(nextBacklogFeature(root)).toEqual({ id: "F001", name: "Login" });
		expect(nextBacklogFeature(root, "F001")).toEqual({
			id: "F002",
			name: "Signup",
		});
		const resumed = startBacklogFeature(root);
		expect(resumed).toMatchObject({
			id: "F001",
			phase: "spec",
			revisionRequired: true,
		});
	});

	test("a backlog alias resumes the paused feature under its original name", () => {
		const backlog = join(root, inputBacklog);
		mkdirSync(dirname(backlog), { recursive: true });
		writeFileSync(backlog, "- F001 Login\n- F002 Signup\n");
		writeFileSync(
			join(dirname(backlog), "baseline.md"),
			"## Feature Backlog\n- F001: Authentication\n",
		);
		const first = startFeature(root, "Login");
		expect(closeWork(root)).toContain("resume F001 Login");
		expect(startFeature(root, " authentication ")).toEqual(first);
	});

	test("context line names the phase, the doc and how to approve", () => {
		startFeature(root, "Login");
		const line = featureContextLine(feature()) ?? "";
		expect(line).toContain("RESEARCH");
		expect(line).toContain("01-research/F001-login.md");
		expect(line).toContain("trume:research");
		expect(line).not.toMatch(/^[[{]/);
	});

	test("Research tolerates an uncloned workspace repository", () => {
		writeFileSync(
			join(root, "trume/project.yaml"),
			"mode: docs\nrepos:\n  web:\n    path: web\n",
		);
		startFeature(root, "Login");
		expect(featureContextLine(feature(), "plugin", root)).toContain(
			"Keep it short",
		);
	});

	test("context line names the skill of each doc step and of a quick fix", () => {
		startFeature(root, "Login");
		const current = feature();
		if (!current) throw new Error("no feature");
		for (const phase of ["brainstorm", "grill", "spec", "plan"] as const) {
			expect(featureContextLine({ ...current, phase })).toContain(
				`trume:${phase}`,
			);
		}
		closeWork(root);
		startFix(root, "fix the logout button");
		expect(featureContextLine(feature())).toContain("trume:tdd");
		expect(featureContextLine(feature())).toContain(
			"When verified through Stop checks, run trume done in the user turn",
		);
	});
});

describe("spec and plan validation", () => {
	function toSpec() {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill"] as const) {
			fill(doc(name));
			featureStop(root);
		}
	}

	test("REQ-2: an answer to a question asked after the request approves the plan", async () => {
		toSpec();
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		featureStop(root, "plan");
		fill(doc("plan"));
		recordUserPrompt(root, "plan", "Draft the Login plan");
		featureStop(root, "plan", true);
		const approve = () => {
			const prompt = readState(stateFilePath(root)).userPrompts?.plan;
			return userCommand(root, "approve", ["plan"], "plan", prompt)?.();
		};
		expect(approve).toThrow("needs the user's answer");
		// The answer needs a later clock reading than the request.
		await Bun.sleep(5);
		recordQuestionAnswer(root, "plan", { answers: { Plan: "Approve" } });
		expect(approve()).toContain("approved trume/05-plans/F001-login.md");
	});

	test("REQ-1: a checkout that rewrites line endings keeps the spec approved", () => {
		toSpec();
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		const approved = () => {
			const current = feature();
			if (!current) throw new Error("no feature");
			const spec = readFileSync(doc("spec"), "utf8");
			return specVersionApproved(root, current, spec);
		};
		for (const name of ["spec", "research", "grill", "brainstorm"] as const)
			writeFileSync(
				doc(name),
				readFileSync(doc(name), "utf8").replaceAll("\n", "\r\n"),
			);
		expect(approved()).toBe(true);
		fs.appendFileSync(doc("research"), "One more finding.\r\n");
		expect(approved()).toBe(false);
	});

	test("REQ-2: only a later user turn can approve the current plan before next starts implementation", () => {
		toSpec();
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		expect(featureStop(root, "plan", false, "codex")).toMatchObject({
			reason: expect.stringContaining("For chat approval"),
		});
		fill(doc("plan"));
		const originalTurn = recordUserPrompt(root, "plan", "Draft the Login plan");
		const next = userCommand(root, "next", [], "plan");
		const lostRequest = spyOn(featureState, "setFeature").mockReturnValueOnce(
			false,
		);
		try {
			expect(featureStop(root, "plan", true)).toEqual({ type: "allow" });
		} finally {
			lostRequest.mockRestore();
		}
		expect(next?.()).toContain("needs user approval");
		expect(feature()?.phase).toBe("plan");
		expect(featureStop(root, "plan")).toEqual({ type: "allow" });
		const args = ["F001", "plan"];
		expect(() => approveFeature(root, args)).toThrow("needs the user's answer");
		expect(() =>
			userCommand(root, "approve", args, "plan", originalTurn)?.(),
		).toThrow("needs the user's answer");

		const approve = userCommand(root, "approve", args, "plan", planAnswer());
		writeFileSync(
			doc("plan"),
			layeredLoginPlan.replace("Keep the same writer.", "Reuse the writer."),
		);
		expect(() => approve?.()).toThrow("Present the current valid plan");
		// Git can check the presented plan out with other line endings.
		writeFileSync(doc("plan"), layeredLoginPlan.replaceAll("\n", "\r\n"));
		expect(approve?.()).toContain("approved trume/05-plans/F001-login.md");
		expect(featureStop(root, "plan")).toMatchObject({
			reason:
				"trume: PLAN — the current plan is approved. Run trume next to advance.",
		});
		expect(feature()?.phase).toBe("plan");
		const save = featureState.setFeature;
		const editDuringAdvance = spyOn(
			featureState,
			"setFeature",
		).mockImplementationOnce((...args) => {
			writeFileSync(
				doc("plan"),
				`${layeredLoginPlan}\nChanged during advance.\n`,
			);
			return save(...args);
		});
		try {
			expect(() => next?.()).toThrow("The plan, spec or design changed");
		} finally {
			editDuringAdvance.mockRestore();
			writeFileSync(doc("plan"), layeredLoginPlan);
		}
		expect(next?.()).toContain("the plan of F001 is valid (1 tasks)");
		expect(feature()?.phase).toBe("implement");
		expect(featureStop(root)).toBeUndefined();
	});

	test("REQ-2 a plan that predates the spec stays outdated with other line endings", () => {
		toSpec();
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		featureStop(root, "plan");
		runtimeState.updateState(runtimeState.stateFilePath(root), (state) => {
			if (state.feature) state.feature.planToRevise = sha256(layeredLoginPlan);
		});
		writeFileSync(doc("plan"), layeredLoginPlan.replaceAll("\n", "\r\n"));
		expect(featureStop(root, "plan", true)).toMatchObject({
			reason: expect.stringContaining("the plan predates"),
		});
	});

	test("REQ-3, Bug 12: Claude applies PLAN gates and saves the approved response with one header", async () => {
		toSpec();
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		const filePath = join(root, "native-plan.md");
		const toolInput = { plan: layeredLoginPlan, planFilePath: filePath };
		const invalid = "## Tasks\nNone.\n";
		const hook = (name: string, data: Record<string, unknown>) =>
			runCli(
				root,
				["hook", "claude"],
				JSON.stringify({
					cwd: root,
					session_id: "native-plan",
					transcript_path: join(root, "session.jsonl"),
					permission_mode: "plan",
					hook_event_name: name,
					tool_name: "ExitPlanMode",
					tool_use_id: "toolu_native_plan",
					tool_input: toolInput,
					...data,
				}),
			);
		expect(
			await hook("PreToolUse", { tool_input: { plan: invalid } }),
		).toMatchObject({ code: 0, stdout: "" });
		expect(existsSync(doc("plan"))).toBe(false);
		expect(featureStop(root, "native-plan", false, "claude")).toMatchObject({
			reason: expect.stringContaining("Call EnterPlanMode"),
		});
		const draft = readFileSync(doc("plan"), "utf8");
		const architecture = join(root, "trume/architecture.md");
		rmSync(architecture);
		expect((await hook("PreToolUse", {})).stdout).toContain(
			"cannot enter PLAN because the foundation or inputs are incomplete",
		);
		writeFileSync(architecture, completedArchitecture);
		const spec = readFileSync(doc("spec"), "utf8");
		writeFileSync(doc("spec"), `${spec}\nUnapproved edit.\n`);
		expect((await hook("PreToolUse", {})).stdout).toContain(
			"The current spec and any selected design must be approved.",
		);
		writeFileSync(doc("spec"), spec);
		expect(
			(await hook("PreToolUse", { tool_input: { planFilePath: filePath } }))
				.stdout,
		).toContain("Claude did not provide the plan text for validation.");
		const blocked = await hook("PreToolUse", {
			tool_input: { plan: invalid, planFilePath: filePath },
		});
		expect(JSON.parse(blocked.stdout)).toMatchObject({
			hookSpecificOutput: {
				permissionDecision: "deny",
				permissionDecisionReason: expect.stringContaining(
					"The plan needs a filled Product Review section",
				),
			},
		});
		const revise = (planToRevise?: string) =>
			updateState(stateFilePath(root), (state) => {
				if (state.feature) state.feature.planToRevise = planToRevise;
			});
		revise(sha256(featureDocFrontmatter("plan", "F001") + layeredLoginPlan));
		expect((await hook("PreToolUse", {})).stdout).toContain(
			"Update the plan to match the current spec and design.",
		);
		revise();
		const lostValidation = spyOn(
			featureState,
			"setFeature",
		).mockReturnValueOnce(false);
		try {
			expect((await hook("PreToolUse", {})).stdout).toContain(
				"The active feature changed during validation.",
			);
		} finally {
			lostValidation.mockRestore();
		}
		expect(await hook("PreToolUse", {})).toMatchObject({ code: 0, stdout: "" });
		await hook("PostToolUseFailure", { error: "User rejected the plan" });
		expect(feature()?.approvals?.plan).toBeUndefined();
		expect(readFileSync(doc("plan"), "utf8")).toBe(draft);

		const header = "---\r\ntemplate: draft\r\n---\r\n\r\n";
		writeFileSync(filePath, header + layeredLoginPlan);
		expect(
			await hook("PreToolUse", { tool_input: { planFilePath: filePath } }),
		).toMatchObject({ code: 0, stdout: "" });
		const rejected = await hook("PostToolUse", {
			tool_response: { plan: invalid, isAgent: false, filePath },
		});
		expect(rejected.stdout).toContain(
			"Submit the current plan again for approval.",
		);
		expect(feature()?.approvals?.plan).toBeUndefined();
		const approved = layeredLoginPlan.replace(
			"Keep the same writer.",
			"Reuse the existing writer.",
		);
		const response = {
			tool_response: { plan: header + approved, isAgent: false, filePath },
		};
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.migrationUnits = ["login"];
		});
		expect((await hook("PostToolUse", response)).stdout).toContain(
			"legacy behavior evidence is incomplete",
		);
		expect(feature()?.approvals?.plan).toBeUndefined();
		updateState(stateFilePath(root), (state) => {
			if (state.feature) delete state.feature.migrationUnits;
		});
		expect(
			(
				await hook("PostToolUse", {
					...response,
					tool_use_id: "toolu_unreviewed",
				})
			).stdout,
		).toContain(
			"The approved plan no longer matches the active feature review.",
		);
		const lostApproval = spyOn(featureState, "setFeature").mockReturnValueOnce(
			false,
		);
		try {
			expect((await hook("PostToolUse", response)).stdout).toContain(
				"The active feature changed before saving the approved plan.",
			);
		} finally {
			lostApproval.mockRestore();
		}
		const save = featureState.setFeature;
		const editDuringSave = spyOn(
			featureState,
			"setFeature",
		).mockImplementationOnce((...args) => {
			writeFileSync(doc("spec"), `${spec}\nUnapproved edit.\n`);
			return save(...args);
		});
		try {
			expect(await hook("PostToolUse", response)).toMatchObject({
				code: 2,
				stderr: expect.stringContaining(
					"The spec or design changed while saving the approved plan.",
				),
			});
		} finally {
			editDuringSave.mockRestore();
			writeFileSync(doc("spec"), spec);
		}
		expect(feature()?.approvals?.plan).toBeUndefined();
		expect(readFileSync(doc("plan"), "utf8")).toBe(draft);
		const saved = await hook("PostToolUse", response);
		expect(saved.stdout).toContain(
			"saved and approved trume/05-plans/F001-login.md",
		);
		expect(readFileSync(doc("plan"), "utf8")).toBe(
			`---\ntemplate: feature/plan\nfeature: F001\n---\n\n${approved}`,
		);
		expect(feature()?.approvals?.plan).toHaveLength(64);
		expect((await runCli(root, ["next"])).stdout).toContain(
			"the plan of F001 is valid (1 tasks)",
		);
		expect(feature()?.phase).toBe("implement");
	});

	test("generates the richer spec and only activates Screens for UI features", () => {
		toSpec();
		const template = readFileSync(doc("spec"), "utf8");
		for (const heading of [
			"Problem",
			"Examples",
			"User Stories",
			"Interface Contracts",
			"Definition of Done",
			"Changelog",
		])
			expect(template).toContain(`## ${heading} <!-- REQUIRED -->`);
		expect(template).toContain("| Date | Change | Reason |");
		expect(template).toContain("Fixtures use synthetic data.");
		expect(template).toContain("Changed screens match the chosen design");
		expect(missingSections(template, ["Screens"])).toEqual(["Screens"]);
	});

	test("legacy Grill-first work fills Research before the existing Grill", () => {
		startFeature(root, "Login");
		rmSync(doc("research"));
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.grillFirst = true;
			state.feature.phase = "grill";
		});
		const legacy = feature();
		if (!legacy) throw new Error("Expected a feature");
		ensureDoc(root, legacy, "grill");
		fill(doc("grill"));
		expect(featureStop(root)?.type).toBe("continue");
		expect(feature()?.phase).toBe("research");
		fill(doc("research"));
		expect(featureStop(root)?.type).toBe("continue");
		expect(feature()?.phase).toBe("grill");
	});

	test("an invalid spec gets its problems once per version and cannot be approved", () => {
		toSpec();
		writeFileSync(
			doc("spec"),
			"## Goal\nLogin.\n\n## Requirements\n- Users can log in.\n\n## Out of Scope\nOAuth.\n\n" +
				specSections,
		);
		const result = featureStop(root);
		expect(result?.type).toBe("continue");
		if (result?.type === "continue") {
			expect(result.reason).toContain("REQ-n");
		}
		// Same problems on the same spec: asked once.
		expect(featureStop(root)).toEqual({ type: "allow" });
		expect(() => approveDoc(root, "F001", "spec")).toThrow("REQ-n");
	});
});

describe("tasks from the plan", () => {
	const planText = [
		"## Tasks",
		"",
		"### T01 Login",
		"- REQ: REQ-1",
		"- Files: src/login.ts",
		"- [x] Edge REQ-1 [State] first login => create session",
		"- [ ] write login",
		"",
		"### T02 Errors",
		"- REQ: REQ-2",
		"- Files: src/errors.ts",
		"- Depends: T01",
		"- [x] Edge REQ-2 [Input] invalid login => show error",
		"- [ ] show errors",
		"",
	].join("\n");

	function toImplement(plan = planText, extraRequirements = "") {
		featureState.setFeature(root, {
			...startFeature(root, "Login"),
			layeredPlan: undefined,
		});
		for (const name of ["research", "brainstorm", "grill"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		writeFileSync(
			doc("spec"),
			"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n- REQ-2: Show an error.\n" +
				extraRequirements +
				"\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
				specSections,
		);
		featureStop(root);
		approveDoc(root, "F001", "spec");
		featureStop(root);
		writeFileSync(doc("plan"), plan);
		return featureStop(root, "plan-session");
	}

	test("Plan cannot advance with an edge case missing for one REQ", () => {
		const result = toImplement(planText.replace("Edge REQ-2", "Check REQ-2"));
		expect(result).toMatchObject({
			reason: expect.stringContaining("Edge REQ-2"),
		});
		expect(feature()?.phase).toBe("plan");
	});

	test("the CLI exits non-zero when trume refuses a second feature", async () => {
		const { spawnSync } = await import("node:child_process");
		const cli = join(import.meta.dir, "..", "src", "cli.ts");
		const run = (...args: string[]) =>
			spawnSync(process.execPath, [cli, ...args], {
				cwd: root,
				encoding: "utf8",
			});
		expect(run("feature", "First").status).toBe(0);
		const refused = run("feature", "Second");
		expect(refused.status).toBe(2);
		expect(refused.stderr).toContain("still open");
	});

	test("REQ-6 an unlisted feature resumes its locked task by name or continue", () => {
		toImplement();
		startNextTask(root, "s2");
		const path = stateFilePath(root);
		updateState(path, (state) => {
			if (!state.task) throw new Error("missing task");
			state.task.phase = "code";
			state.task.lockedTests = { "test/login.test.ts": "a".repeat(64) };
		});
		const task = readState(path).task;
		for (const resume of [
			() => startFeature(root, " login "),
			() => startBacklogFeature(root),
		]) {
			expect(closeWork(root)).toContain("paused feature F001");
			expect(readState(path).task).toBeUndefined();
			expect(statusReport(root)).toContain("resume paused feature F001 Login");
			expect(resume()).toMatchObject({ id: "F001", phase: "implement" });
			expect(readState(path).task).toMatchObject(task ?? {});
		}
	});

	test("a spec edited or re-approved during Plan goes back to spec review", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		fill(doc("spec"));
		approveDoc(root, "F001", "spec");
		featureStop(root);
		expect(feature()?.phase).toBe("plan");
		writeFileSync(
			doc("spec"),
			`${readFileSync(doc("spec"), "utf8")}\n## Screens\nLogin form.\n`,
		);
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8").replace(
				"| Date | Change | Reason |\n| --- | --- | --- |\n",
				`| Date | Change | Reason |\n| --- | --- | --- |\n${revisionRow}`,
			),
		);
		// Re-approving alone does not skip Design for the new screens.
		approveDoc(root, "F001", "spec");
		fill(doc("plan"));
		expect(featureStop(root)).toMatchObject({
			reason: expect.stringContaining("changed during Plan"),
		});
		expect(feature()?.phase).toBe("spec");
		expect(featureStop(root)).toMatchObject({
			reason: expect.stringContaining("DESIGN"),
		});
	});

	test("a reapproved spec with the same REQs invalidates an existing plan", () => {
		startFeature(root, "Login");
		for (const name of ["research", "brainstorm", "grill"] as const) {
			fill(doc(name));
			featureStop(root);
		}
		writeFileSync(
			doc("spec"),
			"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n- REQ-2: Show an error.\n\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
				specSections,
		);
		approveDoc(root, "F001", "spec");
		featureStop(root);
		writeFileSync(doc("plan"), planText);
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8").replace(
				"Create a session.",
				"Create a short-lived session.",
			) + revisionRow,
		);
		approveDoc(root, "F001", "spec");
		featureStop(root);
		expect(feature()?.phase).not.toBe("implement");
	});

	test("reopening TEST takes its REQ IDs from the updated plan and approved spec", () => {
		toImplement();
		startNextTask(root, "s2");
		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "code";
		});
		const worktree = join(root, "task-worktree");
		cpSync(join(root, "trume"), join(worktree, "trume"), { recursive: true });
		const worktreeState = stateFilePath(worktree);
		mkdirSync(dirname(worktreeState), { recursive: true });
		writeFileSync(
			worktreeState,
			JSON.stringify({
				...readState(stateFilePath(root)),
				parent: { root, task: "T01", branch: "feature" },
			}),
		);
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8").replaceAll("REQ-1", "REQ-3") +
				revisionRow,
		);
		approveDoc(root, "F001", "spec");
		expect(() => reopenTest(root, "use the replacement requirement")).toThrow(
			"Update the plan for T01 to match the approved spec",
		);
		writeFileSync(doc("plan"), planText.replace("REQ-1", "REQ-3"));
		expect(() => reopenTest(root, "stale edge case")).toThrow(
			"Update the plan for T01",
		);
		writeFileSync(doc("plan"), planText.replaceAll("REQ-1", "REQ-3"));
		expect(reopenTest(root, "use the replacement requirement").reqs).toEqual([
			"REQ-3",
		]);
		const copyToWorktree = (file: string) =>
			cpSync(file, join(worktree, relative(root, file)));
		copyToWorktree(doc("spec"));
		expect(() =>
			reopenTest(worktree, "use the replacement requirement"),
		).toThrow("refresh the task checkout before reopening TEST");
		copyToWorktree(doc("plan"));
		expect(
			reopenTest(worktree, "use the replacement requirement").reqs,
		).toEqual(["REQ-3"]);
	});

	test("in multi mode a valid plan warns about tasks that may run in parallel on one file", () => {
		const parallel = planText
			.replace("- Files: src/errors.ts", "- Files: src/login.ts")
			.replace("- Depends: T01\n", "");
		const reasonFor = () => {
			for (const stage of [
				"research",
				"brainstorm",
				"grill",
				"spec",
				"plan",
			] as const)
				rmSync(doc(stage), { force: true });
			rmSync(join(root, ".trume"), { recursive: true, force: true });
			const moved = toImplement(parallel);
			return moved?.type === "continue" ? moved.reason : "";
		};
		expect(reasonFor()).not.toContain("Warning");
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"mode: docs\nexecution: multi\ncommands:\n  test: node --test\n",
		);
		expect(reasonFor()).toContain(
			"Warning (execution: multi): T01 and T02 both list src/login.ts",
		);
	});

	test.each([
		["with remaining tasks", true],
		["with every task complete", false],
		["with a changed task scope", false],
	])(
		"a valid plan stores tasks and supports a revision %s",
		(scenario, remaining) => {
			const moved = toImplement();
			expect(moved?.type).toBe("continue");
			if (moved?.type === "continue")
				expect(moved.reason).toContain("trume next");
			expect(feature()?.phase).toBe("implement");
			expect(feature()?.tasks?.map((task) => task.id)).toEqual(["T01", "T02"]);
			expect(readState(stateFilePath(root)).task).toBeUndefined();

			updateState(stateFilePath(root), (state) => {
				if (!state.feature) throw new Error("Expected a feature");
				state.feature.phase = "closed";
				for (const task of state.feature.tasks ?? []) task.done = true;
			});
			const completed = planText.replaceAll("- [ ]", "- [x]");
			writeFileSync(doc("plan"), completed);
			expect(userCommand(root, "revise", [])?.()).toContain("reopened F001");
			writeFileSync(
				doc("spec"),
				readFileSync(doc("spec"), "utf8").replace(
					"Show an error.",
					"Show a clear error.",
				) + revisionRow,
			);
			approveDoc(root, "F001", "spec");
			featureStop(root);
			const errorsOnly = completed
				.replace(/### T01[\s\S]+?(?=### T02)/, "")
				.replace("- Depends: T01\n", "");
			writeFileSync(doc("plan"), errorsOnly);
			expect(featureStop(root)).toMatchObject({
				reason: expect.stringContaining("REQ-1 is not covered by any task"),
			});
			expect(feature()?.phase).toBe("plan");

			const skipped = completed.replace(
				"- [x] write login",
				"- [ ] write login — skipped: reuse login",
			);
			const revised = remaining
				? skipped.replace("- [x] show errors", "- [ ] show errors") +
					"\n### T03 Log errors\n- REQ: REQ-2\n- Files: src/log.ts\n- [x] log errors\n"
				: completed.replace(
						"- [x] show errors",
						"- [ ] show errors — changed: use the shared error handler",
					);
			const changedScope = scenario === "with a changed task scope";
			writeFileSync(
				doc("plan"),
				changedScope
					? revised.replace("src/login.ts", "src/session.ts")
					: revised,
			);
			featureStop(root, "revision-plan");
			if (changedScope) {
				expect(feature()?.tasks?.[0]).toMatchObject({ id: "T01", done: false });
				return;
			}
			if (!remaining) {
				expect(feature()?.tasks).toMatchObject([
					{ id: "T01", done: true },
					{ id: "T02", done: true },
				]);
				expect(feature()?.phase).toBe("evaluate");
				return;
			}
			expect(feature()?.tasks).toMatchObject([
				{ id: "T01", done: true },
				{ id: "T02", done: false },
				{ id: "T03", done: false },
			]);
			expect(startNextTask(root, "revision-implement")).toContain(
				"starting task T02",
			);
			expect(readState(stateFilePath(root)).task?.phase).toBe("test");
		},
	);

	test("the next task starts only in a new session unless the user says so", () => {
		toImplement();
		expect(startNextTask(root, "plan-session")).toBeUndefined();
		const custom = join(root, ".claude", "agents", "reviewer.md");
		mkdirSync(dirname(custom), { recursive: true });
		writeFileSync(custom, "---\nname: reviewer\n---\nCustom reviewer.\n");
		expect(startNextTask(root, "session-2")).toContain("cannot start task T01");
		expect(readState(stateFilePath(root)).task).toBeUndefined();
		rmSync(custom);
		const setFeature = featureState.setFeature;
		const save = spyOn(featureState, "setFeature").mockImplementation(
			(...args) => {
				updateState(stateFilePath(root), (state) => {
					if (state.feature) state.feature.lastSession = "other-session";
				});
				return setFeature(...args);
			},
		);
		try {
			expect(startNextTask(root, "session-2")).toContain(
				"feature changed while its next task",
			);
			expect(readState(stateFilePath(root)).task).toBeUndefined();
			expect(feature()?.lastSession).toBe("other-session");
		} finally {
			save.mockRestore();
		}
		const line = startNextTask(root, "session-2") ?? "";
		expect(line).toContain("T01");
		expect(readState(stateFilePath(root)).task).toMatchObject({
			id: "F001-T01",
			phase: "test",
			reqs: ["REQ-1"],
		});
		// Already running: nothing new starts.
		expect(startNextTask(root, "session-3")).toBeUndefined();
	});

	test("a task another session started stays when this session loses the race", () => {
		toImplement();
		const setFeature = featureState.setFeature;
		const save = spyOn(featureState, "setFeature").mockImplementation(
			(...args) => {
				updateState(stateFilePath(root), (state) => {
					if (state.feature) state.feature.lastSession = "other-session";
					state.task = {
						id: "F001-T01",
						phase: "test",
						reqs: ["REQ-1"],
						baseTestSnapshots: {},
						lockedTests: {},
					};
				});
				return setFeature(...args);
			},
		);
		try {
			expect(startNextTask(root, "session-2")).toContain(
				"feature changed while its next task",
			);
		} finally {
			save.mockRestore();
		}
		expect(readState(stateFilePath(root)).task).toMatchObject({
			id: "F001-T01",
			phase: "test",
		});
		expect(feature()?.lastSession).toBe("other-session");
	});

	describe("after the reviewer's pass", () => {
		const config = () => readProjectConfig(root);

		function passReview() {
			toImplement();
			mkdirSync(join(root, "src"));
			writeFileSync(join(root, "src", "login.ts"), "export const login = 1;\n");
			commitAll(root);
			startNextTask(root, "session-2");
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.phase = "done";
				state.task.reviewStatus = "approved";
				state.task.reviewAttempts = 1;
				state.task.reviewFingerprint = "0".repeat(64);
				state.task.reviewedProduct = productSnapshot(root, state.task);
			});
		}

		test("C8: REQ-1 invalidated reviews require a fresh implementer run", async () => {
			passReview();
			const path = stateFilePath(root);
			writeFileSync(join(root, "src/login.ts"), "export const login = 2;\n");
			for (const phase of ["done", "review"] as const) {
				updateState(path, (state) => {
					if (!state.task) throw new Error("Expected an active task");
					state.task.phase = phase;
					state.task.codeVerifiedBy = {
						agentId: "impl",
						agentType: "implementer",
						model: "haiku",
						at: new Date().toISOString(),
					};
					if (phase === "review") {
						state.task.reviewFingerprint = "0".repeat(64);
						state.task.reviewerRuns = { reviewer: true };
					}
				});
				if (phase === "done") await featureTaskStop(root, "s2", config());
				else
					handleSubagentStop(
						{
							cli: "claude",
							cwd: root,
							sessionId: "s2",
							kind: "subagent-stop",
							agentId: "reviewer",
							agentType: "reviewer",
							stopHookActive: false,
							lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
						},
						root,
					);
				const task = readState(path).task;
				expect(task?.phase).toBe("code");
				expect(task?.codeVerifiedBy).toBeUndefined();
			}
		});

		test("C11: REQ-1 TC-1 Stop reminds once per changed Test Plan outcome", async () => {
			passReview();
			updateState(stateFilePath(root), (state) => {
				if (!state.feature) throw new Error("Expected a feature");
				state.feature.tasks = parsePlan(
					layeredLoginPlan,
					["REQ-1"],
					true,
				).tasks.map((task) => ({ ...task, done: false }));
			});
			const stop = (explicit = false) =>
				featureTaskStop(root, "s2", config(), explicit);
			for (const outcome of ["deny access", "redirect"]) {
				writeFileSync(
					doc("plan"),
					layeredLoginPlan.replace("| create session |", `| ${outcome} |`),
				);
				expect(await stop()).toMatchObject({
					reason: expect.stringContaining("approved test cases changed"),
				});
				expect(await stop()).toEqual({ type: "allow" });
				expect((await stop(true))?.type).toBe("continue");
			}
		});

		test("a review awaiting its checklist can reopen TEST", () => {
			passReview();
			expect(reopenTest(root, "the requirement needs another test").phase).toBe(
				"test",
			);
			expect(feature()?.tasks?.[0]?.done).toBe(false);
		});

		test("a new test command invalidates a review before finishing its checklist", async () => {
			toImplement();
			commitAll(root);
			startNextTask(root, "session-2");
			const stop = {
				cli: "claude",
				sessionId: "session-2",
				cwd: root,
				kind: "stop",
				stopHookActive: false,
			} as const;
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.phase = "refactor";
				state.task.refactorFinished = true;
			});
			await verifyStop(stop, root);
			expect(readState(stateFilePath(root)).task?.phase).toBe("review");
			const reviewer = { ...stop, agentId: "reviewer", agentType: "reviewer" };
			handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
			handleSubagentStop(
				{
					...reviewer,
					kind: "subagent-stop",
					lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
				},
				root,
			);
			expect(readState(stateFilePath(root)).task?.phase).toBe("done");
			writeFileSync(
				join(root, "trume/project.yaml"),
				'commands:\n  test: node -e "process.exit(1)"\n',
			);
			writeFileSync(
				doc("plan"),
				planText.replace("[ ] write login", "[x] write login"),
			);
			await featureTaskStop(root, "session-2", config());
			expect(feature()?.tasks?.[0]?.done).toBe(false);
			expect(readState(stateFilePath(root)).task?.phase).toBe("code");
		});

		test("a reviewed task lands with its checklist and survives a backlog pause", async () => {
			passReview();
			const file = "test/login.test.ts";
			mkdirSync(join(root, "test"));
			writeFileSync(join(root, file), "// REQ-1\n");
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.testReqs = { [file]: ["REQ-1"] };
				state.task.lockedTests = { [file]: hashFile(join(root, file)) };
				state.task.reviewedProduct = productSnapshot(root, state.task);
			});
			writeFileSync(
				doc("plan"),
				planText.replace("- [ ] write login", "- [x] write login"),
			);
			writeFileSync(join(root, "trume", "T01-review.md"), "VERDICT: pass\n");
			const handoff = await featureTaskStop(root, "session-2", config());
			expect(handoff?.type).toBe("continue");
			if (handoff?.type === "continue")
				expect(handoff.reason).toContain("trume next");
			expect(feature()?.tasks?.[0]?.done).toBe(true);
			const reviewedTask = readState(stateFilePath(root)).task;
			if (!reviewedTask) throw new Error("Expected the reviewed task");
			const backlog = join(root, inputBacklog);
			mkdirSync(dirname(backlog), { recursive: true });
			writeFileSync(backlog, "- [ ] F001 Login\n");
			const override = setOverride(root, "lock", { ms: 3_600_000 }, "cli");
			writeFileSync(join(root, file), "// REQ-1 edited while unlocked\n");
			expect(closeWork(root)).toContain("paused feature F001");
			const paused = readState(stateFilePath(root));
			expect(paused.task).toBeUndefined();
			expect(paused.overrides?.lock).toEqual(override);
			userCommand(root, "next", [], "session-3")?.();
			expect(feature()).toMatchObject({
				id: "F001",
				phase: "implement",
				tasks: [
					{ id: "T01", done: true },
					{ id: "T02", done: false },
				],
				testReqs: { [file]: ["REQ-1"] },
			});
			expect(readState(stateFilePath(root)).task).toMatchObject({
				...reviewedTask,
				lockedTests: { [file]: hashFile(join(root, file)) },
			});
			expect(userCommand(root, "next", [], "session-3")?.()).toContain("T02");
		});

		test.each([
			["an edited file", "src/login.ts", "single", "Stop again"],
			["a new file", "src/session.ts", "multi", "Call subagent implementer"],
		] as const)(
			"%s sends the task back to CODE",
			async (_, file, execution, next) => {
				passReview();
				writeFileSync(join(root, file), "export const changed = 1;\n");
				expect(
					await featureTaskStop(root, "session-2", { ...config(), execution }),
				).toMatchObject({
					type: "continue",
					reason: expect.stringMatching(
						new RegExp(`code changed afterwards.*\\nNext: ${next}`),
					),
				});
				const task = readState(stateFilePath(root)).task;
				expect(task).toMatchObject({
					id: "F001-T01",
					phase: "code",
					reviewStatus: "pending",
					reviewAttempts: 0,
					reviewRejectedReason: "the code changed after the review passed",
				});
				expect(task?.reviewedProduct).toBeUndefined();
				expect(task?.reviewFingerprint).toBeUndefined();
				expect(feature()?.tasks?.[0]?.done).toBe(false);
			},
		);
	});

	test("a finished task needs its checklist, then tells the agent to advance", async () => {
		toImplement();
		startNextTask(root, "session-2");
		mkdirSync(join(root, "test"));
		const relative = "test/login.test.ts";
		const file = join(root, relative);
		const reviewed = "// REQ-1\n";
		writeFileSync(file, reviewed);
		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "done";
			state.task.reviewStatus = "approved";
			state.task.lockedTests = { [relative]: hashFile(file) };
		});
		const config = readProjectConfig(root);
		expect(startNextTask(root, "session-3")).toContain(
			"finish the reviewed task checklist",
		);
		writeFileSync(file, "// changed after review\n");
		expect(await featureTaskStop(root, "session-2", config)).toMatchObject({
			reason: expect.stringContaining("locked test files changed afterwards"),
		});
		writeFileSync(file, reviewed);
		const unticked = await featureTaskStop(root, "session-2", config);
		expect(unticked?.type).toBe("continue");
		if (unticked?.type === "continue")
			expect(unticked.reason).toContain("write login");
		expect(await featureTaskStop(root, "session-2", config)).toEqual({
			type: "allow",
		});
		// An explicit trume next repeats the checklist problem after relocking.
		const duration = { ms: 3_600_000 };
		setOverride(root, "lock", duration, "cli");
		writeFileSync(file, "// REQ-1 edited while unlocked\n");
		expect(await runCli(root, ["next"])).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("write login"),
		});

		writeFileSync(file, "// REQ-1 edited again before expiry\n");
		setOverride(root, "lock", duration, "cli", Date.now() - 7_200_000);
		writeFileSync(
			doc("plan"),
			planText.replace("- [ ] write login", "- [x] write login"),
		);
		const handoff = await runCli(root, ["next"]);
		expect(handoff.code).toBe(0);
		expect(handoff.stdout).toContain("task T01 is done");
		expect(handoff.stdout).toContain("trume next");
		const finished = readState(stateFilePath(root));
		expect(finished.overrides?.lock).toBeUndefined();
		expect(finished.task?.lockedTests).toEqual({ [relative]: hashFile(file) });
		expect(finished.feature?.tasks?.[0]?.done).toBe(true);
		const session = finished.feature?.lastSession ?? "";
		expect(startNextTask(root, session)).toBeUndefined();
		expect(startNextTask(root, session, true)).toContain("T02");
	});

	test("closing a task carries its tests to tasks parked in CODE and TEST", async () => {
		const plan = planText.replace("- Depends: T01\n", "");
		toImplement(
			`${plan}\n### T03 Retry\n- REQ: REQ-3\n- Files: src/retry.ts\n- [x] Edge REQ-3 [Timing] retry => reuse session\n- [x] retry\n`,
			"- REQ-3: Retry a session.\n",
		);
		const statePath = stateFilePath(root);
		const parkCode = () =>
			updateState(statePath, (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.phase = "blocked";
				state.task.blockedFrom = "code";
				state.task.reviewStatus = "failed";
				state.task.reviewAttempts = 2;
			});
		const first = "test/login.test.ts";
		const draft = "test/errors.test.ts";
		const completed = "test/retry.test.ts";
		mkdirSync(join(root, "test"));
		expect(startNextTask(root, "s2")).toContain("starting task T01");
		writeFileSync(join(root, first), "// REQ-1\n");
		const firstHash = hashFile(join(root, first));
		updateState(statePath, (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.lockedTests = { [first]: firstHash };
		});
		parkCode();
		expect(startNextTask(root, "s3")).toContain("starting task T02");
		writeFileSync(join(root, draft), "// REQ-2\n");
		const draftHash = hashFile(join(root, draft));
		updateState(statePath, (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "blocked";
			state.task.blockedFrom = "test";
		});
		expect(resume(root, "T01")).toContain("back at step code");
		parkCode();
		expect(startNextTask(root, "s4")).toContain("starting task T03");
		writeFileSync(join(root, completed), "// REQ-3\n");
		const completedHash = hashFile(join(root, completed));
		updateState(statePath, (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "done";
			state.task.lockedTests = {
				[first]: firstHash,
				[draft]: draftHash,
				[completed]: completedHash,
			};
		});

		expect(
			await featureTaskStop(root, "s4", readProjectConfig(root)),
		).toMatchObject({
			reason: expect.stringContaining("task T03 is done"),
		});
		const [code, test] = (feature()?.tasks ?? []).map(
			(task) => task.blockedTask,
		);
		expect({
			locks: code?.lockedTests,
			inherited: code?.baseTestSnapshots,
			baseline: test?.baseTestSnapshots,
			requirements: test?.baseTestReqs,
		}).toEqual({
			locks: {
				[first]: firstHash,
				[completed]: completedHash,
			},
			inherited: { [completed]: completedHash },
			baseline: { [first]: firstHash, [completed]: completedHash },
			requirements: { [first]: { "REQ-1": 1 }, [completed]: { "REQ-3": 1 } },
		});
	});

	const blockReview = (locked: Record<string, string> = {}) =>
		updateState(stateFilePath(root), ({ task }) => {
			if (!task) throw new Error("Expected an active task");
			Object.assign(task, {
				phase: "blocked",
				blockedFrom: "code",
				reviewStatus: "failed",
				reviewAttempts: 2,
				lockedTests: { ...task.baseTestSnapshots, ...locked },
			});
		});

	test("REQ-2 a task edits older tests while another one is parked, but not the parked task's own", async () => {
		toImplement(planText.replace("- Depends: T01\n", ""));
		const [older, own] = ["test/old.test.ts", "test/login.test.ts"];
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, older), "// older\n");
		startNextTask(root, "s2");
		writeFileSync(join(root, own), "// REQ-1\n");
		blockReview({ [own]: hashFile(join(root, own)) });
		expect(startNextTask(root, "s3")).toContain("starting task T02");
		const write = async (file: string) =>
			(
				await runCli(
					root,
					["hook", "claude"],
					JSON.stringify({
						session_id: "s3",
						transcript_path: join(root, "session.jsonl"),
						cwd: root,
						permission_mode: "default",
						hook_event_name: "PreToolUse",
						tool_name: "Write",
						tool_use_id: "toolu_write",
						tool_input: { file_path: join(root, file), content: "// REQ-1\n" },
					}),
				)
			).stdout;
		expect(await write(older)).not.toContain("deny");
		expect(await write(own)).toContain("Locked test files");
		// A command the guard cannot read changed it: Stop asks for the locked
		// version and the guard lets it be put back.
		writeFileSync(join(root, own), "// weakened\n");
		expect(
			await verifyStop(
				{
					kind: "stop",
					cli: "claude",
					cwd: root,
					sessionId: "s3",
					stopHookActive: false,
				},
				root,
			),
		).toMatchObject({
			reason: expect.stringContaining("Restore the locked version"),
		});
		expect(await write(own)).not.toContain("deny");
	});

	test("REQ-2 a spec edited between tasks is reviewed before the next one", () => {
		toImplement();
		writeFileSync(doc("spec"), readFileSync(doc("spec"), "utf8") + revisionRow);
		expect(startNextTask(root, "s2")).toContain("have changed since approval");
		expect(readState(stateFilePath(root)).task).toBeUndefined();
		approveDoc(root, "F001", "spec");
		expect(startNextTask(root, "s2")).toContain("starting task T01");
	});

	test("REQ-2 trume next leaves a blocked task for one that the user adds to the plan", () => {
		toImplement();
		const plan = readFileSync(doc("plan"), "utf8");
		startTask(root, { id: "F001-T02", reqs: ["REQ-2"] });
		blockReview();
		updateState(stateFilePath(root), ({ feature }) => {
			if (!feature?.tasks?.[0]) throw new Error("Expected tasks");
			feature.tasks[0].done = true;
			feature.approvals = { ...feature.approvals, plan: sha256(plan) };
		});
		writeFileSync(
			doc("plan"),
			`${plan}\n### T03: Audit\n- REQ: REQ-2\n- Files: src/audit.ts\n- [ ] Log it\n`,
		);
		expect(startNextTask(root, "s2")).toContain("back at PLAN");
		// The new plan needs approval before the blocked task goes on.
		expect(resume(root)).toContain("T02 can go on once F001 is back");
		const state = readState(stateFilePath(root));
		expect(state.task).toBeUndefined();
		expect(state.feature?.tasks?.[1]?.blockedTask?.id).toBe("F001-T02");
	});

	test.each(["active", "parked"] as const)(
		"resuming a feature refreshes the baseline of a %s TEST task",
		(location) => {
			const backlog = join(root, inputBacklog);
			mkdirSync(dirname(backlog), { recursive: true });
			writeFileSync(backlog, "- [ ] F001 Login\n");
			toImplement();
			const edited = "test/edited.test.ts";
			const removed = "test/removed.test.ts";
			const draft = "test/draft.test.ts";
			const added = "test/new.test.ts";
			const other = "test/other.test.ts";
			const writeTest = (file: string, text: string) =>
				writeFileSync(join(root, file), text);
			mkdirSync(join(root, "test"));
			writeTest(edited, "// REQ-2\n");
			writeTest(removed, "// REQ-3\n");
			writeTest(draft, "// REQ-4\n");
			const originalDraft = hashFile(join(root, draft));
			expect(startNextTask(root, "s2")).toContain("starting task T01");
			writeTest(draft, "// REQ-4 and REQ-1\n");
			writeTest(added, "// REQ-1\n");
			if (location === "parked") {
				updateState(stateFilePath(root), (state) => {
					const planTask = state.feature?.tasks?.[0];
					if (!planTask || !state.task)
						throw new Error("Expected an active task");
					planTask.blockedTask = {
						...state.task,
						phase: "blocked",
						blockedFrom: "test",
					};
					delete state.task;
				});
			}
			expect(closeWork(root)).toContain("paused feature F001");
			writeTest(edited, "// REQ-5\n");
			rmSync(join(root, removed));
			writeTest(other, "// REQ-6\n");

			expect(startBacklogFeature(root)?.id).toBe("F001");
			if (location === "parked") resume(root, "F001-T01");
			const { task } = readState(stateFilePath(root));
			expect(task).toMatchObject({
				id: "F001-T01",
				phase: "test",
			});
			expect(task?.baseTestSnapshots).toEqual({
				[edited]: hashFile(join(root, edited)),
				[draft]: originalDraft,
				[other]: hashFile(join(root, other)),
			});
			expect(task?.baseTestReqs).toEqual({
				[edited]: { "REQ-5": 1 },
				[draft]: { "REQ-4": 1 },
				[other]: { "REQ-6": 1 },
			});
		},
	);

	test.each([
		["active", "code"],
		["parked", "code"],
		["active", "test"],
	] as const)(
		"REQ-1 resuming a feature leaves other committed work out of its %s %s task",
		(location, phase) => {
			const backlog = join(root, inputBacklog);
			mkdirSync(dirname(backlog), { recursive: true });
			writeFileSync(backlog, "- [ ] F001 Login\n");
			toImplement();
			const write = (file: string, text: string) => {
				mkdirSync(dirname(join(root, file)), { recursive: true });
				writeFileSync(join(root, file), text);
			};
			const [added, broken, own, removed, shared] = [
				"test/added.test.ts",
				"test/broken.test.ts",
				"test/own.test.ts",
				"test/removed.test.ts",
				"test/shared.test.ts",
			] as const;
			for (const file of [broken, removed, shared]) write(file, "// REQ-2\n");
			commitAll(root);
			expect(startNextTask(root, "s2")).toContain("starting task T01");
			write(own, "// REQ-1\n");
			updateState(stateFilePath(root), (state) => {
				const planTask = state.feature?.tasks?.[0];
				if (!planTask || !state.task)
					throw new Error("Expected an active task");
				if (phase === "test") return;
				state.task.phase = "code";
				state.task.lockedTests = {
					...state.task.baseTestSnapshots,
					[own]: hashFile(join(root, own)),
				};
				if (location === "active") return;
				planTask.blockedTask = {
					...state.task,
					phase: "blocked",
					blockedFrom: "code",
				};
				delete state.task;
			});
			commitAll(root);
			write(broken, "// weakened before the pause\n");
			expect(closeWork(root)).toContain("paused feature F001");
			for (const file of [added, own, shared]) write(file, "// REQ-3\n");
			write("src/other.ts", "export {};\n");
			rmSync(join(root, removed));
			commitAll(root);
			write(added, "// not committed\n");

			expect(startBacklogFeature(root)?.id).toBe("F001");
			if (location === "parked") resume(root, "F001-T01");
			const { task } = readState(stateFilePath(root));
			if (!task) throw new Error("Expected the resumed task");
			expect(task.phase).toBe(phase);
			expect(verifyLockedTestHashes(root, task.lockedTests)).toEqual(
				phase === "code" ? [added, broken, own] : [],
			);
			expect(
				filesOutsideScope(root, task, readProjectConfig(root).paths),
			).toEqual([]);
		},
	);

	test("parks a twice-rejected task and advances independent work", async () => {
		toImplement(planText.replace("- Depends: T01\n", ""));
		startNextTask(root, "s2");
		const file = "test/parked.test.ts";
		const testFile = join(root, file);
		mkdirSync(dirname(testFile), { recursive: true });
		writeFileSync(testFile, "// REQ-1\n");
		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "blocked";
			state.task.reviewStatus = "failed";
			state.task.reviewAttempts = 2;
			state.task.lastReviewFile = "trume/T01-review-2.md";
			state.task.lockedTests = { [file]: hashFile(testFile) };
		});
		const config = readProjectConfig(root);
		expect(await featureTaskStop(root, "s2", config)).toMatchObject({
			reason: expect.stringContaining("two failed reviews blocked F001-T01"),
		});
		expect(await featureTaskStop(root, "s2", config)).toEqual({
			type: "allow",
		});
		const setFeature = featureState.setFeature;
		const save = spyOn(featureState, "setFeature").mockImplementationOnce(
			(...args) => {
				updateState(stateFilePath(root), (state) => {
					if (state.task) state.task.phase = "code";
				});
				return setFeature(...args);
			},
		);
		try {
			expect(() => startNextTask(root, "s3")).toThrow(
				"The blocked task changed",
			);
		} finally {
			save.mockRestore();
		}
		updateState(stateFilePath(root), (state) => {
			if (state.task) state.task.phase = "blocked";
		});
		setOverride(root, "lock", "task", "cli");
		writeFileSync(testFile, "// REQ-1 updated while unlocked\n");
		expect(startNextTask(root, "s3")).toContain("starting task T02");
		const state = readState(stateFilePath(root));
		expect(state.feature?.tasks?.[0]?.blockedTask?.id).toBe("F001-T01");
		expect(state.task?.id).toBe("F001-T02");
		if (!state.feature) throw new Error("Expected a feature");
		const withoutRunner = {
			...config,
			commands: { timeout: 300 },
		};
		const changed = `Locked tests changed: ${file}`;
		const accepted = await evaluationProblems(
			root,
			state.feature,
			withoutRunner,
		);
		expect(accepted.problems).not.toContain(changed);
		const audit = readFileSync(join(root, ".trume/audit.jsonl"), "utf8")
			.trimEnd()
			.split("\n");
		expect(audit.map((line) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({
				action: "override-expired",
				targets: ["lock"],
			}),
		);
		writeFileSync(testFile, "// Edited after relocking\n");
		const evaluation = await evaluationProblems(
			root,
			state.feature,
			withoutRunner,
		);
		expect(evaluation.problems).toContain(changed);
		const backlog = join(root, inputBacklog);
		mkdirSync(dirname(backlog), { recursive: true });
		writeFileSync(backlog, "- [ ] F001 Login\n");
		setOverride(root, "lock", "task", "cli");
		expect(closeWork(root)).toContain("paused feature F001");
		const paused = readState(join(root, ".trume", "paused-F001.json"));
		expect(paused.feature?.tasks?.[0]?.blockedTask?.lockedTests).toEqual({
			[file]: hashFile(testFile),
		});
		expect(readState(stateFilePath(root)).overrides?.lock).toBeUndefined();
	});

	test("a competing feature update wins when a task finishes", async () => {
		toImplement();
		startNextTask(root, "s2");
		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.phase = "done";
		});
		writeFileSync(doc("plan"), planText.replaceAll("- [ ]", "- [x]"));
		const setFeature = featureState.setFeature;
		const save = spyOn(featureState, "setFeature").mockImplementation(
			(...args) => {
				updateState(stateFilePath(root), (state) => {
					if (state.feature) state.feature.lastSession = "other";
				});
				return setFeature(...args);
			},
		);
		try {
			const config = readProjectConfig(root);
			expect(await featureTaskStop(root, "s2", config)).toBeUndefined();
			expect(save).toHaveBeenCalledTimes(1);
			expect(feature()?.lastSession).toBe("other");
			expect(feature()?.tasks?.[0]?.done).toBe(false);
		} finally {
			save.mockRestore();
		}
	});

	test("legacy evaluation finds requirement tests across the repository", async () => {
		toImplement();
		writeFileSync(
			join(root, "trume", "project.yaml"),
			'commands:\n  test: node -e "process.exit(0)"\n',
		);
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, "test/prior-task.test.ts"), "// REQ-1 REQ-99\n");
		writeFileSync(join(root, "test/another.test.ts"), "// REQ-2\n");
		mkdirSync(dirname(join(root, sourceMap)), { recursive: true });
		writeFileSync(join(root, inputBacklog), "- F001 Login\n");
		writeFileSync(
			join(root, sourceMap),
			"| SRC-1 | brief.md | Login | F001 | |\n" +
				"| SRC-2 | brief.md | Billing | Out of scope | Separate feature |\n",
		);
		const spec = readFileSync(doc("spec"), "utf8");
		const currentSpec = feature();
		if (!currentSpec) throw new Error("Expected a feature");
		expect(missingSourceCitations(root, currentSpec, spec)).toEqual(["SRC-1"]);
		expect(
			missingSourceCitations(root, currentSpec, "## Sources\n- src-1\n"),
		).toEqual([]);
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected an active feature");
			delete state.feature.testReqs;
			state.feature.phase = "evaluate";
			for (const task of state.feature.tasks ?? []) task.done = true;
		});
		writeFileSync(doc("spec"), `${spec}${revisionRow}\n## Sources\n- SRC-1\n`);
		approveDoc(root, "F001", "spec");
		commitAll(root);
		const config = readProjectConfig(root);
		expect(await featureTaskStop(root, "s2", config)).toMatchObject({
			reason: expect.stringContaining("ship"),
		});
		const report = readFileSync(doc("evaluation"), "utf8");
		expect(report).toContain("| REQ-1 | test/prior-task.test.ts |");
		expect(report).toContain("- SRC-1 brief.md §Login");
		expect(report).toContain(
			"- SRC-2 brief.md §Billing (Out of scope — Separate feature)",
		);

		const current = feature();
		if (!current) throw new Error("Expected a feature");
		const excluded = "test/prior-task.test.ts";
		const scoped = { ...current, testReqs: { [excluded]: ["REQ-1"] } };
		const restricted = {
			...config,
			paths: { ...config.paths, ignore: [...config.paths.ignore, excluded] },
		};
		expect(
			featureMentionedReqs(root, scoped, restricted).mentioned.has("REQ-1"),
		).toBe(false);
		writeFileSync(doc("spec"), "# Changed after approval\n");
		const result = await evaluationProblems(root, current, {
			...config,
			commands: { timeout: 300 },
		});
		expect(result.problems).toEqual([
			"trume/project.yaml has no commands.test",
			expect.stringContaining("have changed since approval"),
		]);
		expect(report).toContain("| REQ-2 | test/another.test.ts |");
		expect(report).not.toContain("REQ-99");
	});

	test("B10 REQ-1 TC-1: editing only the expected outcome invalidates approval", async () => {
		toImplement();
		const current = feature();
		if (!current) throw new Error("Expected a feature");
		current.phase = "evaluate";
		current.layeredPlan = true;
		current.tasks = parsePlan(layeredLoginPlan, ["REQ-1"], true).tasks.map(
			(task) => ({ ...task, done: true }),
		);
		writeFileSync(
			doc("plan"),
			layeredLoginPlan.replace("| create session |", "| deny access |"),
		);
		const config = readProjectConfig(root);
		const result = await evaluationProblems(root, current, config);
		expect(result.problems).toContainEqual(
			expect.stringContaining("T01: approved test cases changed"),
		);
	});

	test("D6: REQ-1 TC-1 reopening keeps TC-2 evidence for the same requirement", async () => {
		const plan = planText.replace("- REQ: REQ-2", "- REQ: REQ-1, REQ-2");
		toImplement(plan);
		writeFileSync(doc("plan"), plan.replaceAll("- [ ]", "- [x]"));
		mkdirSync(join(root, "test"));
		for (const [id, file] of [
			["1", "test/login.test.js"],
			["2", "test/errors.test.js"],
		] as const) {
			startNextTask(root, `s${id}`);
			writeFileSync(join(root, file), `// REQ-1 TC-${id}\n`);
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected a task");
				state.task.phase = "done";
				state.task.testReqs = { [file]: ["REQ-1"] };
			});
			await featureTaskStop(root, `s${id}`, readProjectConfig(root));
		}
		const completed = feature();
		if (!completed) throw new Error("Expected a feature");
		for (const legacy of [false, true]) {
			if (legacy) {
				for (const task of completed.tasks ?? []) {
					delete task.testReqs;
					task.tests = [task.id === "T01" ? "TC-1" : "TC-2"];
				}
				featureState.setFeature(root, completed);
			}
			reopenTest(root, "fix login", "T01");
			expect(feature()?.testReqs).toEqual({ "test/errors.test.js": ["REQ-1"] });
		}
	});

	test("E7: REQ-1 TC-2 survives reopening TC-1 in a shared legacy file", () => {
		const plan = planText.replace("- REQ: REQ-2", "- REQ: REQ-1, REQ-2");
		toImplement(plan);
		const file = "test/shared.test.js";
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, file), "// REQ-1 TC-1 TC-2\n");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = "evaluate";
			state.feature.testReqs = { [file]: ["REQ-1"] };
			for (const task of state.feature.tasks ?? []) {
				task.done = true;
				task.tests = [task.id === "T01" ? "TC-1" : "TC-2"];
			}
		});
		reopenTest(root, "replace TC-1", "T01");
		expect(feature()?.testReqs).toEqual({ [file]: ["REQ-1"] });
	});

	test("D7: REQ-1 TC-1 an edited assertion can go red with unchanged IDs", async () => {
		toImplement();
		const file = "test/login.test.js";
		mkdirSync(join(root, "test"));
		const original =
			'// REQ-1 TC-1\nrequire("node:assert/strict").equal(2, 2);\n';
		writeFileSync(join(root, file), original);
		const path = stateFilePath(root);
		updateState(path, (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = "evaluate";
			state.feature.testReqs = { [file]: ["REQ-1"] };
			for (const task of state.feature.tasks ?? []) task.done = true;
		});
		reopenTest(root, "correct assertion", "T01");
		expect(feature()?.testReqs).toEqual({});
		writeFileSync(join(root, file), original.replace("2, 2", "2, 3"));
		await verifyStop(
			{
				kind: "stop",
				cli: "claude",
				cwd: root,
				sessionId: "s2",
				stopHookActive: false,
			},
			root,
		);
		expect(readState(path).task).toMatchObject({
			phase: "code",
			testReqs: { [file]: ["REQ-1"] },
		});
	});

	test("E8: REQ-2 reopening rejects file or dependency changes", () => {
		toImplement();
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = "evaluate";
			for (const task of state.feature.tasks ?? []) task.done = true;
		});
		for (const plan of [
			planText.replace("src/errors.ts", "src/session.ts"),
			planText.replace("- Depends: T01\n", ""),
		]) {
			writeFileSync(doc("plan"), plan);
			expect(() => reopenTest(root, "move errors", "T02")).toThrow("replan");
		}
		expect(feature()?.phase).toBe("evaluate");
	});

	test("REQ-1 other work does not take away the closed features to revise", () => {
		const close = (name: string) => {
			const opened = startFeature(root, name);
			for (const stage of ["spec", "plan"] as const) {
				const file = join(root, stagePath(opened, stage));
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, "# Doc\n");
			}
			updateState(stateFilePath(root), (state) => {
				if (state.feature) state.feature.phase = "closed";
			});
		};
		const revise = (...args: string[]) => userCommand(root, "revise", args)?.();
		expect(revise).toThrow("Revision requires a closed feature.");
		close("Login");
		startFix(root, "typo");
		expect(revise).toThrow("still open");
		closeWork(root);
		expect(revise()).toContain("reopened F001");
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.phase = "closed";
		});
		close("Export");
		expect(() => revise("F009")).toThrow("one of: F001");
		expect(revise("f001")).toContain("reopened F001");
		expect(feature()?.name).toBe("Login");
	});

	test.each(["listed", "unlisted"])(
		"REQ-1 a lost .trume: a %s feature goes on under its number",
		(kind) => {
			toImplement();
			if (kind === "listed") {
				mkdirSync(dirname(join(root, inputBacklog)), { recursive: true });
				writeFileSync(join(root, inputBacklog), "- F001 Login\n");
			}
			const report = join(root, stagePath(login, "implement"));
			mkdirSync(report, { recursive: true });
			writeFileSync(join(report, "T01-review.md"), "---\nverdict: pass\n---\n");
			rmSync(join(root, ".trume"), { recursive: true });
			if (kind === "unlisted")
				expect(userCommand(root, "next", [])?.()).toContain("F001 login");
			// T01 passed review; T02 is ticked but was never reviewed.
			toImplement(planText.replaceAll("- [ ]", "- [x]"));
			expect(feature()).toMatchObject({
				id: "F001",
				phase: "implement",
				tasks: [
					{ id: "T01", done: true },
					{ id: "T02", done: false },
				],
			});

			mkdirSync(dirname(doc("evaluation")), { recursive: true });
			writeFileSync(doc("evaluation"), "---\nverdict: pass\n---\n");
			rmSync(join(root, ".trume"), { recursive: true });
			expect(startFeature(root, "Login").id).toBe("F002");
			closeWork(root);
			// The closed feature can be revised from its documents.
			expect(userCommand(root, "revise", ["F001"])?.()).toContain(
				"reopened F001",
			);
			expect(feature()?.name.toLowerCase()).toBe("login");
			expect(feature()?.tasks?.map(({ id }) => id)).toEqual(["T01", "T02"]);
		},
	);

	test.each(["Sign in", undefined])(
		"REQ-1 a lost .trume: a renamed feature goes on from its old documents (%s)",
		(name) => {
			toImplement();
			mkdirSync(dirname(join(root, inputBacklog)), { recursive: true });
			writeFileSync(join(root, inputBacklog), "- F001 Sign in\n");
			rmSync(join(root, ".trume"), { recursive: true });
			if (name) startFeature(root, name);
			else startBacklogFeature(root);
			expect(feature()).toMatchObject({ id: "F001", name: "Sign in" });
			expect(existsSync(doc("spec"))).toBe(true);
			expect(existsSync(doc("spec").replace("login", "sign-in"))).toBe(false);
		},
	);

	test("REQ-2 tasks that the user adds or changes between tasks go back to PLAN for approval", async () => {
		toImplement();
		const plan = readFileSync(doc("plan"), "utf8");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature?.tasks?.[0]) throw new Error("Expected tasks");
			state.feature.tasks[0].done = true;
			state.task = {
				id: "F001-T01",
				phase: "done",
				reqs: ["REQ-1"],
				baseTestSnapshots: {},
				lockedTests: {},
			};
			state.feature.approvals = {
				...state.feature.approvals,
				plan: sha256(plan),
			};
		});
		const saved = feature();
		const stop = () =>
			featureTaskStop(root, "s2", readProjectConfig(root), false);
		// Ticking a finished task's checklist revises nothing.
		writeFileSync(doc("plan"), plan.replace("- [ ]", "- [x]"));
		await stop();
		expect(feature()?.phase).toBe("implement");
		const added = `${plan}\n### T03: Audit\n- REQ: REQ-2\n- Files: src/audit.ts\n- [ ] Log it\n`;
		for (const [phase, revised] of [
			["implement", plan.replace("src/errors.ts", "src/failures.ts")],
			["implement", added],
			["evaluate", added],
		] as const) {
			if (!saved) throw new Error("Expected a feature");
			featureState.setFeature(root, { ...saved, phase });
			writeFileSync(doc("plan"), revised);
			expect(await stop()).toMatchObject({
				reason: expect.stringContaining("back at PLAN"),
			});
			expect(feature()).toMatchObject({ phase: "plan" });
			expect(feature()?.approvals?.plan).toBeUndefined();
		}
		if (!saved) throw new Error("Expected a feature");
		// An open worktree still runs on the approved plan.
		featureState.setFeature(root, saved);
		const project = join(root, "trume", "project.yaml");
		const single = readFileSync(project, "utf8");
		writeFileSync(project, `${single}execution: multi\n`);
		updateLocks(root, (locks) => {
			locks.T02 = {
				files: ["src/errors.ts"],
				worktree: join(root, "../t02"),
				branch: "trume/F001-T02",
			};
		});
		expect(startNextTask(root, "s2")).toContain("needs the user's approval");
		expect(feature()?.phase).toBe("implement");
		updateLocks(root, (locks) => {
			delete locks.T02;
		});
		writeFileSync(project, single);
		// Evaluate cannot approve a spec with a REQ that has no tests yet.
		featureState.setFeature(root, { ...saved, phase: "evaluate" });
		writeFileSync(
			doc("spec"),
			readFileSync(doc("spec"), "utf8").replace("Show an error", "Show a code"),
		);
		expect(startNextTask(root, "s2")).toContain("back at SPEC");
		expect(feature()?.phase).toBe("spec");
	});

	test("REQ-1 a finished task keeps the Files that its plan ended with", async () => {
		toImplement();
		updateState(stateFilePath(root), (state) => {
			state.task = {
				id: "F001-T01",
				phase: "done",
				reqs: ["REQ-1"],
				baseTestSnapshots: {},
				lockedTests: {},
			};
		});
		writeFileSync(
			doc("plan"),
			planText
				.replace("src/login.ts", "src/login.ts, src/helper.ts")
				.replace("- [ ] write login", "- [x] write login\n- [x] add helper"),
		);
		await featureTaskStop(root, "s2", readProjectConfig(root), false);
		expect(feature()?.tasks?.[0]).toMatchObject({
			done: true,
			files: ["src/login.ts", "src/helper.ts"],
			checkItems: expect.arrayContaining(["add helper"]),
		});
	});

	test("D8: REQ-1 TC-1 reopening adopts the revised outcome and checklist", () => {
		toImplement();
		const plan = layeredLoginPlan
			.replace(
				"\n\n## Tasks",
				"\n| TC-2 | REQ-2 | Login | invalid login | error | T01 |\n\n## Tasks",
			)
			.replace("- REQ: REQ-1", "- REQ: REQ-1, REQ-2")
			.replace("- Tests: TC-1", "- Tests: TC-1, TC-2")
			.concat("- [ ] Edge REQ-2 [Input] invalid login => show error\n");
		const tasks = (text: string) =>
			parsePlan(text, ["REQ-1", "REQ-2"], true).tasks;
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = "evaluate";
			state.feature.layeredPlan = true;
			state.feature.tasks = tasks(plan).map((task) => ({
				...task,
				done: true,
			}));
		});
		const revised = plan.replaceAll("create session", "deny access");
		writeFileSync(doc("plan"), revised);
		reopenTest(root, "correct the expected outcome", "T01");
		expect(feature()?.tasks).toMatchObject(
			tasks(revised).map((task) => ({ ...task, done: false })),
		);
	});

	test("C6: REQ-1 Evaluate reopens only the named task for fresh TEST evidence", async () => {
		toImplement();
		const path = stateFilePath(root);
		const args = ["task", "reopen-test", "T01", "--reason", "move login test"];
		expect((await runCli(root, args)).code).toBe(2);
		const config = join(root, "trume/project.yaml");
		const original = readFileSync(config, "utf8");
		for (const execution of ["single", "multi"]) {
			writeFileSync(config, `${original}execution: ${execution}\n`);
			updateState(path, (state) => {
				if (!state.feature) throw new Error("Expected a feature");
				state.feature.phase = "evaluate";
				for (const task of state.feature.tasks ?? []) task.done = true;
				state.feature.testReqs = {
					"test/login.test.js": ["REQ-1"],
					"test/shared.test.js": ["REQ-1", "REQ-2"],
				};
				if (execution === "single")
					state.task = {
						id: "F001-T02",
						phase: "done",
						reqs: ["REQ-2"],
						baseTestSnapshots: {},
						lockedTests: {},
					};
				else delete state.task;
			});
			expect(
				guard(
					{
						cli: "codex",
						kind: "tool-pre",
						cwd: root,
						sessionId: "s2",
						tool: {
							kind: "shell",
							name: "exec_command",
							input: { command: 'trume task reopen-test T01 --reason "move"' },
							writes: [],
						},
					},
					root,
					{ state: readState(path) },
				).type,
			).toBe("block");
			expect((await runCli(root, args)).code).toBe(0);
			expect(feature()?.phase).toBe("implement");
			expect(feature()?.tasks?.map((task) => task.done)).toEqual([false, true]);
			expect(feature()?.testReqs).toEqual({ "test/shared.test.js": ["REQ-2"] });
			if (execution === "single") {
				expect(readState(path).task).toMatchObject({
					id: "F001-T01",
					phase: "test",
					lockedTests: {},
				});
			} else {
				expect(readState(path).task).toBeUndefined();
				const next = await runCli(root, ["next"]);
				expect(next.stdout).toContain("T01");
				expect(next.stdout).toContain("task worktree");
			}
		}
	}, 30_000);

	test("B5 REQ-1 TC-1: Evaluate rejects an unlocked replacement file", async () => {
		toImplement();
		const current = feature();
		if (!current) throw new Error("Expected a feature");
		current.phase = "evaluate";
		current.layeredPlan = true;
		current.testReqs = { "test/login.test.js": ["REQ-1"] };
		writeFileSync(doc("plan"), layeredLoginPlan);
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, "test/replacement.test.js"), "// REQ-1 TC-1\n");
		const config = readProjectConfig(root);
		const result = await evaluationProblems(root, current, config);
		expect(result.requirements.get("REQ-1")).toEqual([]);
		expect(result.problems).toContain(
			"TC-1 is not mentioned by this feature's locked tests for REQ-1",
		);
	});

	test("REQ-1 R5-01: a paused feature keeps its ID without documents", () => {
		startFeature(root, "Login");
		expect(closeWork(root)).toContain("paused feature F001");
		rmSync(doc("research"));
		expect(startFeature(root, "Search").id).toBe("F002");
	});

	test("Bug 15: TEST checks TC-1 for REQ-1 before locking separate TC files", async () => {
		toImplement();
		const plan = layeredLoginPlan.replace(
			"\n\n## Tasks",
			"\n| TC-2 | REQ-2 | Login | invalid login | error | T02 |\n\n## Tasks",
		);
		writeFileSync(doc("plan"), plan);
		const path = stateFilePath(root);
		updateState(path, (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.layeredPlan = true;
			for (const task of state.feature.tasks ?? [])
				task.tests = [task.id === "T01" ? "TC-1" : "TC-2"];
		});
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, "test/old.test.js"), "// REQ-2 TC-2\n");
		commitAll(root);
		expect(startNextTask(root, "s2")).toContain("TC-1");
		const opened = readState(path);
		expect(taskContextLine(opened.task, { feature: opened.feature })).toContain(
			"TC-1",
		);
		const stop = {
			kind: "stop",
			cli: "claude",
			cwd: root,
			sessionId: "s2",
			stopHookActive: false,
		} as const;
		const login = join(root, "test/login.test.js");
		writeFileSync(
			login,
			'require("node:test")("REQ-1 TC-10", () => { if (!require("node:fs").existsSync("login.js")) throw Error("red"); });\n',
		);
		expect(await verifyStop(stop, root)).toMatchObject({
			reason: expect.stringContaining("TC-1 is not mentioned"),
		});
		expect(readState(path).task?.phase).toBe("test");
		writeFileSync(join(root, "test/session.test.js"), "// TC-1\n");
		expect(await verifyStop(stop, root)).toMatchObject({
			reason: expect.stringContaining("fail as expected"),
		});
		expect(readState(path).task?.testReqs).toEqual({
			"test/login.test.js": ["REQ-1"],
			"test/session.test.js": ["REQ-1"],
		});
		updateState(path, (state) => {
			if (!state.feature || !state.task) throw new Error("Expected a task");
			state.task.phase = "done";
			state.feature.phase = "evaluate";
			for (const task of state.feature.tasks ?? []) task.done = true;
		});
		writeFileSync(join(root, "login.js"), "export {};\n");
		const current = feature();
		if (!current) throw new Error("Expected a feature");
		const config = readProjectConfig(root);
		expect((await evaluationProblems(root, current, config)).problems).toEqual([
			"REQ-2 is not mentioned by this feature's tests",
			"TC-2 is not mentioned by this feature's locked tests for REQ-2",
		]);
	});

	test("shared test files count new references and in-place edits to this feature's tests", async () => {
		toImplement(
			planText
				.replace(
					"- REQ: REQ-2",
					"- REQ: REQ-2, REQ-3\n- [x] Edge REQ-3 [Timing] retry => log once",
				)
				.replace("- REQ: REQ-1", "- REQ: REQ-1, REQ-2"),
			"- REQ-3: Log an event.\n",
		);
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"commands:\n  test: node --test test/shared.test.js\n",
		);
		mkdirSync(join(root, "test"));
		const file = join(root, "test/shared.test.js");
		const previous = "// REQ-1 REQ-5\n";
		writeFileSync(file, previous);
		commitAll(root);
		startNextTask(root, "s2");
		writeFileSync(
			file,
			previous +
				'require("node:test")("REQ-2", () => { throw Error("red"); });\n',
		);
		const stop = {
			kind: "stop",
			cli: "claude",
			cwd: root,
			sessionId: "s2",
			stopHookActive: false,
		} as const;
		const missing = await verifyStop(stop, root);
		const reason = missing.type === "continue" ? missing.reason : "";
		expect(reason).toContain("requirement ids: REQ-1");
		expect(reason).not.toContain("REQ-5");

		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected an active task");
			state.task.reqs = ["REQ-2"];
		});
		expect(await verifyStop(stop, root)).toMatchObject({
			reason: expect.stringContaining("fail as expected"),
		});
		updateState(stateFilePath(root), (state) => {
			if (!state.task) throw new Error("Expected a task");
			state.task.phase = "done";
		});
		const config = readProjectConfig(root);
		writeFileSync(
			doc("plan"),
			readFileSync(doc("plan"), "utf8").replace(
				"- [ ] write login",
				"- [x] write login",
			),
		);
		expect(await featureTaskStop(root, "s2", config)).toMatchObject({
			reason: expect.stringContaining("task T01 is done"),
		});
		expect(feature()?.testReqs).toEqual({ "test/shared.test.js": ["REQ-2"] });
		expect(startNextTask(root, "s3")).toContain("starting task T02");
		const passing =
			previous + 'require("node:test")("REQ-2", () => {}); // REQ-3\n';
		writeFileSync(file, passing);
		const nextStop = { ...stop, sessionId: "s3" };
		expect(await verifyStop(nextStop, root)).toMatchObject({
			reason: expect.stringContaining("already pass"),
		});
		expect(readState(stateFilePath(root)).task?.phase).toBe("test");

		writeFileSync(file, passing.replace("=> {}", '=> { throw Error("red"); }'));
		expect(await verifyStop(nextStop, root)).toMatchObject({
			reason: expect.stringContaining("fail as expected"),
		});
		expect(readState(stateFilePath(root)).task?.phase).toBe("code");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature || !state.task) throw new Error("Expected a task");
			state.task.phase = "done";
			state.feature.phase = "evaluate";
		});
		await featureTaskStop(root, "s3", config);
		const report = readFileSync(doc("evaluation"), "utf8");
		expect(report).toContain("| REQ-1 | — |");
		expect(report).toContain("| REQ-2 | test/shared.test.js |");
		expect(report).toContain("| REQ-3 | test/shared.test.js |");
		expect(report).toContain("REQ-1 is not mentioned by this feature's tests");
		expect(report).not.toContain("REQ-5");
	});

	test("evaluation checks unknown and missing scoped REQ evidence", async () => {
		const contents = "// REQ-1 REQ-8 REQ-9 REQ-8";
		toImplement();
		writeFileSync(
			join(root, "trume", "project.yaml"),
			'commands:\n  test: node -e "process.exit(0)"\n',
		);
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, "test/older.test.ts"), "// REQ-2 REQ-99\n");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected an active feature");
			state.feature.testReqs = {
				"test/deleted.test.ts": ["REQ-2"],
				"test/older.test.ts": ["REQ-7"],
			};
		});
		commitAll(root);
		const config = readProjectConfig(root);

		for (const [session, relative, source] of [
			["s2", "test/login.test.ts", contents],
			["s3", "test/other.test.ts", "// REQ-1 (another test)"],
		] as const) {
			startNextTask(root, session);
			const file = join(root, relative);
			writeFileSync(file, source);
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.phase = "done";
				state.task.testReqs = {
					[relative]: [...new Set(source.match(/REQ-\d+/g))],
				};
				state.task.lockedTests = {
					...state.task.baseTestSnapshots,
					[relative]: hashFile(file),
				};
			});
			writeFileSync(doc("plan"), planText.replaceAll("- [ ]", "- [x]"));
			await featureTaskStop(root, session, config);
		}

		const report = readFileSync(doc("evaluation"), "utf8");
		expect(report).toContain("verdict: fail");
		expect(report).toContain("| REQ | Tests |");
		expect(report).toContain("| REQ-2 | — |");
		expect(report).toMatch(/\| REQ-1 \| .*login\.test\.ts.*other\.test\.ts/);
		expect(report).toContain("REQ-2 is not mentioned by this feature's tests");
		expect(report).not.toMatch(/(?:older|deleted)\.test\.ts|REQ-7|REQ-99/);
		const unknown = report.match(/^- .*REQ-[89].*$/gm) ?? [];
		expect(unknown).toEqual([
			expect.stringMatching(/REQ-8.*test\/login\.test\.ts/),
			expect.stringMatching(/REQ-9.*test\/login\.test\.ts/),
		]);
	});

	test("REQ-1 trume next says what the open work needs when no task can start", () => {
		const next = () => userCommand(root, "next", [], "s2")?.();
		expect(next()).toContain("no work is open");
		const project = join(root, "trume/project.yaml");
		const docs = readFileSync(project, "utf8");
		writeFileSync(project, docs.replace("docs", "inherit"));
		expect(next()).toContain("Inherit BASELINE");
		writeFileSync(project, docs);
		startFix(root, "typo");
		expect(next()).toContain("quick fix in progress");
		closeWork(root);
		toImplement();
		startNextTask(root, "s2");
		// A task worktree cannot open work, but it can go on with its own task.
		updateState(stateFilePath(root), (state) => {
			state.parent = { root, branch: "feat/x", task: "T01" };
		});
		expect(next()).toContain("is at step TEST");
		expect(statusReport(root)).toContain("is at step TEST");
	});

	test("REQ-1 a leftover worktree does not send the agent back at every Evaluate stop", async () => {
		toImplement();
		commitAll(root);
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected an active feature");
			state.feature.phase = "evaluate";
		});
		const worktree = join(root, "leftover");
		mkdirSync(worktree);
		writeFileSync(join(worktree, "notes.txt"), "keep me\n");
		updateLocks(root, (locks) => {
			locks.T01 = {
				files: [],
				worktree,
				branch: "trume/F001-T01",
				merged: true,
			};
		});
		const stop = () => featureTaskStop(root, "s2", readProjectConfig(root));
		expect(await stop()).toMatchObject({
			reason: expect.stringContaining(`left ${worktree}`),
		});
		expect(await stop()).toEqual({ type: "allow" });
	});

	test("approves spec revisions in Evaluate only when scoped requirements still match", () => {
		toImplement();
		mkdirSync(join(root, "test"));
		writeFileSync(join(root, "test/login.test.ts"), "// REQ-1\n");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected an active feature");
			state.feature.phase = "evaluate";
			state.feature.testReqs = { "test/login.test.ts": ["REQ-1"] };
		});
		const original = readFileSync(doc("spec"), "utf8");
		const withNewReq = `${original.replace(
			"- REQ-2: Show an error.",
			"- REQ-2: Show an error.\n- REQ-3: Logout.",
		)}| 2026-12-07 | Add REQ-3 | Scope change |\n`;
		writeFileSync(doc("spec"), withNewReq);
		expect(() => approveDoc(root, "F001", "spec")).toThrow(
			/REQ-3.*Give it a task in trume\/05-plans/,
		);

		writeFileSync(join(root, "test/login.test.ts"), "// REQ-1 REQ-2 REQ-99\n");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected an active feature");
			state.feature.testReqs = { "test/login.test.ts": ["REQ-1", "REQ-2"] };
		});
		const withoutReq = `${original.replace("- REQ-2: Show an error.\n", "")}| 2026-12-07 | Remove REQ-2 | Scope change |\n`;
		writeFileSync(doc("spec"), withoutReq);
		const approval = feature()?.approvals;
		expect(() => approveDoc(root, "F001", "spec")).toThrow(
			/REQ-2.*test\/login\.test\.ts.*Revert the edit, close F001, then run trume revise/,
		);
		expect(feature()?.approvals).toEqual(approval);

		const coveredOnly = `${original.replace(
			"- REQ-1: Create a session.",
			"- REQ-1: Create a user session.",
		)}| 2026-12-07 | Clarify REQ-1 | Wording |\n`;
		writeFileSync(doc("spec"), coveredOnly);
		expect(approveDoc(root, "F001", "spec")).toContain("approved");
	});

	test("a slower evaluation leaves the closed feature's passing report intact", async () => {
		toImplement();
		writeFileSync(
			join(root, "trume", "project.yaml"),
			'commands:\n  test: node -e "process.exit(0)"\n',
		);
		mkdirSync(join(root, "test"), { recursive: true });
		const config = readProjectConfig(root);
		for (const [session, relative, source] of [
			["s2", "test/login.test.ts", "// REQ-1\n"],
			["s3", "test/errors.test.ts", "// REQ-2\n"],
		] as const) {
			startNextTask(root, session);
			const file = join(root, relative);
			writeFileSync(file, source);
			updateState(stateFilePath(root), (state) => {
				if (!state.task) throw new Error("Expected an active task");
				state.task.phase = "done";
				state.task.testReqs = { [relative]: state.task.reqs };
				state.task.lockedTests = {
					...state.task.baseTestSnapshots,
					[relative]: hashFile(file),
				};
			});
			writeFileSync(doc("plan"), planText.replaceAll("- [ ]", "- [x]"));
			commitAll(root);
			const next = session === "s2" ? "trume next" : "ship";
			expect(await featureTaskStop(root, session, config)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining(next),
			});
		}
		expect(feature()?.phase).toBe("evaluate");
		const backlog = join(root, "trume/00-baseline/backlog.md");
		mkdirSync(dirname(backlog), { recursive: true });
		writeFileSync(
			backlog,
			"| ID | Feature | Status | Inputs |\n| --- | --- | --- | --- |\n| F001 | Login | open | SRC-1 |\n",
		);
		commitAll(root);
		const evaluation = readFileSync(doc("evaluation"), "utf8");
		setDeliveryRemote(root);
		delivery = mockPassingDelivery();
		// Not delivered yet: a fresh clone must not read it as closed.
		expect(evaluation).toContain("verdict: delivery pending");
		expect(evaluation).not.toMatch(/^verdict: pass$/m);
		writeFileSync(
			doc("evaluation"),
			evaluation
				.replace(
					"\n\n## Requirements",
					`${deliveryRow(headCommit(root))}\n## Requirements`,
				)
				.replace("## Tests", "## Tests\nTemporary note."),
		);
		// An edit after the recorded commit is not covered by its CI.
		writeFileSync(join(root, "test", "errors.test.ts"), "// REQ-2 later\n");
		const publish = runtimeState.writeAtomic;
		const publishedReports: string[] = [];
		const write = spyOn(runtimeState, "writeAtomic").mockImplementation(
			(path, content, createOnly) => {
				if (path === doc("evaluation")) publishedReports.push(String(content));
				publish(path, content, createOnly);
			},
		);
		try {
			expect(await featureTaskStop(root, "s3", config)).toMatchObject({
				reason: expect.stringContaining("does not hold the current code"),
			});
		} finally {
			write.mockRestore();
		}
		expect(publishedReports.length).toBeGreaterThan(0);
		for (const report of publishedReports) {
			expect(report).toContain("verdict: delivery pending");
		}
		writeFileSync(join(root, "test", "errors.test.ts"), "// REQ-2\n");
		const grill = readFileSync(doc("grill"), "utf8");
		writeFileSync(doc("grill"), `${grill}\nCorrected answer.\n`);
		expect(await featureTaskStop(root, "s3", config)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("supporting documents"),
		});
		expect(feature()?.phase).toBe("evaluate");
		writeFileSync(doc("grill"), grill);
		const evaluated = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const runEvaluation = evaluationProblems;
		const evaluate = spyOn(
			featureEvaluation,
			"evaluationProblems",
		).mockImplementationOnce(async (...args) => {
			const result = await runEvaluation(...args).finally(evaluated.resolve);
			await release.promise;
			return result;
		});
		const slower = featureTaskStop(root, "other-session", config);
		try {
			await evaluated.promise;
			expect(await featureTaskStop(root, "s3", config)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("is closed"),
			});
		} finally {
			release.resolve();
			evaluate.mockRestore();
			await slower;
		}
		expect(feature()?.phase).toBe("closed");
		expect(readFileSync(backlog, "utf8")).toContain("| F001 | Login | done |");
		const finalReport = readFileSync(doc("evaluation"), "utf8");
		expect(finalReport).toMatch(/^verdict: pass$/m);
		expect(finalReport).toContain("REQ-2");
		expect(finalReport.trimEnd()).toEndWith("Say what to build next.");
	});
});

describe("agent files for plan tasks", () => {});

describe("docs written with other headings", () => {
	test("an edited doc that misses required headings names them once", () => {
		startFeature(root, "Login");
		// Untouched template: nothing to say yet.
		expect(featureStop(root)).toEqual({ type: "allow" });
		writeFileSync(
			doc("research"),
			"## Background\nLogin is needed.\n\n## Findings\nNo auth yet.\n",
		);
		const result = featureStop(root);
		expect(result?.type).toBe("continue");
		if (result?.type === "continue") {
			expect(result.reason).toContain("## Context");
			expect(result.reason).toContain("## Options");
			expect(result.reason).not.toContain("## Findings");
		}
		expect(featureStop(root)).toEqual({ type: "allow" });
	});
});
