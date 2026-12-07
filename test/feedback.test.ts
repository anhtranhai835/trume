import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	appendFeedback,
	feedbackFile,
	readSkillLessons,
} from "../src/core/feedback.ts";
import { stateFilePath, writeAtomic } from "../src/core/state.ts";

let root: string;
const file = () => join(root, feedbackFile);
const lessons = () => join(root, ".trume", "skill-lessons.md");
const testLog = ".trume/last-test.log";
const lastLine = (path: string) =>
	readFileSync(path, "utf8").trimEnd().split("\n").at(-1);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-feedback-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	mkdirSync(join(root, ".trume"), { recursive: true });
	writeFileSync(join(root, testLog), "Test failed.\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function openFeature(id: string, phase = "evaluate") {
	writeAtomic(
		stateFilePath(root),
		`${JSON.stringify({
			attempts: {},
			feature: { id, name: "login", route: "feature", phase },
		})}\n`,
	);
}

test("appends a lesson line with time and open feature", () => {
	openFeature("F003");
	const report = ".trume/reviews/T02/review-1.md";
	mkdirSync(dirname(join(root, report)), { recursive: true });
	writeFileSync(join(root, report), "VERDICT: fail\n");
	appendFeedback(
		root,
		`skill:tdd | cue: red tests pass | lesson: run the suite first | evidence: ${report}`,
	);
	expect(lastLine(lessons())).toMatch(
		/^- \d{4}-\d{2}-\d{2}T[^ ]+Z skill:tdd feature:F003 \| cue: red tests pass \| lesson: run the suite first \| evidence: \.trume\/reviews\/T02\/review-1\.md$/,
	);
	const featureReport = "trume/06-implementation/F003-login/T02-review-2.md";
	mkdirSync(dirname(join(root, featureReport)), { recursive: true });
	writeFileSync(join(root, featureReport), "VERDICT: fail\n");
	appendFeedback(
		root,
		`skill:tdd | cue: a | lesson: b | evidence: ${featureReport}`,
	);
	expect(lastLine(lessons())).toContain(`evidence: ${featureReport}`);
	expect(existsSync(file())).toBe(false);
});

test("omits the feature once it is closed", () => {
	openFeature("F003", "closed");
	appendFeedback(root, `skill:tdd | cue: a | lesson: b | evidence: ${testLog}`);
	expect(lastLine(lessons())).not.toContain("feature:");
});

test("omits feature when none is open", () => {
	appendFeedback(root, `skill:tdd | cue: a | lesson: b | evidence: ${testLog}`);
	expect(lastLine(lessons())).toContain(" skill:tdd | cue: a");
	expect(lastLine(lessons())).not.toContain("feature:");
	writeFileSync(stateFilePath(root), "invalid JSON");
	appendFeedback(root, `skill:tdd | cue: a | lesson: b | evidence: ${testLog}`);
	expect(lastLine(lessons())).not.toContain("feature:");
	mkdirSync(file());
	expect(() => appendFeedback(root, "Plain note.")).toThrow(
		"must be a regular file",
	);
	rmSync(join(root, "trume"), { recursive: true });
	writeFileSync(join(root, "trume"), "old file");
	expect(() => appendFeedback(root, "Plain note.")).toThrow(
		"trume folder must be a directory",
	);
});

test("rejects unknown skill and missing fields", () => {
	appendFeedback(root, "First note.");
	const before = readFileSync(file(), "utf8");
	expect(() =>
		appendFeedback(root, "skill:nope | cue: a | lesson: b | evidence: c"),
	).toThrow();
	expect(() => appendFeedback(root, "skill:tdd | cue: a | lesson: b")).toThrow(
		"an existing project-relative path",
	);
	expect(readFileSync(file(), "utf8")).toBe(before);
});

test("rejects evidence outside the allowed verifier files without recording a lesson", () => {
	const reviews = join(root, ".trume", "reviews");
	mkdirSync(join(reviews, "directory.md"), { recursive: true });
	writeFileSync(join(root, "trume", "notes.md"), "A note.\n");
	symlinkSync(join(root, "trume"), join(reviews, "linked"), "junction");
	const allowed =
		/\.trume\/reviews\/.*task or runtime escalation.*\.trume\/last-test\.log/;
	for (const evidence of [
		"a free-text explanation",
		"trume/notes.md",
		".trume/reviews/missing.md",
		".trume/reviews/directory.md",
		".trume/reviews/linked/notes.md",
		".trume/reviews/../../trume/notes.md",
		join(root, testLog),
		`${testLog}.bak`,
	]) {
		expect(() =>
			appendFeedback(
				root,
				`skill:tdd | cue: a | lesson: b | evidence: ${evidence}`,
			),
		).toThrow(allowed);
	}
	expect(existsSync(lessons())).toBe(false);
});

