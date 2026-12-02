import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentFilePath,
	agentMarker,
	matchesExpectedModel,
	readClaudeTranscriptModels,
	resolveAgentRole,
	roleModel,
	verifySubagentModels,
} from "../src/core/models.ts";
import { defaultModels } from "../src/core/project.ts";

describe("models & subagent role resolution", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "trume-models-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("resolves trume's roles by name unless the user's own file has that name", () => {
		for (const cli of ["claude", "codex"] as const) {
			expect(resolveAgentRole("implementer", dir, cli)).toBe("implementer");
			expect(resolveAgentRole(" Reviewer ", dir, cli)).toBe("reviewer");
			expect(resolveAgentRole("debugger", dir, cli)).toBe("debugger");
			for (const other of [
				"trume-implementer",
				"Explore",
				"default",
				undefined,
			]) {
				expect(resolveAgentRole(other, dir, cli)).toBeUndefined();
			}
		}

		// The user's own reviewer (no marker) is not governed; trume's is.
		mkdirSync(join(dir, ".claude", "agents"), { recursive: true });
		const file = join(dir, agentFilePath("claude", "reviewer"));
		writeFileSync(file, "---\nname: reviewer\n---\nMy own reviewer.\n");
		expect(resolveAgentRole("reviewer", dir, "claude")).toBeUndefined();
		expect(resolveAgentRole("reviewer", dir, "codex")).toBe("reviewer");
		writeFileSync(file, `---\nname: reviewer\n---\n<!-- ${agentMarker} -->\n`);
		expect(resolveAgentRole("reviewer", dir, "claude")).toBe("reviewer");
	});

	test("selects each CLI's debugger model tier", () => {
		const models = {
			...defaultModels,
			codex: { ...defaultModels.codex, debugger: "gpt-6.2-astra" },
		};
		expect(roleModel(models, "claude", "debugger")).toBe("sonnet");
		expect(roleModel(models, "codex", "debugger")).toBe("gpt-6.2-astra");
	});

	test("matches Claude aliases and exact Codex slugs strictly", () => {
		expect(matchesExpectedModel("claude", "sonnet", "claude-sonnet-5-5")).toBe(
			true,
		);
		expect(matchesExpectedModel("claude", "haiku", "claude-haiku-5-5")).toBe(
			true,
		);
		expect(matchesExpectedModel("claude", "sonnet", "claude-haiku-5-5")).toBe(
			false,
		);
		expect(matchesExpectedModel("claude", "opus", "claude-sonnet-5-5")).toBe(
			false,
		);
		expect(
			matchesExpectedModel(
				"claude",
				"claude-sonnet-5-5",
				"claude-sonnet-5-5-20261101",
			),
		).toBe(true);
		expect(
			matchesExpectedModel(
				"claude",
				"claude-nonexistent-999",
				"claude-haiku-5-5",
			),
		).toBe(false);

		expect(matchesExpectedModel("codex", "gpt-6.2-sol", "gpt-6.2-sol")).toBe(
			true,
		);
		expect(matchesExpectedModel("codex", "gpt-6-luna", "gpt-6.2-sol")).toBe(
			false,
		);
		expect(matchesExpectedModel("codex", "gpt-6.2-sol", "")).toBe(false);
	});

	test("parses assistant message models from Claude transcript JSONL", () => {
		const transcript = join(dir, "agent.jsonl");
		writeFileSync(
			transcript,
			[
				'{"type":"user","message":{"role":"user","content":"hi"}}',
				'{"type":"assistant","message":{"role":"assistant","model":"<synthetic>","content":[]}}',
				"not-json-line",
				'{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5","content":[]}}',
				'{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5","content":[]}}',
			].join("\n"),
		);
		expect(readClaudeTranscriptModels(transcript)).toEqual([
			"claude-sonnet-5-5",
		]);
		expect(readClaudeTranscriptModels(join(dir, "missing.jsonl"))).toEqual([]);
	});

	test("fails closed when subagent models are missing or mismatched", () => {
		expect(
			verifySubagentModels("claude", "sonnet", ["claude-sonnet-5-5"]),
		).toEqual({ ok: true, model: "claude-sonnet-5-5" });
		expect(verifySubagentModels("claude", "sonnet", [])).toMatchObject({
			ok: false,
			reason: expect.stringContaining("model"),
		});
		expect(
			verifySubagentModels("claude", "sonnet", [
				"claude-sonnet-5-5",
				"claude-haiku-5-5",
			]),
		).toMatchObject({
			ok: false,
			reason: expect.stringContaining("claude-haiku-5-5"),
		});
		expect(
			verifySubagentModels("codex", "gpt-6-luna", ["gpt-6.2-sol"]),
		).toMatchObject({
			ok: false,
			reason: expect.stringContaining("gpt-6-luna"),
		});
	});
});

test("matches Claude models named by Bedrock, Vertex and the 1M suffix", () => {
	for (const actual of [
		"us.anthropic.claude-sonnet-5-5-v1:0",
		"anthropic.claude-sonnet-5-5-20260101-v1:0",
		"claude-sonnet-5-5@20260101",
		"claude-sonnet-5-5[1m]",
	])
		expect(matchesExpectedModel("claude", "sonnet", actual)).toBe(true);
	expect(
		matchesExpectedModel("claude", "claude-opus-5-5", "claude-opus-5-5[1m]"),
	).toBe(true);
	expect(
		matchesExpectedModel("claude", "opus", "us.anthropic.claude-haiku-5-5"),
	).toBe(false);
});
