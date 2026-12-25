import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	approveBaseline,
	baselineContext,
	baselineEvidence,
	baselineFile,
	baselineStop,
} from "../src/core/baseline.ts";
import {
	carryCharacterizationProofs,
	characterizationGuard,
	characterizationStop,
} from "../src/core/characterize.ts";
import {
	closeWork,
	startBacklogFeature,
	startFeature,
	startFix,
} from "../src/core/feature.ts";
import { reviseFeature } from "../src/core/feature-approval.ts";
import { sha256 } from "../src/core/hash.ts";
import { stagePath } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { statusReport } from "../src/core/project-commands.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "../src/core/state.ts";
import { startTask } from "../src/core/task.ts";
import { hashFile, reopenTest } from "../src/core/test-lock.ts";
import { runTest } from "../src/core/test-runner.ts";
import { verifyStop } from "../src/core/verify.ts";
import { guard } from "../src/hooks/guard.ts";
import { initProject } from "../src/install/init.ts";
import { git as gitIn } from "./fixtures/git.ts";

let root: string;
const source = "lib/legacy.cjs";
const legacy = "module.exports = (value) => value.trim();\n";
const testFile = "test/legacy.test.cjs";
const originalTest = `// trume-characterizes: ${source}\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst trim = require('../${source}');\ntest('preserves existing trimming', () => assert.equal(trim(' a '), 'a'));\n`;
const settings = {
	mode: "inherit",
	language: "English",
	force: false,
} as const;

function write(path: string, content: string) {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

const git = (...args: string[]) => gitIn(root, ...args);

const state = () => readState(stateFilePath(root));
const config = () => readProjectConfig(root);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-inherit-"));
	git("init", "-q");
	write(source, legacy);
	write(".gitignore", "node_modules/\n");
	write(
		"package.json",
		JSON.stringify({ scripts: { test: "node --test test/legacy.test.cjs" } }),
	);
	git("add", "--", source, "package.json", ".gitignore");
	initProject(root, settings);
	const project = "trume/project.yaml";
	write(
		project,
		readFileSync(join(root, project), "utf8").replace(
			"commands:\n",
			"commands:\n  characterize: node --test {test}\n",
		),
	);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function fillBaseline(ui: "present" | "none") {
	const baseline = readFileSync(join(root, baselineFile), "utf8")
		.replace(
			"## Stack and Commands\n",
			"## Stack and Commands\n\nNode.js, node --test.\n",
		)
		.replace("## Module Map\n", "## Module Map\n\nlib/ trims user input.\n")
		.replace(
			"## Existing Test State\n",
			"## Existing Test State\n\nThe legacy module has no tests yet.\n",
		)
		.replace(
			"## Tech Debt and Risks\n",
			"## Tech Debt and Risks\n\nThe input module lacks regression coverage.\n",
		)
		.replace(
			"## Feature Backlog\n",
			"## Feature Backlog\n\n- F001: Support tabs in the input.\n",
		)
		.replace("## UI Inventory\n", `## UI Inventory\n\n- UI: ${ui}\n`);
	write(baselineFile, baseline);
}

function editTarget(file: string) {
	const currentState = state();
	return guard(
		{
			cli: "claude",
			cwd: root,
			sessionId: "session",
			kind: "tool-pre",
			tool: {
				name: "Write",
				kind: "write",
				input: {},
				writes: [join(root, file)],
			},
		},
		root,
		{
			state: currentState,
			needsCharacterization: characterizationGuard(
				root,
				config(),
				currentState,
			),
		},
	);
}

test("Inherit initializes the baseline and binds approval to the existing UI inventory", () => {
	expect(existsSync(join(root, baselineFile))).toBe(true);
	expect(baselineContext(root, state())).toContain("Inherit BASELINE");
	expect(() => startFeature(root, "Update logic")).toThrow("approve baseline");
	expect(() => approveBaseline(root)).toThrow("Stack and Commands");
	fillBaseline("present");
	expect(() => approveBaseline(root)).toThrow("DESIGN.md");
	write("DESIGN.md", "# Existing UI\n\nThe form uses compact labels.\n");
	const baseline = readFileSync(join(root, baselineFile), "utf8");
	write(
		baselineFile,
		baseline.replace(
			"## Open Questions",
			"## Open Questions\n- Pick an owner.",
		),
	);
	expect(() => approveBaseline(root)).toThrow("resolve all Open Questions");
	write(baselineFile, baseline);
	const configPath = join(root, "trume/project.yaml");
	const inheritConfig = readFileSync(configPath, "utf8");
	writeFileSync(configPath, "mode: idea\n");
	expect(() => approveBaseline(root)).toThrow(
		"applies to Inherit and Migration",
	);
	writeFileSync(configPath, inheritConfig);
	expect(baselineStop(root)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("approve baseline"),
	});
	const reviewer = {
		cli: "codex",
		sessionId: "main",
		agentId: "baseline-review",
		agentType: "reviewer",
		cwd: root,
		model: "gpt-6.2-sol",
	} as const;
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			stopHookActive: false,
			lastMessage: `Reviewed: ${baselineFile} and DESIGN.md\nVERDICT: pass`,
		},
		root,
	);
	expect(state().documentReviews?.[baselineFile]).toBeDefined();
	approveBaseline(root);
	// Git can check the approved documents out with other line endings.
	for (const file of [baselineFile, "DESIGN.md"])
		write(
			file,
			readFileSync(join(root, file), "utf8").replace(/\r?\n/g, "\r\n"),
		);
	expect(baselineContext(root, state())).toBeUndefined();
	write("DESIGN.md", "# Existing UI\n\nThe form uses larger labels.\n");
	expect(() => startFeature(root, "Update logic")).toThrow("approve baseline");
	approveBaseline(root);
	expect(startFeature(root, "Update logic").phase).toBe("research");
	const edited = readFileSync(join(root, baselineFile), "utf8");
	initProject(root, settings);
	expect(readFileSync(join(root, baselineFile), "utf8")).toBe(edited);
});

