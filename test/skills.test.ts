import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { featureContextLine } from "../src/core/feature-documents.ts";
import { skillIds } from "../src/overlays/overlay-assets.ts";

const repo = join(import.meta.dir, "..");
const skillsDir = join(repo, "plugin", "skills");
const skills = readdirSync(skillsDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name);

test("the ship skill runs done only for a quick fix and closes features through Evaluate", () => {
	const ship = readFileSync(join(skillsDir, "ship", "SKILL.md"), "utf8");
	const merge = ship.split("### After the user asks to merge")[1];
	expect(merge).toMatch(
		/`trume done` only (?:for|if closing) (?:an open |a )quick fix/i,
	);
	expect(merge).toMatch(/features close through Evaluate/i);
});

test("Ship and Release both cover documentation after a confirmed merge", () => {
	for (const name of ["ship", "release"]) {
		const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
		expect(text).toMatch(
			/confirmed merge.*docs-manager|confirmed feature merge.*docs-manager/,
		);
		expect(text).toContain("CHANGELOG");
	}
});

test("the README hands worktree requirement changes off before reopening tests", () => {
	const readme = readFileSync(join(repo, "README.md"), "utf8");
	const revision = readme
		.split("If a REQ proves wrong during a task")[1]
		?.split("## Parallel tasks")[0];
	expect(revision).toMatch(/worktree.*hand.*main checkout/is);
	expect(revision).toMatch(/once the task has the revised spec.*reopen-test/is);
});

test("REQ-5: skills carry the user-approved plan cases through TEST and REVIEW", () => {
	const plan = readFileSync(join(skillsDir, "plan", "SKILL.md"), "utf8");
	const spec = readFileSync(join(skillsDir, "spec", "SKILL.md"), "utf8");
	const tdd = readFileSync(join(skillsDir, "tdd", "SKILL.md"), "utf8");
	const review = readFileSync(join(skillsDir, "review", "SKILL.md"), "utf8");
	expect(plan).toContain("`ExitPlanMode`");
	expect(plan).toContain("`trume approve plan` in their answer turn");
	expect(spec).toContain("`## Problem`");
	expect(spec).toContain("`## Examples`");
	expect(tdd).toContain("`REQ-n TC-n: <behavior>`");
	expect(tdd).toContain("assert the literal in the Expected column");
	expect(review).toContain("matching locked test naming its REQ and TC");
	expect(review).toContain("literal Expected value");
});

test("the research skill maps Docs sources through the input digest workflow", () => {
	const research = readFileSync(
		join(skillsDir, "research", "SKILL.md"),
		"utf8",
	);
	const docs = research.split("- **Docs:**")[1]?.split("\n\n")[0];
	expect(docs).toContain("source-map.md");
	expect(docs).toContain("SRC-n");
	expect(docs).toContain("references/input-digest.md");
});

test("the ship skill names valid paths for lesson evidence", () => {
	const ship = readFileSync(join(skillsDir, "ship", "SKILL.md"), "utf8");
	expect(ship).toMatch(
		/evidence: <(?:project-relative path to a )?review report, escalation file, or \.trume\/last-test\.log>/,
	);
});

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? sourceFiles(path) : [path];
	});
}

describe("bundled skills", () => {
	test("the overlay skill IDs match the installed skill folders", () => {
		expect([...skillIds].sort()).toEqual(
			skills
				.filter((name) => existsSync(join(skillsDir, name, "SKILL.md")))
				.sort(),
		);
	});

	test("every skill the hooks name exists in plugin/skills", () => {
		const texts = sourceFiles(join(repo, "src"))
			.filter((file) => file.endsWith(".ts"))
			.map((file) => readFileSync(file, "utf8"));
		const feature = {
			id: "F001",
			name: "Login",
			route: "feature" as const,
			dir: "trume/06-implementation/F001-login",
		};
		for (const phase of [
			"research",
			"brainstorm",
			"grill",
			"spec",
			"plan",
		] as const) {
			texts.push(featureContextLine({ ...feature, phase }) ?? "");
		}
		const named = new Set<string>();
		for (const text of texts) {
			for (const match of text.matchAll(
				/trume:([a-z-]+)|\bskillName\("([a-z-]+)"/g,
			)) {
				const name = match[1] ?? match[2];
				if (name) named.add(name);
			}
		}
		for (const name of [
			"brainstorm",
			"grill",
			"research",
			"spec",
			"plan",
			"tdd",
			"debug",
			"review",
		]) {
			expect(named).toContain(name);
		}
		for (const name of named) expect(skills).toContain(name);
	});

	test("each SKILL.md is short, named after its folder and credits only its sources", () => {
		const pocock = new Set([
			"brainstorm",
			"plan",
			"tdd",
			"debug",
			"grill",
			"codebase-design",
			"writing-for-agents",
			"to-questionnaire",
		]);
		for (const name of skills) {
			const text = readFileSync(
				join(skillsDir, name, "SKILL.md"),
				"utf8",
			).replaceAll("\r\n", "\n");
			expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
			expect(text.includes("mattpocock/skills")).toBe(pocock.has(name));
			if (pocock.has(name)) expect(text).toContain("see NOTICE");
			expect(text).not.toMatch(/THIRD_PARTY_NOTICES|ClaudeKit|haren|\bck:/i);
			expect(text.split("\n").length).toBeLessThanOrEqual(45);
		}
	});

	test("every linked reference file exists", () => {
		for (const name of skills) {
			const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
			// A link may point into another skill: `../design/references/x.md`.
			for (const match of text.matchAll(
				/(?:\.\.\/([a-z-]+)\/)?(references\/[a-z0-9-]+\.md)/g,
			)) {
				const owner = match[1] ?? name;
				expect(existsSync(join(skillsDir, owner, match[2] as string))).toBe(
					true,
				);
			}
		}
	});

	test("NOTICE keeps the mattpocock MIT license and LICENSE is Apache-2.0", () => {
		const repo = join(skillsDir, "..", "..");
		const notice = readFileSync(join(repo, "NOTICE"), "utf8");
		expect(notice).toContain("Permission is hereby granted, free of charge");
		expect(notice).toContain("Copyright (c) 2026 Matt Pocock");
		expect(readFileSync(join(repo, "LICENSE"), "utf8")).toContain(
			"Apache License",
		);
	});
});
