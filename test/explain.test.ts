import { expect, test } from "bun:test";
import { explainRisk, type RiskSummary } from "../src/core/explain.ts";

const sampleRisks: [string, RiskSummary, RegExp][] = [
	[
		"delete",
		{ kind: "delete", targets: ["src/old.ts"], via: "rm" },
		/src\/old\.ts/,
	],
	[
		"git reset --hard",
		{ kind: "git-destructive", detail: "git reset --hard HEAD~1", via: "git" },
		/uncommitted|unsaved/i,
	],
	[
		"git push --force",
		{
			kind: "git-destructive",
			detail: "git push --force origin main",
			via: "git",
		},
		/overwrite the commit history/i,
	],
	[
		"git clean",
		{ kind: "git-destructive", detail: "git clean -fd", via: "git" },
		/does not track|untracked/i,
	],
	[
		"git branch -D",
		{ kind: "git-destructive", detail: "git branch -D feat/x", via: "git" },
		/force-delete.*branch/i,
	],
	[
		"git checkout -- .",
		{ kind: "git-destructive", detail: "git checkout -- .", via: "git" },
		/throw away.*edits|changes/i,
	],
	[
		"git restore .",
		{ kind: "git-destructive", detail: "git restore .", via: "git" },
		/throw away.*edits|changes/i,
	],
	[
		"outside-workspace",
		{ kind: "outside-workspace", targets: ["../outside.txt"], via: "redirect" },
		/OUTSIDE the project folder/,
	],
	[
		"db-destructive",
		{ kind: "db-destructive", detail: "prisma migrate reset", via: "prisma" },
		/database/i,
	],
	[
		"trume-system",
		{ kind: "trume-system", targets: [".trume/state.json"], via: "Edit" },
		/\.trume\/state\.json/,
	],
	[
		"gh-pr-merge",
		{ kind: "gh-pr-merge", detail: "gh pr merge 42", via: "gh" },
		/GH PR MERGE|merge the PR/i,
	],
];

test.each(sampleRisks)(
	"formats %s as an M1.5a alert card",
	(_label, risk, pattern) => {
		const message = explainRisk(risk);
		expect(message.startsWith("\n\n━━━ ⚠️ TRUME: ")).toBe(true);
		expect(message).toMatch(/━━━ ⚠️ TRUME: [^\n]+ ━━━\n/);
		expect(message).toContain("\n• Impact: ");
		expect(message).toContain("\n• Undo: ");
		expect(message).toContain("\n• Check: ");
		expect(message).toMatch(pattern);
		expect(message).toContain("Do you allow it?");
		expect(message).not.toMatch(/[\r\u2028\u2029]/);
		// Must stay a single valid JSON line for audit.jsonl
		const serialized = JSON.stringify({ reason: message });
		expect(serialized).not.toMatch(/[\r\n]/);
	},
);

test("adds fallbackDeny guidance for CLIs without hook ask support", () => {
	const message = explainRisk(
		{ kind: "delete", targets: ["seed.txt"], via: "apply_patch" },
		true,
	);
	expect(message.startsWith("\n\n━━━ ⚠️ TRUME: ")).toBe(true);
	expect(message).toContain("\n• Impact: ");
	expect(message).toContain("\n• Undo: ");
	expect(message).toContain("\n• Check: ");
	expect(message).toContain("confirmation");
	expect(message).toContain("the user");
	expect(message).not.toContain("Do you allow it?");
});

test("truncates target lists longer than 3 items", () => {
	const message = explainRisk({
		kind: "delete",
		targets: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
		via: "rm",
	});
	expect(message).toContain("a.ts, b.ts, c.ts and 2 more");
	expect(message).not.toContain("d.ts");
});

test("sanitizes newlines and control separators inside interpolated values", () => {
	const message = explainRisk({
		kind: "trume-system",
		targets: [".trume/a\nb\rc\u2028d"],
		via: "node\n-e",
	});
	expect(message).not.toMatch(/[\r\u2028\u2029]/);
	const lines = message.slice(2).split("\n");
	expect(lines).toHaveLength(4);
});