test("rejects empty cue or lesson", () => {
	appendFeedback(root, "First note.");
	const before = readFileSync(file(), "utf8");
	expect(() =>
		appendFeedback(root, "skill:tdd | cue: | lesson: | evidence: x"),
	).toThrow();
	expect(() =>
		appendFeedback(root, "skill:tdd | cue: a | lesson:  | evidence: x"),
	).toThrow();
	expect(readFileSync(file(), "utf8")).toBe(before);
});

test("accepts other casing", () => {
	const escalation = ".trume/escalation.md";
	writeFileSync(join(root, escalation), "Verification stuck.\n");
	appendFeedback(
		root,
		`Skill: TDD | Cue: a | Lesson: b | Evidence: ${escalation}`,
	);
	expect(lastLine(lessons())).toContain(
		` skill:tdd | cue: a | lesson: b | evidence: ${escalation}`,
	);
});

test("keeps a pipe inside evidence", () => {
	const escalation = "trume/06-implementation/F001-login/T01-escalation.md";
	mkdirSync(dirname(join(root, escalation)), { recursive: true });
	writeFileSync(join(root, escalation), "Task stuck in CODE.\n");
	appendFeedback(
		root,
		`skill:tdd | cue: a | lesson: b | evidence: ${escalation} ls | grep x`,
	);
	expect(readSkillLessons(root)[0]?.evidence).toBe(`${escalation} ls | grep x`);
});

test("free text unchanged", () => {
	appendFeedback(root, "Add a review example.");
	expect(lastLine(file())).toBe("- Add a review example.");
	expect(readSkillLessons(root)).toEqual([]);
});

test("ignores lines without a timestamp or with an unknown skill", () => {
	appendFeedback(root, "First note.");
	appendFileSync(file(), "- skill:tdd | cue: a | lesson: b | evidence: c\n");
	appendFileSync(
		file(),
		"- 2026-01-01T00:00:00.000Z skill:nope | cue: a | lesson: b | evidence: c\n",
	);
	expect(readSkillLessons(root)).toEqual([]);
});

test("reads existing lessons with free-text evidence and their original fields", () => {
	writeFileSync(
		lessons(),
		"- 2026-01-01T00:00:00.000Z skill:review feature:F001 | cue: a | lesson: b | evidence: c\n",
	);
	const [lesson] = readSkillLessons(root);
	expect(lesson).toMatchObject({
		skill: "review",
		feature: "F001",
		cue: "a",
		lesson: "b",
		evidence: "c",
	});
	expect(Number.isNaN(Date.parse(lesson?.ts ?? ""))).toBe(false);
});

test("stores and reads skill lessons in the parent checkout for a task worktree", () => {
	const worktree = mkdtempSync(join(tmpdir(), "trume-feedback-wt-"));
	try {
		mkdirSync(join(worktree, ".trume"), { recursive: true });
		const report = ".trume/reviews/T01/review-1.md";
		mkdirSync(dirname(join(worktree, report)), { recursive: true });
		writeFileSync(join(worktree, report), "VERDICT: fail\n");
		writeAtomic(
			stateFilePath(worktree),
			`${JSON.stringify({
				attempts: {},
				parent: { root, branch: "feat/F001-login", task: "T01" },
				feature: {
					id: "F001",
					name: "login",
					route: "feature",
					phase: "implement",
				},
			})}\n`,
		);
		appendFeedback(
			worktree,
			`skill:tdd | cue: red pass | lesson: assert failure | evidence: ${report}`,
		);
		expect(existsSync(join(worktree, ".trume", "skill-lessons.md"))).toBe(
			false,
		);
		expect(readSkillLessons(root)).toMatchObject([
			{
				skill: "tdd",
				feature: "F001",
				cue: "red pass",
				lesson: "assert failure",
				evidence: report,
			},
		]);
		expect(readSkillLessons(worktree)).toEqual(readSkillLessons(root));
	} finally {
		rmSync(worktree, { recursive: true, force: true });
	}
});
