import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentFilePath,
	agentMarker,
	resolveAgentRole,
	roleModel,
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
});
