import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { featureContextLine } from "../src/core/feature.ts";
import { skillIds } from "../src/core/overlay-assets.ts";

const repo = join(import.meta.dir, "..");
const skillsDir = join(repo, "plugin", "skills");
const skills = readdirSync(skillsDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name);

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
		for (const phase of ["research", "grill", "spec", "plan"] as const) {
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
			"grill",
			"research",
			"spec",
			"plan",
			"tdd",
			"debug",
			"review",
			"handoff",
			"next",
		]) {
			expect(named).toContain(name);
		}
		for (const name of named) expect(skills).toContain(name);
	});

	test("each SKILL.md is short, named after its folder and credits only its sources", () => {
		const superpowers = new Set(["plan", "tdd", "debug"]);
		const pocock = new Set([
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
			expect(text.includes("obra/superpowers")).toBe(superpowers.has(name));
			expect(text.includes("mattpocock/skills")).toBe(pocock.has(name));
			if (superpowers.has(name) || pocock.has(name))
				expect(text).toContain("see NOTICE");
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

	test("NOTICE keeps the Superpowers MIT license and LICENSE is Apache-2.0", () => {
		const repo = join(skillsDir, "..", "..");
		const notice = readFileSync(join(repo, "NOTICE"), "utf8");
		expect(notice).toContain("Copyright (c) 2025 Jesse Vincent");
		expect(notice).toContain("Permission is hereby granted, free of charge");
		expect(notice).toContain("https://github.com/pbakaus/impeccable");
		expect(notice).toContain("Copyright (c) 2026 Matt Pocock");
		expect(readFileSync(join(repo, "LICENSE"), "utf8")).toContain(
			"Apache License",
		);
	});
});
