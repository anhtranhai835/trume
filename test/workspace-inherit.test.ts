import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	approveBaseline,
	baselineEvidence,
	baselineFile,
	baselineStop,
} from "../src/core/baseline.ts";
import {
	characterizationGuard,
	characterizationStop,
} from "../src/core/characterize.ts";
import { startFeature, startFix } from "../src/core/feature.ts";
import { approveDoc, approveFeature } from "../src/core/feature-approval.ts";
import { featureStop } from "../src/core/feature-stop.ts";
import { featureTaskStop } from "../src/core/feature-tasks.ts";
import { stagePath } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { runTest } from "../src/core/test-runner.ts";
import { guard } from "../src/hooks/guard.ts";
import { initProject } from "../src/install/init.ts";

let fixture: string;

import { git as gitIn } from "./fixtures/git.ts";
import {
	completedArchitecture,
	decisions,
	deliveryRow,
	mockPassingDelivery,
	setDeliveryRemote,
	specSections,
} from "./fixtures/spec.ts";

let root: string;
let deliveryProof: ReturnType<typeof mockPassingDelivery> | undefined;
const project = "trume/project.yaml";
const source = "src/legacy.cjs";
const legacy = "module.exports = (value) => value.trim();\n";
const testFile = "test/legacy behavior.test.cjs";
const inherit = { mode: "inherit", language: "English", force: false } as const;
const read = (file: string) => readFileSync(join(root, file), "utf8");
const config = () => readProjectConfig(root);
const state = () => readState(stateFilePath(root));
const feature = () => state().feature;
const hash = (content: string) =>
	createHash("sha256").update(content).digest("hex");
const inventory = (): Record<string, string> =>
	JSON.parse(read(".trume/inherited-files.json"));

function write(file: string, content: string) {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), content);
}

function edit(file: string, pairs: [string, string][]) {
	write(
		file,
		pairs.reduce((text, [from, to]) => text.replace(from, to), read(file)),
	);
}

const git = (repo: string, ...args: string[]) =>
	gitIn(join(root, repo), ...args);

function editTarget(file: string) {
	const currentConfig = config();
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
			readOnly: currentConfig.readOnly,
			...(currentConfig.mode === "inherit" && {
				needsCharacterization: characterizationGuard(
					root,
					currentConfig,
					currentState,
				),
			}),
		},
	);
}

const linkedTest = (repo: string, expected = "a") =>
	`// trume-characterizes: ${repo}/${source}\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst trim = require('../${source}');\ntest('preserves trimming', () => assert.equal(trim(' a '), '${expected}'));\n`;

beforeEach(() => {
	fixture = mkdtempSync(join(tmpdir(), "trume-workspace-inherit-"));
	root = join(fixture, "workspace");
	for (const repo of ["api", "web"]) {
		write(`${repo}/${source}`, legacy);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "seed");
	}
});

afterEach(() => {
	deliveryProof?.mockRestore();
	deliveryProof = undefined;
	rmSync(fixture, { recursive: true, force: true });
});

test("init writes one workspace-relative inventory for all child repos", () => {
	initProject(root, inherit);
	expect(config()).toMatchObject({
		mode: "inherit",
		paths: { source: ["**"] },
		repos: {
			api: { path: "api", commands: {} },
			web: { path: "web", commands: {} },
		},
	});
	expect(inventory()).toEqual({
		[`api/${source}`]: hash(legacy),
		[`web/${source}`]: hash(legacy),
	});
});

test("init names a configured repo without a Git checkout", () => {
	mkdirSync(join(root, "missing"));
	write(
		project,
		"mode: inherit\nrepos:\n  api:\n    path: api\n  missing:\n    path: missing\n",
	);
	expect(() => initProject(root, inherit)).toThrow(
		/accessible Git checkout.*missing/,
	);
	expect(existsSync(join(root, ".trume/inherited-files.json"))).toBe(false);
});

test("init reports when none of the repos has tracked source that matches paths.source", () => {
	initProject(root, inherit);
	edit(project, [['source: ["**"]', 'source: ["nonexistent/**"]']]);
	expect(() => initProject(root, inherit)).toThrow(
		"Git tracks no existing source files",
	);
});