test.each(["none", "present"] as const)(
	"Inherit honors beta.2 approval with UI marked %s",
	(ui) => {
		fillBaseline(ui);
		const design = ui === "present" ? "# Existing UI\n\nA login form.\n" : "";
		if (design) write("DESIGN.md", design);
		const content = readFileSync(join(root, baselineFile), "utf8");
		const version = sha256(JSON.stringify([content, design]));
		updateState(stateFilePath(root), (latest) => {
			latest.baselineApproval = version;
		});
		expect(baselineContext(root, state())).toBeUndefined();
		const feature = startFeature(root, "Support tabs");
		expect(feature.phase).toBe("research");
		expect(state().baselineApproval).toBe(version);
		const spec = stagePath(feature, "spec");
		write(spec, "# Support tabs\n");
		updateState(stateFilePath(root), (latest) => {
			latest.feature = { ...feature, phase: "spec" };
		});
		handleSubagentStart(
			{
				kind: "subagent-start",
				cli: "codex",
				sessionId: "main",
				agentId: "spec-review",
				agentType: "reviewer",
				cwd: root,
				model: "gpt-6.2-sol",
			},
			root,
		);
		const review = state().documentReviewRuns?.["spec-review"];
		expect(Object.keys(review ?? {})).toEqual([spec]);
	},
);

test("REQ-2 branch and plan reviews leave a pending baseline unreviewed", () => {
	fillBaseline("none");
	const reviewer = {
		cli: "codex",
		sessionId: "main",
		agentId: "other-review",
		agentType: "reviewer",
		cwd: root,
	} as const;
	for (const lastMessage of [
		"VERDICT: pass",
		"Reviewed: trume/05-plans/F001-x.md\nVERDICT: pass",
	]) {
		handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
		const run = state().documentReviewRuns?.[reviewer.agentId];
		expect(run?.[baselineFile]).toBeDefined();
		expect(
			handleSubagentStop(
				{
					...reviewer,
					kind: "subagent-stop",
					stopHookActive: false,
					lastMessage,
				},
				root,
			),
		).toEqual({ type: "allow" });
		expect(state().documentReviews?.[baselineFile]).toBeUndefined();
		expect(state().documentReviewRuns?.[reviewer.agentId]).toBeUndefined();
	}
});

