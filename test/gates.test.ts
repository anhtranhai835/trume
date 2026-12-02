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
	applyGateLevel,
	applyPromptCommands,
	categoryGate,
	clearOverride,
	effectiveLevels,
	parseDuration,
	parsePromptCommands,
	setOverride,
} from "../src/core/gates.ts";
import type { GuardDecision } from "../src/core/guard.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { readState, stateFilePath, writeAtomic } from "../src/core/state.ts";
import { startTask } from "../src/core/task.ts";

let root: string;
const hour = 3_600_000;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-gates-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const levels = (now?: number) =>
	effectiveLevels(root, readProjectConfig(root), now);
const audit = () =>
	readFileSync(join(root, ".trume", "audit.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

function seedTask(id: string, phase: "code" | "done") {
	mkdirSync(join(root, ".trume"), { recursive: true });
	writeAtomic(
		stateFilePath(root),
		`${JSON.stringify({
			...readState(stateFilePath(root)),
			task: { id, phase, reqs: [], baseTestSnapshots: {}, lockedTests: {} },
		})}\n`,
	);
}

describe("gate levels", () => {
	test("restarting the same task ends task-scoped overrides", () => {
		seedTask("T01", "code");
		setOverride(root, "lock", "task", "cli");
		expect(levels().lock).toBe("shadow");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		expect(levels().lock).toBe("hard");
	});
	test("default to hard enforcement with soft context reminders", () => {
		expect(levels()).toEqual({
			verify: "hard",
			tdd: "hard",
			guard: "hard",
			context: "soft",
			lock: "hard",
			system: "hard",
		});
	});

	test("read configured levels from project.yaml", () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"gates:\n  verify: soft\n  guard: shadow\n",
		);
		expect(levels()).toMatchObject({ verify: "soft", guard: "shadow" });
	});

	test("reject an unknown level", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "gates:\n  tdd: off\n");
		expect(() => readProjectConfig(root)).toThrow("gates.tdd");
	});

	test("map guard categories to the gate the user can open", () => {
		expect(categoryGate("locked-test")).toBe("lock");
		expect(categoryGate("trume-system")).toBe("system");
		expect(categoryGate("trume-command")).toBe("system");
		expect(categoryGate("task-guard")).toBe("tdd");
		expect(categoryGate("reviewer-readonly")).toBe("tdd");
		expect(categoryGate("model-mismatch")).toBe("tdd");
		expect(categoryGate("pr-review-gate")).toBe("tdd");
		expect(categoryGate("delete")).toBe("guard");
		expect(categoryGate("outside-workspace")).toBe("guard");
		expect(categoryGate("gh-pr-merge")).toBe("guard");
	});
});

describe("overrides", () => {
	test("open a gate (shadow) until the deadline, then expire with an audit entry", () => {
		const now = Date.parse("2026-11-25T10:00:00Z");
		setOverride(root, "lock", { ms: hour }, "cli", now);
		expect(levels(now + hour - 1).lock).toBe("shadow");
		expect(levels(now + hour).lock).toBe("hard");
		expect(readState(stateFilePath(root)).overrides?.lock).toBeUndefined();
		expect(audit().map((entry) => entry.action)).toEqual([
			"override-open",
			"override-expired",
		]);
	});

	test("cap an override at 24 hours", () => {
		const now = Date.parse("2026-11-25T10:00:00Z");
		const override = setOverride(root, "tdd", { ms: 48 * hour }, "cli", now);
		expect(Date.parse(override.until ?? "")).toBe(now + 24 * hour);
	});

	test("keep a task-bound override until that task is done", () => {
		seedTask("T01", "code");
		setOverride(root, "tdd", "task", "prompt");
		expect(levels().tdd).toBe("shadow");
		seedTask("T01", "done");
		expect(levels().tdd).toBe("hard");
	});

	test("refuse a task-bound override without an open task", () => {
		expect(() => setOverride(root, "tdd", "task", "cli")).toThrow(
			"No task is open",
		);
	});

	test("close an override early", () => {
		setOverride(root, "verify", { ms: hour }, "cli");
		expect(clearOverride(root, "verify", "cli")).toBe(true);
		expect(clearOverride(root, "verify", "cli")).toBe(false);
		expect(levels().verify).toBe("hard");
		expect(audit().at(-1)?.action).toBe("override-close");
	});
});

describe("prompt commands", () => {
	test("parse durations", () => {
		expect(parseDuration(undefined)).toEqual({ ms: hour });
		expect(parseDuration("30m")).toEqual({ ms: 30 * 60_000 });
		expect(parseDuration("2h30m")).toEqual({ ms: 2.5 * hour });
		expect(parseDuration("TASK")).toBe("task");
		expect(parseDuration("task")).toBe("task");
		expect(parseDuration("soon")).toBeUndefined();
	});

	test("only read lines that start with !trume", () => {
		expect(
			parsePromptCommands(
				"fix this bug\n!trume open lock 30m\n  !trume lock tdd\ntalk about !trume open system",
			),
		).toEqual([
			{ action: "open", gate: "lock", duration: { ms: 30 * 60_000 } },
			{ action: "close", gate: "tdd" },
		]);
		expect(parsePromptCommands("!trume open guard")).toEqual([
			{ action: "open", gate: "guard", duration: { ms: hour } },
		]);
	});

	test("report unknown gates and durations instead of guessing", () => {
		expect(parsePromptCommands("!trume open everything")).toEqual([
			{ action: "error", line: "!trume open everything" },
		]);
		expect(parsePromptCommands("!trume open tdd tomorrow")).toEqual([
			{ action: "error", line: "!trume open tdd tomorrow" },
		]);
	});

	test("apply prompt commands and tell the agent what is allowed", () => {
		const lines = applyPromptCommands(
			root,
			"!trume open lock 1h\nfix the wrong test",
		);
		expect(lines.join("\n")).toContain("lock");
		expect(lines.join("\n")).toContain("the user");
		expect(levels().lock).toBe("shadow");
		expect(readState(stateFilePath(root)).overrides?.lock?.by).toBe("prompt");
		for (const line of lines) expect(line).not.toMatch(/^[[{]/);
		expect(applyPromptCommands(root, "no command here")).toEqual([]);
		expect(existsSync(join(root, ".trume", "audit.jsonl"))).toBe(true);
	});

	test("explain a bad prompt command", () => {
		const lines = applyPromptCommands(root, "!trume open everything");
		expect(lines.join("\n")).toContain("unknown command");
	});
});

describe("applyGateLevel", () => {
	const hard = {
		verify: "hard",
		tdd: "hard",
		guard: "hard",
		context: "soft",
		lock: "hard",
		system: "hard",
	} as const;
	const block: GuardDecision = {
		type: "block",
		reason: "r",
		category: "delete",
		targets: ["a"],
	};

	test("lets a shadow gate through, asks at soft, keeps hard", () => {
		expect(applyGateLevel(block, { ...hard, guard: "shadow" })).toEqual({
			type: "allow",
		});
		expect(applyGateLevel(block, { ...hard, guard: "soft" })).toMatchObject({
			type: "ask",
			category: "delete",
		});
		expect(applyGateLevel(block, hard)).toBe(block);
		expect(applyGateLevel({ type: "allow" }, hard)).toEqual({ type: "allow" });
	});

	test("uses the gate of the category", () => {
		const locked: GuardDecision = { ...block, category: "locked-test" };
		expect(applyGateLevel(locked, { ...hard, guard: "shadow" })).toBe(locked);
		expect(applyGateLevel(locked, { ...hard, lock: "shadow" })).toEqual({
			type: "allow",
		});
	});
});
