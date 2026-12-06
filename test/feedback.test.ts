import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendFeedback,
	feedbackFile,
	readSkillLessons,
} from "../src/core/feedback.ts";
import { stateFilePath, writeAtomic } from "../src/core/state.ts";

let root: string;
const file = () => join(root, feedbackFile);
const lessons = () => join(root, ".trume", "skill-lessons.md");
const lastLine = (path: string) =>
	readFileSync(path, "utf8").trimEnd().split("\n").at(-1);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-feedback-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	mkdirSync(join(root, ".trume"), { recursive: true });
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
	appendFeedback(
		root,
		"skill:tdd | cue: red tests pass | lesson: run the suite first | evidence: T02 log",
	);
	expect(lastLine(lessons())).toMatch(
		/^- \d{4}-\d{2}-\d{2}T[^ ]+Z skill:tdd feature:F003 \| cue: red tests pass \| lesson: run the suite first \| evidence: T02 log$/,
	);
	expect(existsSync(file())).toBe(false);
});

test("omits the feature once it is closed", () => {
	openFeature("F003", "closed");
	appendFeedback(root, "skill:tdd | cue: a | lesson: b | evidence: c");
	expect(lastLine(lessons())).not.toContain("feature:");
});

test("omits feature when none is open", () => {
	appendFeedback(root, "skill:tdd | cue: a | lesson: b | evidence: c");
	expect(lastLine(lessons())).toContain(" skill:tdd | cue: a");
	expect(lastLine(lessons())).not.toContain("feature:");
	writeFileSync(stateFilePath(root), "invalid JSON");
	appendFeedback(root, "skill:tdd | cue: a | lesson: b | evidence: c");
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
	expect(() =>
		appendFeedback(root, "skill:tdd | cue: a | lesson: b"),
	).toThrow();
	expect(readFileSync(file(), "utf8")).toBe(before);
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
	appendFeedback(root, "Skill: TDD | Cue: a | Lesson: b | Evidence: c");
	expect(lastLine(lessons())).toContain(
		" skill:tdd | cue: a | lesson: b | evidence: c",
	);
});

test("keeps a pipe inside evidence", () => {
	appendFeedback(
		root,
		"skill:tdd | cue: a | lesson: b | evidence: ls | grep x",
	);
	expect(readSkillLessons(root)[0]?.evidence).toBe("ls | grep x");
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

test("reads lessons back with their fields", () => {
	openFeature("F001");
	appendFeedback(root, "skill:review | cue: a | lesson: b | evidence: c");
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