test("an approved baseline does not register a reviewer of an independent diff", () => {
	fillBaseline("none");
	approveBaseline(root);
	const reviewer = {
		cli: "codex",
		sessionId: "main",
		agentId: "diff-review",
		agentType: "reviewer",
		cwd: root,
	} as const;
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	expect(
		handleSubagentStop(
			{
				...reviewer,
				kind: "subagent-stop",
				stopHookActive: false,
				lastMessage: "Reviewed: PR diff\nVERDICT: pass",
			},
			root,
		),
	).toEqual({ type: "allow" });
	expect(state().documentReviews?.[baselineFile]).toBeUndefined();
});

test.each(["current", "stale"] as const)(
	"Inherit revision and resume with %s baseline approval",
	(approval) => {
		fillBaseline("none");
		approveBaseline(root);
		const feature = startFeature(root, "Support tabs in the input.");
		const baseline = readFileSync(join(root, baselineFile), "utf8");
		const completed = baseline.replace("- F001:", "- [x] F001:");
		write(baselineFile, completed);
		updateState(stateFilePath(root), (latest) => {
			latest.feature = { ...feature, phase: "closed" };
		});
		approveBaseline(root);
		if (approval === "stale")
			write(baselineFile, completed.replace("node --test", "npm test"));

		expect(reviseFeature(root)).toContain("reopened F001");
		expect(readFileSync(join(root, baselineFile), "utf8")).toContain(
			"- [ ] F001: Support tabs in the input.",
		);
		expect(closeWork(root)).toContain("paused feature F001");
		if (approval === "stale") {
			expect(() => startBacklogFeature(root)).toThrow("approve baseline");
			approveBaseline(root);
		}
		expect(startBacklogFeature(root)).toMatchObject({
			id: "F001",
			phase: "spec",
			revisionRequired: true,
		});
	},
);

test("revision does not approve a concurrent edit to baseline design evidence", () => {
	fillBaseline("present");
	write("DESIGN.md", "# Existing UI\n\nA login form.\n");
	approveBaseline(root);
	const feature = startFeature(root, "Support tabs in the input.");
	const path = join(root, baselineFile);
	write(
		baselineFile,
		readFileSync(path, "utf8").replace("- F001:", "- [x] F001:"),
	);
	updateState(stateFilePath(root), (latest) => {
		latest.feature = { ...feature, phase: "closed" };
	});
	approveBaseline(root);

	const rename = fs.renameSync;
	const replaceFile = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		rename(from, to);
		if (to === path) write("DESIGN.md", "# Existing UI\n\nA two-step form.\n");
	});
	try {
		expect(reviseFeature(root)).toContain("reopened F001");
	} finally {
		replaceFile.mockRestore();
	}
	expect(closeWork(root)).toContain("paused feature F001");
	expect(() => startBacklogFeature(root)).toThrow("approve baseline");
});

test("REQ-7 characterization markers resolve to the guarded inventory path", async () => {
	startFix(root, "Normalize input");
	for (const marker of [
		`./${source}`,
		"`lib\\legacy.cjs`",
		...(process.platform === "win32" ? [source.toUpperCase()] : []),
	]) {
		write(testFile, originalTest.replace(source, marker));
		expect(editTarget(source).type).toBe("block");
		await characterizationStop(root, config(), runTest);
		expect(editTarget(source).type).toBe("allow");
	}
});

test("Quick Fix permits new files and requires genuinely passing linked tests for legacy files", async () => {
	startFix(root, "Normalize input");
	expect(editTarget(source)).toMatchObject({
		type: "block",
		reason: expect.stringContaining("characterization test"),
	});
	expect(editTarget("lib/new.cjs").type).toBe("allow");
	write(testFile, originalTest.replace("'a'));", "'b'));"));
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("must pass"),
	});
	expect(editTarget(source).type).toBe("block");
	write(testFile, originalTest);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("characterization verified"),
	});
	expect(editTarget(source).type).toBe("allow");
	write(testFile, `${originalTest}\n// Changed since verification.\n`);
	expect(editTarget(source).type).toBe("block");
	closeWork(root);
});

