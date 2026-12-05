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
import {
	agentClashes,
	driftedAgentFiles,
	syncAgents,
} from "../src/core/agents.ts";
import { agentMarker } from "../src/core/models.ts";

describe("syncAgents", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "trume-agents-"));
		mkdirSync(join(root, "trume"), { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("preserves native model edits in existing trume agent files", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		syncAgents(root);
		const path = join(root, ".claude", "agents", "reviewer.md");
		const updated = readFileSync(path, "utf8").replace(
			/^model: .*$/m,
			"model: inherit",
		);
		writeFileSync(path, updated);

		syncAgents(root);

		expect(readFileSync(path, "utf8")).toBe(updated);
	});

	test("generates Claude and Codex agent definitions from trume/project.yaml models", () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			[
				"schemaVersion: 1",
				"models:",
				"  claude:",
				"    strong: opus",
				"    small: haiku",
				"    debugger: opus",
				"  codex:",
				"    strong: gpt-6.2-sol",
				"    small: gpt-6-luna",
				"    debugger: gpt-6.2-sol",
			].join("\n"),
		);

		const written = syncAgents(root);
		expect(written).toEqual([
			".claude/agents/implementer.md",
			".claude/agents/reviewer.md",
			".claude/agents/debugger.md",
			".claude/agents/designer.md",
			".claude/agents/researcher.md",
			".claude/agents/planner.md",
			".claude/agents/tester.md",
			".codex/agents/implementer.toml",
			".codex/agents/reviewer.toml",
			".codex/agents/debugger.toml",
			".codex/agents/designer.toml",
			".codex/agents/researcher.toml",
			".codex/agents/planner.toml",
			".codex/agents/tester.toml",
		]);

		const claudeImpl = readFileSync(
			join(root, ".claude", "agents", "implementer.md"),
			"utf8",
		);
		expect(claudeImpl).toContain("name: implementer");
		expect(claudeImpl).toContain("model: haiku");
		expect(claudeImpl).toContain("skills:");
		expect(claudeImpl).toContain("trume:tdd");
		expect(claudeImpl).toContain("Write");

		const claudeRev = readFileSync(
			join(root, ".claude", "agents", "reviewer.md"),
			"utf8",
		);
		expect(claudeRev).toContain("name: reviewer");
		expect(claudeRev).toContain("model: opus");
		expect(claudeRev).toContain("trume:review");
		expect(claudeRev).toContain("disallowedTools:");
		expect(claudeRev).toContain("VERDICT: pass");
		expect(claudeRev).toContain("VERDICT: fail");

		const codexImpl = readFileSync(
			join(root, ".codex", "agents", "implementer.toml"),
			"utf8",
		);
		expect(codexImpl).toContain('name = "implementer"');
		expect(codexImpl).toContain('model = "gpt-6-luna"');
		expect(codexImpl).toContain('sandbox_mode = "workspace-write"');
		expect(codexImpl).toContain("developer_instructions =");

		const codexRev = readFileSync(
			join(root, ".codex", "agents", "reviewer.toml"),
			"utf8",
		);
		expect(codexRev).toContain('name = "reviewer"');
		expect(codexRev).toContain('model = "gpt-6.2-sol"');
		expect(codexRev).toContain('sandbox_mode = "read-only"');
		expect(codexRev).toContain("VERDICT: pass");
		expect(codexRev).toContain("VERDICT: fail");

		// The debugger must stay read-only on both CLIs.
		const claudeDebugger = readFileSync(
			join(root, ".claude", "agents", "debugger.md"),
			"utf8",
		);
		expect(claudeDebugger).toContain("model: opus");
		expect(claudeDebugger).toContain("disallowedTools:");
		const codexDebugger = readFileSync(
			join(root, ".codex", "agents", "debugger.toml"),
			"utf8",
		);
		expect(codexDebugger).toContain('model = "gpt-6.2-sol"');
		expect(codexDebugger).toContain('sandbox_mode = "read-only"');
		const claudeDesigner = readFileSync(
			join(root, ".claude/agents/designer.md"),
			"utf8",
		);
		expect(claudeDesigner).toContain("model: opus");
		expect(claudeDesigner).toContain("trume:design");
		const codexDesigner = readFileSync(
			join(root, ".codex/agents/designer.toml"),
			"utf8",
		);
		expect(codexDesigner).toContain('model = "gpt-6.2-sol"');
		expect(codexDesigner).toContain('sandbox_mode = "workspace-write"');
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
		for (const [role, skill, tier] of [
			["planner", "plan", "strong"],
			["tester", "tdd", "strong"],
			["researcher", "research", "strong"],
		] as const) {
			const claude = readFileSync(
				join(root, `.claude/agents/${role}.md`),
				"utf8",
			);
			const codex = readFileSync(
				join(root, `.codex/agents/${role}.toml`),
				"utf8",
			);
			expect(claude).toContain(
				`model: ${tier === "strong" ? "opus" : "haiku"}`,
			);
			expect(codex).toContain(
				`model = "${tier === "strong" ? "gpt-6.2-sol" : "gpt-6-luna"}"`,
			);
			if (skill) {
				expect(claude).toContain(`  - trume:${skill}`);
				expect(codex).toContain(`trume:${skill}`);
			} else {
				expect(claude).not.toContain("skills:");
				expect(codex).not.toContain("trume:");
			}
		}
	});

	test("updates existing agent definitions when project.yaml models change", () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"models:\n  claude:\n    strong: sonnet\n    small: haiku\n",
		);
		syncAgents(root);

		writeFileSync(
			join(root, "trume", "project.yaml"),
			"models:\n  claude:\n    strong: opus\n    small: sonnet\n  codex:\n    strong: gpt-6.2-astra\n    small: gpt-5.6-luna\n",
		);
		syncAgents(root);

		const claudeImpl = readFileSync(
			join(root, ".claude", "agents", "implementer.md"),
			"utf8",
		);
		const claudeRev = readFileSync(
			join(root, ".claude", "agents", "reviewer.md"),
			"utf8",
		);
		const codexImpl = readFileSync(
			join(root, ".codex", "agents", "implementer.toml"),
			"utf8",
		);
		const codexRev = readFileSync(
			join(root, ".codex", "agents", "reviewer.toml"),
			"utf8",
		);
		expect(claudeImpl).toContain("model: sonnet");
		expect(claudeRev).toContain("model: opus");
		expect(codexImpl).toContain('model = "gpt-5.6-luna"');
		expect(codexRev).toContain('model = "gpt-6.2-astra"');
		expect(existsSync(join(root, ".claude", "agents", "implementer.md"))).toBe(
			true,
		);
	});

	test("marks its files, keeps the user's same-name agent and drops the old names", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		const agents = join(root, ".claude", "agents");
		mkdirSync(agents, { recursive: true });
		const own = "---\nname: reviewer\n---\nMy own reviewer.\n";
		writeFileSync(join(agents, "reviewer.md"), own);
		writeFileSync(
			join(agents, "trume-reviewer.md"),
			"---\nname: trume-reviewer\n---\nYou are trume's independent `reviewer` (100% READ-ONLY).\n",
		);
		const userOwned = "---\nname: trume-advisor\n---\nMy own advisor.\n";
		writeFileSync(join(agents, "trume-advisor.md"), userOwned);

		const written = syncAgents(root);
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
		expect(driftedAgentFiles(root)).toEqual([]);
	});

	test("a CRLF checkout of the agent files is not drift", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		syncAgents(root);
		const file = join(root, ".claude", "agents", "implementer.md");
		writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
		expect(driftedAgentFiles(root)).toEqual([]);
	});
});
