import { expect, test } from "bun:test";
import { explainRisk, type RiskSummary } from "../src/hooks/explain.ts";

const sampleRisks: [string, RiskSummary, RegExp][] = [
	[
		"trume-system",
		{ kind: "trume-system", targets: [".trume/state.json"], via: "Edit" },
		/\.trume\/state\.json/,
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
		{
			kind: "trume-system",
			targets: [".trume/state.json"],
			via: "apply_patch",
		},
		true,
	);
	expect(message.startsWith("\n\n━━━ ⚠️ TRUME: ")).toBe(true);
	expect(message).toContain("\n• Impact: ");
	expect(message).toContain("\n• Undo: ");
	expect(message).toContain("\n• Check: ");
	expect(message).toContain("project operator");
	expect(message).not.toContain("confirmation");
	expect(message).toContain("the user");
	expect(message).not.toContain("Do you allow it?");
});

test("truncates target lists longer than 3 items", () => {
	const message = explainRisk({
		kind: "trume-system",
		targets: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
		via: "redirect",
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
	const prefix = "trume/".padEnd(79, "a");
	expect(
		explainRisk({
			kind: "trume-system",
			targets: [`${prefix}/private.md`],
			via: "Edit",
		}),
	).toContain(`${prefix}…`);
});