test("init needs tracked source and leaves no half-made project behind", () => {
	const empty = mkdtempSync(join(tmpdir(), "trume-inherit-empty-"));
	try {
		gitIn(empty, "init", "-q");
		writeFileSync(join(empty, "app.cjs"), legacy);
		expect(() => initProject(empty, settings)).toThrow("git add");
		expect(existsSync(join(empty, "trume", "project.yaml"))).toBe(false);
		expect(
			initProject(empty, { ...settings, mode: "idea" }).length,
		).toBeGreaterThan(0);
		expect(readProjectConfig(empty).mode).toBe("idea");
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});

test("rerunning init takes a pulled file as the new baseline but keeps an uncommitted edit", () => {
	write("lib/other.cjs", legacy);
	git("add", "--", "lib/other.cjs");
	git("commit", "-qm", "seed");
	initProject(root, settings);
	const inventory = () =>
		JSON.parse(readFileSync(join(root, ".trume/inherited-files.json"), "utf8"));
	const before = inventory();
	expect(Object.keys(before)).toContain("lib/other.cjs");
	// A pulled change to one file and a local edit to the other.
	write("lib/other.cjs", "module.exports = 2;\n");
	git("commit", "-qam", "pull");
	write(source, "module.exports = 3;\n");
	initProject(root, settings);
	expect(inventory()[source]).toBe(before[source]);
	expect(inventory()["lib/other.cjs"]).not.toBe(before["lib/other.cjs"]);
});

test("the first init records index additions and keeps committed versions of edited files", () => {
	const inventory = () =>
		JSON.parse(readFileSync(join(root, ".trume/inherited-files.json"), "utf8"));
	const committed = inventory()[source];
	git("commit", "-qm", "seed");
	write(source, "module.exports = 3;\n");
	write("lib/staged.cjs", legacy);
	git("add", "--", "lib/staged.cjs");
	write("lib/staged.cjs", "module.exports = 4;\n");
	rmSync(join(root, ".trume/inherited-files.json"));
	initProject(root, settings);
	expect(inventory()[source]).toBe(committed);
	expect(inventory()["lib/staged.cjs"]).toBe(committed);
});

test("an inventory path with a colon stays readable", () => {
	const path = join(root, ".trume/inherited-files.json");
	const files = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(
		path,
		JSON.stringify({ ...files, "lib/report:v2.cjs": "a".repeat(64) }),
	);
	expect(() => initProject(root, settings)).not.toThrow();
	expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toContain(source);
	writeFileSync(path, JSON.stringify({ "../outside.cjs": "a".repeat(64) }));
	expect(() => characterizationGuard(root, config(), state())(source)).toThrow(
		"The Inherit file inventory is invalid",
	);
});

test("baseline approval accepts exactly the backlog entries trume next can open", () => {
	fillBaseline("none");
	const backlog = (line: string) =>
		write(
			baselineFile,
			readFileSync(join(root, baselineFile), "utf8").replace(
				/^- .*F001.*$/m,
				line,
			),
		);
	const message = "list at least one F-numbered feature";
	backlog("- [ ] F001 Login");
	expect(baselineEvidence(root, "inherit").problems.join(" ")).not.toContain(
		message,
	);
	backlog("- F001");
	expect(baselineEvidence(root, "inherit").problems.join(" ")).toContain(
		message,
	);
});

test("a linked test reruns after a runner failure without repeating the message", async () => {
	write(testFile, originalTest);
	let calls = 0;
	const flaky: typeof runTest = async (...args) => {
		calls++;
		return calls === 1
			? { passed: false, output: "ECONNRESET" }
			: runTest(...args);
	};
	expect(await characterizationStop(root, config(), flaky)).toMatchObject({
		reason: expect.stringContaining("must pass"),
	});
	expect(await characterizationStop(root, config(), flaky)).toMatchObject({
		reason: expect.stringContaining("characterization verified"),
	});
	expect(calls).toBe(2);
	const proofs = state().characterized;
	const parent: RuntimeState = { attempts: {} };
	carryCharacterizationProofs(root, parent, proofs);
	expect(parent.characterized?.[source]?.[testFile]).toBeString();
	write(testFile, `${originalTest}\n// Edited after running.\n`);
	const other: RuntimeState = { attempts: {} };
	carryCharacterizationProofs(root, other, proofs);
	expect(characterizationGuard(root, config(), other)(source)).toBe(true);
});

test("linked tests cannot combine passes from different characterization commands", async () => {
	const alternate = "test/alternate.test.cjs";
	write(testFile, originalTest);
	write(alternate, originalTest);
	const project = "trume/project.yaml";
	const calls: string[] = [];
	const run: typeof runTest = async (command, _dir, _timeout, env) => {
		const path = env?.TRUME_CHARACTERIZATION_TEST ?? "";
		calls.push(path);
		return {
			passed: command.includes("--second") === (path === alternate),
			output: "characterization runner result",
		};
	};
	await characterizationStop(root, config(), run);
	expect(Object.keys(state().characterizationPasses ?? {})).toEqual([testFile]);
	calls.length = 0;
	write(
		project,
		"mode: inherit\ncommands:\n  characterize: node --test --second {test}\n",
	);
	expect(config().commands.characterize).toContain("--second");
	await characterizationStop(root, config(), run);
	expect(calls.sort()).toEqual([alternate, testFile]);
	expect(state().characterized?.[source]).toBeUndefined();
});

test("Stop spots unverified edits and does not accept tests on changed source", async () => {
	expect(statusReport(root)).toContain("BASELINE");
	write(source, "module.exports = (value) => value.toUpperCase();\n");
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining(
			"inherited files changed without valid evidence",
		),
	});
	write(testFile, originalTest);
	expect(await characterizationStop(root, config(), runTest)).toBeUndefined();
	expect(state().characterized).toBeUndefined();
	// A task that needs the file learns how to have the change accepted.
	updateState(stateFilePath(root), (state) => {
		state.task = {
			id: "T01",
			phase: "test",
			reqs: [],
			files: [source],
			baseTestSnapshots: {},
			lockedTests: {},
		};
	});
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("trume init --mode inherit"),
	});
});