test("the guard opens after a passing linked test run with the test repo's command or workspace fallback", async () => {
	initProject(root, inherit);
	startFix(root, "Normalize input");
	for (const repo of ["api", "web"])
		expect(editTarget(`${repo}/${source}`)).toMatchObject({
			type: "block",
			reason: expect.stringContaining("characterization test"),
		});
	write(
		"api/record.cjs",
		`const { appendFileSync } = require('node:fs');
const { resolve } = require('node:path');
const [log, test] = process.argv.slice(2);
appendFileSync(log, JSON.stringify([process.cwd(), test]) + '\\n');
require(resolve(test));
`,
	);
	edit(project, [
		[
			"    path: api\n",
			"    path: api\n    commands:\n      characterize: node record.cjs ../runs.txt {test}\n",
		],
	]);
	write(`api/${testFile}`, linkedTest("api", "wrong"));
	write(
		`web/${testFile}`,
		`${linkedTest("web")}// trume-characterizes: api/${source}\ntest('preserves API trimming', () => assert.equal(require('../../api/${source}')(' a '), 'a'));\n`,
	);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("set commands.characterize"),
	});
	edit(project, [
		[
			"commands:\n  timeout: 300",
			"commands:\n  characterize: node api/record.cjs runs.txt {test}\n  timeout: 300",
		],
	]);
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining(
			`characterization verified for web/${source}`,
		),
	});
	expect(
		read("runs.txt")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual([
		[join(root, "api"), testFile],
		[join(root, "api"), testFile],
		[root, `web/${testFile}`],
	]);
	expect(editTarget(`api/${source}`).type).toBe("block");
	expect(editTarget(`web/${source}`).type).toBe("allow");
	write(`api/${testFile}`, linkedTest("api"));
	await characterizationStop(root, config(), runTest);
	expect(editTarget(`api/${source}`).type).toBe("allow");
	write(`api/${testFile}`, `${linkedTest("api")}\n// Edited.\n`);
	expect(editTarget(`api/${source}`).type).toBe("block");
});

test("Stop asks for commands.characterize when a linked test has no command", async () => {
	initProject(root, inherit);
	write(`api/${testFile}`, linkedTest("api"));
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining("set commands.characterize"),
	});
});

test("rerunning init uses each repo's own HEAD to distinguish clean and dirty source", () => {
	initProject(root, inherit);
	const pulled = "module.exports = (value) => value.trim().toUpperCase();\n";
	write(`web/${source}`, pulled);
	git("web", "commit", "-qam", "pull");
	write(`api/${source}`, "module.exports = () => 'dirty';\n");
	initProject(root, inherit);
	expect(inventory()).toEqual({
		[`api/${source}`]: hash(legacy),
		[`web/${source}`]: hash(pulled),
	});
});

test("rerunning init preserves the inventory when Git cannot diff a repo's HEAD", () => {
	initProject(root, inherit);
	const before = inventory();
	const head = git("web", "rev-parse", "HEAD");
	write(`web/${source}`, "module.exports = () => 'dirty';\n");
	write("web/.git/HEAD", `${"1".repeat(head.length)}\n`);
	expect(() => initProject(root, inherit)).toThrow(
		/accessible Git checkout.*web/,
	);
	expect(inventory()).toEqual(before);
});

test("Stop rechecks evolved source against HEAD separately in each repo", async () => {
	initProject(root, inherit);
	edit(project, [
		[
			"commands:\n  timeout: 300",
			"commands:\n  characterize: node --test {test}\n  timeout: 300",
		],
	]);
	for (const repo of ["api", "web"])
		write(`${repo}/${testFile}`, linkedTest(repo));
	await characterizationStop(root, config(), runTest);
	for (const repo of ["api", "web"]) {
		expect(editTarget(`${repo}/${source}`).type).toBe("allow");
		write(
			`${repo}/${source}`,
			"module.exports = (value) => value.trim().toUpperCase();\n",
		);
		write(`${repo}/${testFile}`, linkedTest(repo, "A"));
	}
	git("web", "commit", "-qam", "uppercase");
	expect(await characterizationStop(root, config(), runTest)).toMatchObject({
		reason: expect.stringContaining(
			`characterization verified for web/${source}`,
		),
	});
	expect(editTarget(`api/${source}`).type).toBe("block");
	expect(editTarget(`web/${source}`).type).toBe("allow");
});

