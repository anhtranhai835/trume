import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { agentMarker } from "../src/core/models.ts";
import {
	agentChanges,
	agentClashes,
	agentSkill,
	claudePreloadsSkill,
	installMissingAgents,
	missingAgentFiles,
} from "../src/install/agents.ts";

describe("installMissingAgents", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "trume-agents-"));
		mkdirSync(join(root, "trume"), { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("generates native agent definitions and preserves native configuration edits", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");

		const written = installMissingAgents(root);
		expect(written).toEqual([
			".claude/agents/implementer.md",
			".claude/agents/reviewer.md",
			".claude/agents/debugger.md",
			".claude/agents/designer.md",
			".claude/agents/researcher.md",
			".claude/agents/planner.md",
			".claude/agents/tester.md",
			".claude/agents/code-simplifier.md",
			".claude/agents/docs-manager.md",
			".codex/agents/implementer.toml",
			".codex/agents/reviewer.toml",
			".codex/agents/debugger.toml",
			".codex/agents/designer.toml",
			".codex/agents/researcher.toml",
			".codex/agents/planner.toml",
			".codex/agents/tester.toml",
			".codex/agents/code-simplifier.toml",
			".codex/agents/docs-manager.toml",
		]);

		const claudeImpl = readFileSync(
			join(root, ".claude", "agents", "implementer.md"),
			"utf8",
		);
		expect(claudeImpl).toContain("name: implementer");
		expect(claudeImpl).not.toContain("model:");
		expect(claudeImpl).not.toContain("skills:");
		expect(claudeImpl).toContain("trume:tdd");
		expect(claudeImpl).toContain("Write");
		expect(claudeImpl).toMatch(/^ {2}- Skill$/m);

		const claudeRev = readFileSync(
			join(root, ".claude", "agents", "reviewer.md"),
			"utf8",
		);
		expect(claudeRev).toContain("name: reviewer");
		expect(claudeRev).not.toContain("model:");
		expect(claudeRev).toContain("trume:review");
		expect(claudeRev).toContain("  - Skill\ndisallowedTools:");
		expect(claudeRev).toContain("VERDICT: pass");
		expect(claudeRev).toContain("VERDICT: fail");

		const codexImpl = readFileSync(
			join(root, ".codex", "agents", "implementer.toml"),
			"utf8",
		);
		expect(codexImpl).toContain('name = "implementer"');
		expect(codexImpl).not.toContain("model =");
		expect(codexImpl).not.toContain("sandbox_mode");
		expect(codexImpl).toContain("developer_instructions =");

		const codexRev = readFileSync(
			join(root, ".codex", "agents", "reviewer.toml"),
			"utf8",
		);
		expect(codexRev).toContain('name = "reviewer"');
		expect(codexRev).not.toContain("model =");
		expect(codexRev).not.toContain("sandbox_mode");
		expect(codexRev).toContain("VERDICT: pass");
		expect(codexRev).toContain("VERDICT: fail");

		// The debugger must stay read-only on both CLIs.
		const claudeDebugger = readFileSync(
			join(root, ".claude", "agents", "debugger.md"),
			"utf8",
		);
		expect(claudeDebugger).not.toContain("model:");
		expect(claudeDebugger).toContain("  - Skill\ndisallowedTools:");
		const codexDebugger = readFileSync(
			join(root, ".codex", "agents", "debugger.toml"),
			"utf8",
		);
		expect(codexDebugger).not.toContain("model =");
		expect(codexDebugger).not.toContain("sandbox_mode");
		const claudeDesigner = readFileSync(
			join(root, ".claude/agents/designer.md"),
			"utf8",
		);
		expect(claudeDesigner).not.toContain("model:");
		expect(claudeDesigner).toContain("trume:design");
		const codexDesigner = readFileSync(
			join(root, ".codex/agents/designer.toml"),
			"utf8",
		);
		expect(codexDesigner).not.toContain("model =");
		expect(codexDesigner).not.toContain("sandbox_mode");
		for (const implementer of [claudeImpl, codexImpl]) {
			expect(implementer).toContain("State assumptions");
			expect(implementer).toContain("nothing speculative");
			expect(implementer).toContain("Make surgical changes");
			expect(implementer).toContain("Define the check first (a red test)");
			expect(implementer).toContain("trume:debug");
		}
		for (const reviewer of [claudeRev, codexRev]) {
			expect(reviewer).toContain(
				"speculative code, unrelated changes, and a missing check",
			);
			expect(reviewer).toContain("trume:security");
		}
		for (const definition of [claudeDebugger, codexDebugger]) {
			expect(definition).toContain("State assumptions");
			expect(definition).toContain("trume:debug");
		}
		for (const designer of [claudeDesigner, codexDesigner]) {
			expect(designer).toContain("limit changes to the assigned screens");
			expect(designer).toContain("trume:design");
		}
		for (const [role, skill] of [
			["planner", "plan"],
			["tester", "tdd"],
			["code-simplifier", "tdd"],
			["researcher", "research"],
		] as const) {
			const claude = readFileSync(
				join(root, `.claude/agents/${role}.md`),
				"utf8",
			);
			const codex = readFileSync(
				join(root, `.codex/agents/${role}.toml`),
				"utf8",
			);
			expect(claude).not.toContain("skills:");
			expect(codex).toContain(`trume:${skill}`);
		}
		const docs = readFileSync(
			join(root, ".claude/agents/docs-manager.md"),
			"utf8",
		);
		expect(docs).toContain("disallowedTools:");
		for (const agent of [
			docs,
			readFileSync(join(root, ".codex/agents/docs-manager.toml"), "utf8"),
		]) {
			expect(agent).toContain("README");
			expect(agent).toContain("CHANGELOG");
			expect(agent).toContain("Never edit files");
		}
		expect(agentSkill("researcher", "grill")).toBe("grill");
		expect(agentSkill("researcher", "spec")).toBe("spec");
		expect(claudePreloadsSkill(root, "reviewer", "trume:review")).toBe(false);
		const path = join(root, ".claude", "agents", "reviewer.md");
		const updated = claudeRev.replace(
			"---\n",
			"---\nmodel: inherit\nskills:\n  - trume:review\n",
		);
		writeFileSync(path, updated);
		installMissingAgents(root);
		expect(readFileSync(path, "utf8")).toBe(updated);
		expect(claudePreloadsSkill(root, "reviewer", "trume:review")).toBe(true);
	});

	test("marks its files, keeps the user's same-name agent and drops the old names", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		const agents = join(root, ".claude", "agents");
		mkdirSync(agents, { recursive: true });
		const changes = agentChanges(root);
		const own = "---\nname: reviewer\n---\nMy own reviewer.\n";
		writeFileSync(join(agents, "reviewer.md"), own);
		writeFileSync(
			join(agents, "trume-reviewer.md"),
			"---\nname: trume-reviewer\n---\nYou are trume's independent `reviewer` (100% READ-ONLY).\n",
		);
		const userOwned = "---\nname: trume-advisor\n---\nMy own advisor.\n";
		writeFileSync(join(agents, "trume-advisor.md"), userOwned);

		const written = installMissingAgents(root, changes);
		expect(written).not.toContain(".claude/agents/reviewer.md");
		expect(readFileSync(join(agents, "reviewer.md"), "utf8")).toBe(own);
		expect(existsSync(join(agents, "trume-reviewer.md"))).toBe(false);
		expect(readFileSync(join(agents, "trume-advisor.md"), "utf8")).toBe(
			userOwned,
		);
		expect(readFileSync(join(agents, "implementer.md"), "utf8")).toContain(
			agentMarker,
		);
		expect(
			readFileSync(join(root, ".codex", "agents", "reviewer.toml"), "utf8"),
		).toStartWith(`# ${agentMarker}`);
		expect(agentClashes(root)).toEqual([".claude/agents/reviewer.md"]);
		// A clash is not drift: sync cannot fix it, so nothing asks for /clear.
		expect(missingAgentFiles(root)).toEqual([]);
	});

	test("keeps checked-out agent files with CRLF endings", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		installMissingAgents(root);
		const file = join(root, ".claude", "agents", "implementer.md");
		writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
		expect(missingAgentFiles(root)).toEqual([]);
	});

	test("adds Skill only to unedited Claude role files and preserves edited ones", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		installMissingAgents(root);
		const designer = join(root, ".claude", "agents", "designer.md");
		const implementer = join(root, ".claude", "agents", "implementer.md");
		const reviewer = join(root, ".claude", "agents", "reviewer.md");
		const tester = join(root, ".claude", "agents", "tester.md");
		// Unedited pre-Skill writable and read-only role files (including CRLF).
		writeFileSync(
			designer,
			readFileSync(designer, "utf8").replace("  - Skill\n", ""),
		);
		writeFileSync(
			reviewer,
			readFileSync(reviewer, "utf8")
				.replace("  - Skill\n", "")
				.replaceAll("\n", "\r\n"),
		);
		// Edited role file omitting Skill from tools stays untouched.
		const editedImpl = readFileSync(implementer, "utf8")
			.replace("  - Skill\n", "")
			.replace("name: implementer\n", "name: implementer\nmodel: sonnet\n");
		writeFileSync(implementer, editedImpl);
		// Edited role file without tools frontmatter inherits all tools.
		const noToolsTester = readFileSync(tester, "utf8")
			.replace(/tools:\n(?: {2}- [^\n]+\n)+/, "")
			.concat("Use the fake clock.\n");
		writeFileSync(tester, noToolsTester);

		const written = installMissingAgents(root);
		expect(written).toEqual([
			".claude/agents/reviewer.md",
			".claude/agents/designer.md",
		]);
		expect(readFileSync(designer, "utf8")).toMatch(/^ {2}- Skill$/m);
		expect(readFileSync(reviewer, "utf8")).toMatch(/^ {2}- Skill$/m);
		expect(readFileSync(implementer, "utf8")).toBe(editedImpl);
		expect(readFileSync(tester, "utf8")).toBe(noToolsTester);
	});
});