test("characterization in a task preserves the red requirement-test phase", async () => {
	fillBaseline("none");
	approveBaseline(root);
	const project = "trume/project.yaml";
	write(
		project,
		readFileSync(join(root, project), "utf8").replace(
			"test: npm run test",
			"test: node --test",
		),
	);
	startTask(root, { id: "T01", reqs: ["REQ-1"], files: [source] });
	write(
		"test/requirement.test.cjs",
		`const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('REQ-1 uppercases input', () => assert.equal(require('../${source}')('a'), 'A'));\n`,
	);
	const stop = async () =>
		(await characterizationStop(root, config(), runTest)) ??
		(await verifyStop(
			{
				cli: "claude",
				cwd: root,
				kind: "stop",
				sessionId: "session",
				stopHookActive: false,
			},
			root,
		));
	expect(await stop()).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("in this task's Files"),
	});
	expect(await stop()).toEqual({ type: "allow" });
	expect(state().task?.phase).toBe("test");
	write(testFile, originalTest);
	expect(await stop()).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("task's red tests"),
	});
	expect(state().task?.phase).toBe("test");
	expect(editTarget(source)).toMatchObject({
		type: "block",
		reason: expect.stringContaining("step TEST"),
	});
	rmSync(join(root, "test/requirement.test.cjs"));
	write(
		testFile,
		originalTest +
			"test('REQ-1 uppercases a plain value', () => assert.equal(trim('a'), 'A'));\n",
	);
	expect(await stop()).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("tests fail as expected"),
	});
	expect(state().task?.phase).toBe("code");
	write(
		source,
		"module.exports = (value) => value === 'a' ? 'A' : value.trim();\n",
	);
	await stop();
	expect(state().characterized?.[source]?.[testFile]).toBe(
		hashFileOf(testFile),
	);
	updateState(stateFilePath(root), (current) => {
		if (!current.task) throw new Error("Expected T01");
		current.task.phase = "done";
	});
	startTask(root, { id: "T02", reqs: ["REQ-2"], files: [source] });
	expect(await characterizationStop(root, config(), runTest)).toBeUndefined();
});