test("a workspace migration protects the legacy sibling and closes after parity and cutover approval", async () => {
	write(`../legacy/${source}`, legacy);
	git("../legacy", "init", "-q", "-b", "main");
	git("../legacy", "add", ".");
	git("../legacy", "commit", "-qm", "legacy");
	initProject(root, { ...inherit, mode: "migration" });
	expect(config()).toMatchObject({
		mode: "migration",
		repos: { api: { path: "api" }, web: { path: "web" } },
	});
	edit(project, [
		["readOnly: []", 'readOnly: ["../legacy"]'],
		[
			"    path: api\n",
			"    path: api\n    commands:\n      test: node --test test/legacy.test.cjs\n",
		],
		[
			"    path: web\n",
			"    path: web\n    commands:\n      test: node --test test/legacy.test.cjs\n",
		],
	]);
	write("web/test/legacy.test.cjs", linkedTest("web"));
	// The web check is part of the workspace baseline, before the feature.
	git("web", "add", "test/legacy.test.cjs");
	git("web", "commit", "-qm", "test: record existing web behavior");
	expect(editTarget(`../legacy/${source}`)).toMatchObject({
		type: "block",
		reason: expect.stringContaining("readOnly"),
	});
	expect(editTarget(`api/${source}`).type).toBe("allow");
	const base = "trume/00-baseline";
	for (const template of [
		"baseline",
		"unit-map",
		"legacy-semantics",
		"deviation-log",
	])
		expect(existsSync(join(root, base, `${template}.md`))).toBe(true);
	edit(`${base}/baseline.md`, [
		["## Legacy System\n", "## Legacy System\n\nLegacy trimming.\n"],
		["## Target System\n", "## Target System\n\nAPI trimming.\n"],
		[
			"## Migration Strategy\n",
			"## Migration Strategy\n\nShadow, then switch.\n",
		],
		["## Parity Rules\n", "## Parity Rules\n\nSame output.\n"],
		[
			"| --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- |\n| F001 | Migrate input | trim | no | — |",
		],
	]);
	edit(`${base}/unit-map.md`, [
		[
			"| --- | --- | --- | --- | --- | --- |",
			`| --- | --- | --- | --- | --- | --- |\n| trim | function | Trim input | ../legacy/${source} | F001 | planned |`,
		],
	]);
	write(
		`${base}/legacy-semantics.md`,
		`${read(`${base}/legacy-semantics.md`)}\n| LS-001 | Trims spaces | Trims spaces | Preserve trimming | ../legacy/${source} |\n`,
	);
	approveBaseline(root);
	write("trume/architecture.md", completedArchitecture);
	const started = startFeature(root, "Migrate input");
	const dir = stagePath(started, "implement");
	expect(feature()?.migrationUnits).toEqual(["trim"]);
	for (const name of ["research", "brainstorm", "grill"] as const) {
		expect(feature()?.phase).toBe(name);
		const file = stagePath(started, name);
		write(
			file,
			read(file)
				.replace(/<!--[\s\S]*?-->/g, "Trim inputs in the API.")
				.replace(
					/## Decisions[\s\S]*?(?=^## )/m,
					`## Decisions\n${decisions}\n\n`,
				),
		);
		featureStop(root);
	}
	write(
		stagePath(started, "spec"),
		"## Goal\nPreserve input normalization.\n\n## Requirements\n- REQ-1: Trim whitespace.\n\n## Out of Scope\nNone.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	approveDoc(root, "F001", "spec");
	featureStop(root);
	write(
		stagePath(started, "plan"),
		`## Tasks\n\n### T01 Normalize input\n- REQ: REQ-1\n- Files: api/${source}\n- [x] Edge REQ-1 [Input] spaces only => empty string\n`,
	);
	updateState(stateFilePath(root), (state) => {
		delete state.feature?.layeredPlan;
	});
	expect(featureStop(root)).toMatchObject({
		reason: expect.stringContaining("legacy behavior"),
	});
	const [unitDir] = readdirSync(join(root, dir));
	const evidence = `${dir}/${unitDir}`;
	edit(evidence, [
		["| Legacy | | | |", "| Legacy | v1 | local | en |"],
		["## Steps\n", "## Steps\n\nPass a padded string.\n"],
		[
			"## Legacy Result\n",
			"## Legacy Result\n\nReturns the string without padding.\n",
		],
		[
			"- Legacy run:",
			"- Legacy run: Node returned the string without padding.",
		],
	]);
	featureStop(root);
	expect(feature()?.phase).toBe("implement");
	write(
		"api/test/legacy.test.cjs",
		`// REQ-1\n${linkedTest("api")}\nconsole.log("TRUME_PARITY_PASS api/test/legacy.test.cjs");\n`,
	);
	// The plan task has passed review. Exercise the real workspace evaluation and cutover.
	updateState(stateFilePath(root), (latest) => {
		if (!latest.feature) throw new Error("Expected an active feature");
		latest.feature.phase = "evaluate";
		latest.feature.testReqs = { "api/test/legacy.test.cjs": ["REQ-1"] };
		latest.feature.tasks = latest.feature.tasks?.map((task) => ({
			...task,
			done: true,
		}));
	});
	expect(await featureTaskStop(root, "s1", config())).toMatchObject({
		reason: expect.stringContaining("Target Result"),
	});
	edit(evidence, [
		["| New | | | |", "| New | v1 | local | en |"],
		[
			"## Target Result\n",
			"## Target Result\n\nReturns the string without padding.\n",
		],
		["- Automated test:", "- Automated test: api/test/legacy.test.cjs"],
		["## Verdict\n", "## Verdict\n\nSame output.\n"],
		["## Cutover Grill\n", "## Cutover Grill\n\nSwitch callers to the API.\n"],
		[
			"## Rollback\n",
			"## Rollback\n\nRoute callers back to the legacy service.\n",
		],
		["status: draft", "status: done"],
		["verdict: pending", "verdict: matches-legacy"],
	]);
	const report = stagePath(started, "evaluation");
	await featureTaskStop(root, "s1", config());
	write(
		report,
		read(report).replace(
			"\n\n## Requirements",
			`${deliveryRow("1234567")}\n## Requirements`,
		),
	);
	// A row for a repo outside the workspace is not delivery evidence.
	expect(await featureTaskStop(root, "s1", config())).toMatchObject({
		reason: expect.stringContaining("not a workspace repo"),
	});
	expect(feature()?.phase).toBe("evaluate");
	// The row names the api commit that holds the shipped code.
	git("api", "add", "-A");
	git("api", "commit", "-qm", "ship");
	setDeliveryRemote(join(root, "api"), "api");
	deliveryProof = mockPassingDelivery();
	write(
		report,
		read(report).replace(
			deliveryRow("1234567").trim(),
			deliveryRow(git("api", "rev-parse", "HEAD"), "api").trim(),
		),
	);
	expect(await featureTaskStop(root, "s1", config())).toMatchObject({
		reason: expect.stringContaining("approve F001 cutover"),
	});
	expect(approveFeature(root, ["F001", "cutover"])).toContain(
		"approved migration cutover",
	);
	expect(await featureTaskStop(root, "s1", config())).toMatchObject({
		reason: expect.stringContaining("F001 is closed"),
	});
	expect(feature()?.phase).toBe("closed");
	expect(read(stagePath(started, "evaluation"))).toContain("Approved by user");
}, 30_000);

test("a workspace inherit baseline accepts a non-empty DESIGN.md in a child repo", () => {
	initProject(root, inherit);
	expect(read(baselineFile)).toContain("<ui-repo>/DESIGN.md");
	edit(baselineFile, [
		["## Stack and Commands\n", "## Stack and Commands\n\nNode.js.\n"],
		["## Module Map\n", "## Module Map\n\napi and web.\n"],
		["## Existing Test State\n", "## Existing Test State\n\nNo tests yet.\n"],
		["## Tech Debt and Risks\n", "## Tech Debt and Risks\n\nUntested code.\n"],
		["## UI Inventory\n", "## UI Inventory\n\n- UI: present\n"],
		["## Feature Backlog\n", "## Feature Backlog\n\n- F001: Refresh UI.\n"],
	]);
	expect(baselineEvidence(root, "inherit").problems.join(" ")).toContain(
		"<repo>/DESIGN.md",
	);
	expect(() => approveBaseline(root)).toThrow("DESIGN.md");

	// A comment-only repo DESIGN.md does not count as UI evidence.
	write("api/DESIGN.md", "<!-- placeholder -->\n");
	expect(baselineEvidence(root, "inherit").problems.join(" ")).toContain(
		"<repo>/DESIGN.md",
	);

	write("web/DESIGN.md", "# Web UI\n\nCompact controls.\n");
	const proof = baselineEvidence(root, "inherit");
	expect(proof.problems).toEqual([]);
	expect(proof.targets).toEqual([baselineFile, "web/DESIGN.md"]);
	expect(baselineStop(root)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining(`${baselineFile} and web/DESIGN.md`),
	});

	const reviewer = {
		cli: "codex",
		sessionId: "main",
		agentId: "workspace-baseline-review",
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
			lastMessage: `Reviewed: ${baselineFile} and web/DESIGN.md\nVERDICT: pass`,
		},
		root,
	);
	expect(state().documentReviews?.[baselineFile]).toBe(proof.version);
	approveBaseline(root);

	write("web/DESIGN.md", "# Web UI\n\nSpacious controls.\n");
	expect(baselineEvidence(root, "inherit").version).not.toBe(proof.version);
	expect(() => startFeature(root, "Refresh UI")).toThrow("approve baseline");

	write("DESIGN.md", "# Existing UI\n\nCompact controls.\n");
	updateState(stateFilePath(root), (latest) => {
		latest.baselineApproval = hash(
			JSON.stringify([read(baselineFile), read("DESIGN.md")]),
		);
	});
	expect(() => startFeature(root, "Refresh UI")).toThrow("approve baseline");
});