test("sequential characterization of two inherited files in one test file keeps both proofs valid", async () => {
	const second = "lib/second.cjs";
	write(second, "module.exports = (value) => value.toLowerCase();\n");
	git("add", "--", second);
	initProject(root, { ...settings, force: true });
	const project = "trume/project.yaml";
	write(
		project,
		readFileSync(join(root, project), "utf8").replace(
			"commands:\n",
			"commands:\n  characterize: node --test {test}\n",
		),
	);
	fillBaseline("none");
	approveBaseline(root);
	startTask(root, { id: "T01", reqs: ["REQ-1"], files: [source, second] });

	write(testFile, originalTest);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining(`verified for ${source}`),
	});

	const bothTests =
		`// trume-characterizes: ${second}\n` +
		originalTest +
		`const lower = require('../${second}');\n` +
		"test('preserves lowercasing', () => assert.equal(lower('A'), 'a'));\n";
	write(testFile, bothTests);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining(`verified for ${second}`),
	});

	write(
		testFile,
		bothTests +
			"test('REQ-1 uppercases a plain value', () => assert.equal(trim('a'), 'A'));\n",
	);
	expect(await characterizationStop(root, config(), runTest)).toBeUndefined();
});

test("an unrelated edit does not prevent a valid focused characterization", async () => {
	write(
		"package.json",
		JSON.stringify({ scripts: { test: "node --test test/smoke.test.cjs" } }),
	);
	write("test/smoke.test.cjs", "require('node:test')('smoke', () => {});\n");
	write(
		testFile,
		`${originalTest}\nthrow new Error('only the linked test fails');\n`,
	);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("must pass"),
	});
	expect(editTarget(source).type).toBe("block");
	write(testFile, originalTest);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("characterization verified"),
	});
	expect(editTarget(source).type).toBe("allow");
});

test("evaluation can reverify a changed characterization test on committed source", async () => {
	write(testFile, originalTest);
	await characterizationStop(root, config(), runTest);
	expect(editTarget(source).type).toBe("allow");
	write(source, "module.exports = (value) => value.trim().toLowerCase();\n");
	git("add", "--", source, testFile);
	git("commit", "-qm", "Record the verified behavior change");
	updateState(stateFilePath(root), (current) => {
		current.feature = {
			id: "F001",
			name: "Demo",
			route: "feature",
			phase: "evaluate",
		};
	});
	write(testFile, originalTest.replace("trim(' a ')", "trim(' A ')"));
	expect(editTarget(source).type).toBe("block");
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("characterization verified"),
	});
	expect(editTarget(source).type).toBe("allow");
});

test("REQ-7 a test file that two merged tasks extended can verify its source again", async () => {
	write(testFile, originalTest);
	await characterizationStop(root, config(), runTest);
	const proofs = state().characterized;
	write(source, "module.exports = (value) => value.trim().toLowerCase();\n");
	write(testFile, `${originalTest}// both tasks\n`);
	git("add", "--", source, testFile);
	git("commit", "-qm", "Merge two tasks");
	updateState(stateFilePath(root), (current) => {
		delete current.characterized;
		carryCharacterizationProofs(root, current, proofs);
	});
	expect(editTarget(source).type).toBe("block");
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("characterization verified"),
	});
	expect(editTarget(source).type).toBe("allow");
});

test("reopening TEST preserves characterization first verified in CODE", async () => {
	startTask(root, { id: "T01", reqs: ["REQ-1"], files: [source] });
	updateState(stateFilePath(root), (current) => {
		if (!current.task) throw new Error("Expected T01");
		current.task.phase = "code";
	});
	write(testFile, originalTest);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("characterization verified"),
	});
	write(source, "module.exports = (value) => value.toUpperCase();\n");
	reopenTest(root, "add a requirement test");
	write(testFile, `${originalTest}// REQ-1\n`);
	expect(await characterizationStop(root, config(), runTest)).toBeUndefined();
});

test("a requirement test locked by the task keeps the characterization", () => {
	const hash = (text: string) =>
		new Bun.CryptoHasher("sha256").update(text).digest("hex");
	mkdirSync(join(root, ".trume"), { recursive: true });
	mkdirSync(join(root, "lib"), { recursive: true });
	mkdirSync(join(root, "test"), { recursive: true });
	writeFileSync(join(root, source), legacy);
	writeFileSync(join(root, testFile), originalTest);
	writeFileSync(
		join(root, ".trume/inherited-files.json"),
		`${JSON.stringify({ [source]: hash(legacy) })}\n`,
	);
	const config = readProjectConfig(root);
	const proved = hashFileOf(testFile);
	const withRequirement = `${originalTest}// REQ-1 red test\n`;
	writeFileSync(join(root, testFile), withRequirement);
	const state = (locked: Record<string, string>) =>
		({
			attempts: {},
			characterized: { [source]: { [testFile]: proved } },
			task: {
				id: "T01",
				phase: "code",
				reqs: ["REQ-1"],
				baseTestSnapshots: {},
				lockedTests: locked,
			},
		}) as Parameters<typeof characterizationGuard>[2];
	expect(characterizationGuard(root, config, state({}))(source)).toBe(true);
	expect(
		characterizationGuard(
			root,
			config,
			state({ [testFile]: hashFileOf(testFile) }),
		)(source),
	).toBe(false);
});

function hashFileOf(file: string): string {
	return hashFile(join(root, file));
}

const commit = (message: string) => git("commit", "-qm", message);
const inventoryOf = (dir: string) =>
	JSON.parse(readFileSync(join(dir, ".trume/inherited-files.json"), "utf8"));
const sha = (text: string) =>
	new Bun.CryptoHasher("sha256").update(text).digest("hex");

test("a pulled change to characterized source needs its tests to run again", async () => {
	write(testFile, originalTest);
	git("add", "--", testFile);
	commit("seed");
	await characterizationStop(root, config(), runTest);
	expect(editTarget(source).type).toBe("allow");
	write(source, "module.exports = (value) => value.trimStart();\n");
	git("add", "--", source);
	commit("pull");
	initProject(root, settings);
	expect(state().characterized?.[source]).toBeUndefined();
	expect(editTarget(source).type).toBe("block");
});

test("rerunning init keeps a file inherited while its deletion is only staged", () => {
	write("lib/other.cjs", legacy);
	git("add", "--", "lib/other.cjs");
	commit("seed");
	initProject(root, settings);
	const before = inventoryOf(root)["lib/other.cjs"];
	expect(before).toBeDefined();
	git("rm", "-q", "--", "lib/other.cjs");
	initProject(root, settings);
	expect(inventoryOf(root)["lib/other.cjs"]).toBe(before);
	commit("remove");
	initProject(root, settings);
	expect(inventoryOf(root)["lib/other.cjs"]).toBeUndefined();
});

test("a proof does not carry over to new code at the path of a removed file", async () => {
	write(testFile, originalTest);
	git("add", "--", testFile);
	commit("seed");
	await characterizationStop(root, config(), runTest);
	expect(editTarget(source).type).toBe("allow");
	git("rm", "-q", "--", source);
	commit("remove");
	initProject(root, settings);
	expect(state().characterized?.[source]).toBeUndefined();
	write(source, "module.exports = (value) => value.trimEnd();\n");
	git("add", "--", source);
	commit("rewrite");
	initProject(root, settings);
	expect(editTarget(source).type).toBe("block");
});

test("init in a subfolder keeps an edited file at its committed version", () => {
	const web = join(root, "apps/web");
	write("apps/web/src/cart.cjs", "module.exports = 1;\n");
	write("src/cart.cjs", "module.exports = 'root';\n");
	git("add", "--", "apps/web/src/cart.cjs", "src/cart.cjs");
	commit("seed");
	write("apps/web/src/cart.cjs", "module.exports = 2;\n");
	initProject(web, settings);
	expect(inventoryOf(web)["src/cart.cjs"]).toBe(sha("module.exports = 1;\n"));
});

test("D12: REQ-7 first characterization accepts only a clean CRLF checkout", async () => {
	write(".gitattributes", "*.cjs text eol=crlf\n");
	git("add", "--", ".gitattributes", source);
	commit("legacy");
	const child = join(root, ".trume", "child");
	git("worktree", "add", "--detach", child);
	expect(readFileSync(join(child, source), "utf8")).toBe(
		legacy.replaceAll("\n", "\r\n"),
	);
	mkdirSync(join(child, "test"));
	writeFileSync(join(child, testFile), originalTest);
	mkdirSync(join(child, ".trume"));
	updateState(stateFilePath(child), (state) => {
		state.parent = { root, branch: "main", task: "T01" };
	});
	write(source, legacy.replaceAll("\n", "\r\n"));
	expect(await characterizationStop(child, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("changed without valid characterization"),
	});
	write(source, legacy);
	expect(await characterizationStop(child, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("characterization verified"),
	});
});

test("a restored CRLF checkout matches its recorded version", () => {
	write(".gitattributes", "*.cjs text eol=crlf\n");
	git("add", "--", ".gitattributes", source);
	commit("seed");
	rmSync(join(root, source));
	git("checkout", "--", source);
	const clean = hashFileOf(source);
	write(source, "module.exports = 3;\r\n");
	rmSync(join(root, ".trume/inherited-files.json"));
	initProject(root, settings);
	git("checkout", "--", source);
	expect(hashFileOf(source)).toBe(clean);
	expect(inventoryOf(root)[source]).toBe(clean);
});

test("reports progress at each Stop until all linked tests can run", async () => {
	const files = [
		testFile,
		"test/legacy-more.test.cjs",
		"test/legacy-last.test.cjs",
	];
	for (const file of files) write(file, originalTest);
	const project = config();
	const calls: string[] = [];
	const now = Date.now;
	let elapsed = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now() + elapsed);
	const slow: typeof runTest = async (command, dir, timeout, env) => {
		calls.push(env?.TRUME_CHARACTERIZATION_TEST ?? "");
		const result = await runTest(command, dir, timeout, env);
		elapsed += project.commands.timeout * 1000;
		return result;
	};
	try {
		for (const remaining of [2, 1]) {
			expect(await characterizationStop(root, project, slow)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining(`${remaining} linked`),
			});
			expect(calls).toHaveLength(files.length - remaining);
		}
		expect(await characterizationStop(root, project, slow)).toMatchObject({
			reason: expect.stringContaining("characterization verified"),
		});
		expect(calls.sort()).toEqual(files.sort());
	} finally {
		clock.mockRestore();
	}
});

test("linked tests that passed before a timeout do not run again", async () => {
	const second = "test/legacy-more.test.cjs";
	write(testFile, originalTest);
	write(second, originalTest);
	const calls: string[] = [];
	let stop = 0;
	const slow: typeof runTest = async (command, dir, timeout, env) => {
		const test = env?.TRUME_CHARACTERIZATION_TEST ?? "";
		calls.push(test);
		// The first stop runs out of time on whichever test runs second.
		if (stop === 1 && calls.length === 2)
			return { passed: false, problem: "timed out", output: "" };
		return runTest(command, dir, timeout, env);
	};
	stop = 1;
	expect(await characterizationStop(root, config(), slow)).toMatchObject({
		reason: expect.stringContaining("must pass"),
	});
	stop = 2;
	expect(await characterizationStop(root, config(), slow)).toMatchObject({
		reason: expect.stringContaining("characterization verified"),
	});
	expect(calls.length).toBe(3);
	expect(new Set(calls).size).toBe(2);
});
