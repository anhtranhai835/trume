import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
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
import { baselineFile } from "../src/core/baseline.ts";
import * as featureState from "../src/core/feature.ts";
import {
	approveDoc,
	approveFeature,
	reviseFeature,
} from "../src/core/feature-approval.ts";
import {
	cutoverEvidence,
	staleDeliveryRows,
} from "../src/core/feature-evaluation.ts";
import { featureStop } from "../src/core/feature-stop.ts";
import { featureTaskStop, startNextTask } from "../src/core/feature-tasks.ts";
import { parityDirectory, stagePath } from "../src/core/layout.ts";
import { legacyEvidence } from "../src/core/migration-parity.ts";
import { parsePlan } from "../src/core/plan.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { startTask } from "../src/core/task.ts";
import { initProject } from "../src/install/init.ts";
import { runCli } from "./fixtures/cli.ts";
import { commitAll, git, headCommit } from "./fixtures/git.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";

import {
	completedArchitecture,
	decisions,
	deliveryRow,
	mockPassingDelivery,
	setDeliveryRemote,
	specSections,
} from "./fixtures/spec.ts";

const { startFeature } = featureState;
let root: string;
let delivery: ReturnType<typeof mockPassingDelivery> | undefined;
const read = (file: string) => readFileSync(join(root, file), "utf8");
function write(file: string, body: string) {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), body);
}
const feature = () => readState(stateFilePath(root)).feature;
const edit = (file: string, pairs: [string, string][]) =>
	write(
		file,
		pairs.reduce((text, [from, to]) => text.replace(from, to), read(file)),
	);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-migration-flow-"));
	initProject(root, { mode: "migration", language: "English", force: false });
	const base = "trume/00-baseline";
	write("trume/architecture.md", completedArchitecture);
	write("src/legacy.ts", "export {};\n");
	edit(`${base}/baseline.md`, [
		["## Legacy System\n", "## Legacy System\n\nA PHP billing job.\n"],
		["## Target System\n", "## Target System\n\nA Node billing job.\n"],
		[
			"## Migration Strategy\n",
			"## Migration Strategy\n\nShadow, then switch.\n",
		],
		["## Parity Rules\n", "## Parity Rules\n\nSame invoice rows.\n"],
		[
			"| --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- |\n| F001 | Migrate billing | bill | no | — |",
		],
	]);
	edit(`${base}/unit-map.md`, [
		[
			"| --- | --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- | --- |\n| bill | job | Invoice rows | billing.php | F001 | planned |",
		],
	]);
	write(
		`${base}/legacy-semantics.md`,
		`${read(`${base}/legacy-semantics.md`)}\n| LS-001 | Rounds down | Round to nearest | Truncate cents | billing.php |\n`,
	);
	approveFeature(root, ["baseline"]);
	write(
		"trume/project.yaml",
		`${read("trume/project.yaml")}\n`.replace(
			/^commands:.*$/m,
			"commands:\n  test: node --test test/bill.test.js",
		),
	);
});
afterEach(() => {
	delivery?.mockRestore();
	delivery = undefined;
	rmSync(root, { recursive: true, force: true });
});

test("a migration feature opens only as its backlog row, with that row's units", () => {
	expect(() => startFeature(root, "Billing")).toThrow(
		'"Billing" is not in the migration backlog. Open one of: F001 Migrate billing.',
	);
	expect(feature()).toBeUndefined();
	expect(startFeature(root, "migrate billing")?.id).toBe("F001");
	expect(feature()?.migrationUnits).toEqual(["bill"]);
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "brainstorm";
	});
	expect(featureState.closeWork(root)).toContain("paused feature F001");
	expect(startFeature(root, "Migrate billing")).toMatchObject({
		id: "F001",
		phase: "brainstorm",
		migrationUnits: ["bill"],
	});
});

test.each(["resume", "revision"] as const)(
	"a migration %s picks up units from the newly approved baseline",
	(action) => {
		const started = startFeature(root, "Migrate billing");
		if (action === "resume") {
			expect(featureState.closeWork(root)).toContain("paused feature F001");
		} else {
			updateState(stateFilePath(root), (state) => {
				if (!state.feature) throw new Error("Expected a feature");
				state.feature.phase = "closed";
			});
		}
		edit(baselineFile, [["| bill | no |", "| bill, tax | no |"]]);
		const map = "trume/00-baseline/unit-map.md";
		edit(map, [
			[
				"| bill | job | Invoice rows | billing.php | F001 | planned |",
				"| bill | job | Invoice rows | billing.php | F001 | planned |\n| tax | job | Tax rows | tax.php | F001 | planned |",
			],
		]);
		approveFeature(root, ["baseline"]);
		if (action === "resume") startFeature(root, "Migrate billing");
		else reviseFeature(root);
		expect(feature()?.migrationUnits).toEqual(["bill", "tax"]);
		expect(readdirSync(join(root, parityDirectory(started)))).toContainEqual(
			expect.stringMatching(/^unit-tax-/),
		);
	},
);

test("E1: REQ-1 TC-1 needs fresh TEST after migration reassignment and revision", () => {
	const started = startFeature(root, "Migrate billing");
	write(
		stagePath(started, "spec"),
		"## Goal\nBilling.\n\n## Requirements\n- REQ-1: Write invoices.\n\n## Out of Scope\nNone.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	approveDoc(root, "F001", "spec");
	const plan = layeredLoginPlan
		.replaceAll("- [ ]", "- [x]")
		.replace(
			"\n\n## Tasks",
			"\n| TC-2 | REQ-1 | Login | invalid login | deny access | T02 |\n\n## Tasks",
		)
		.concat(
			"\n### T02 Errors\n- REQ: REQ-1\n- Files: src/errors.ts\n- Tests: TC-2\n- Path: login\n- Interfaces: None.\n- [x] Edge REQ-1 [Input] invalid login => deny access\n",
		);
	const testReqs = { "test/login.test.ts": ["REQ-1"] };
	const sibling = { "test/errors.test.ts": ["REQ-1"] };
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature = {
			...state.feature,
			phase: "evaluate",
			migrationUnits: ["old-bill"],
			testReqs: { ...testReqs, ...sibling },
			tasks: parsePlan(plan, ["REQ-1"], true).tasks.map((task) => ({
				...task,
				done: true,
				testReqs: task.id === "T01" ? testReqs : sibling,
			})),
		};
		state.task = {
			id: "F001-T01",
			phase: "done",
			reqs: ["REQ-1"],
			reviewStatus: "approved",
			lockedTests: {},
			baseTestSnapshots: {},
			testReqs,
		};
	});
	featureState.closeWork(root);
	expect(startFeature(root, "Migrate billing").phase).toBe("plan");
	const dir = parityDirectory(started);
	edit(`${dir}/${readdirSync(join(root, dir))[0]}`, [
		["| Legacy | | | |", "| Legacy | clerk | june | en |"],
		["## Steps\n", "## Steps\n\nBill account 7.\n"],
		["## Legacy Result\n", "## Legacy Result\n\nOne invoice row.\n"],
		["- Legacy run:", "- Legacy run: php billing.php 7 printed one row."],
	]);
	write(
		stagePath(started, "plan"),
		plan.replace("| create session |", "| require MFA |"),
	);
	approveDoc(root, "F001", "plan");
	featureStop(root, "plan", true);
	expect(feature()?.testReqs).toEqual(sibling);
	expect(startNextTask(root, "next")).toContain("starting task T01");
	expect(readState(stateFilePath(root)).task?.phase).toBe("test");
});

test("init refuses to switch an open non-migration feature into migration", () => {
	initProject(root, {
		mode: "idea",
		language: "English",
		force: false,
		reuseConfig: true,
	});
	startFeature(root, "Add invoice exports");
	expect(() =>
		initProject(root, {
			mode: "migration",
			language: "English",
			force: false,
			reuseConfig: true,
		}),
	).toThrow("open feature");
	expect(readProjectConfig(root).mode).toBe("idea");
});

test("D5: REQ-1 changing workspace root code invalidates cutover evidence", () => {
	const started = startFeature(root, "Migrate billing");
	commitAll(join(root, "src"));
	write(
		"trume/project.yaml",
		"mode: migration\nrepos:\n  billing:\n    path: src\n    commands:\n      test: node --test\n",
	);
	write("scripts/shared.js", "before");
	const before = cutoverEvidence(root, started).version;
	write("scripts/shared.js", "after");
	expect(cutoverEvidence(root, started).version).not.toBe(before);
});

test("cutover evidence changes when Git records a new executable mode", () => {
	const started = startFeature(root, "Migrate billing");
	commitAll(root);
	const before = cutoverEvidence(root, started).version;
	git(root, "update-index", "--chmod=+x", "src/legacy.ts");
	git(root, "commit", "-qm", "make legacy script executable");
	expect(cutoverEvidence(root, started).version).not.toBe(before);
});

test("delivery evidence must name a commit object", () => {
	commitAll(root);
	const tree = git(root, "rev-parse", "HEAD^{tree}");
	const report = `## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${deliveryRow(tree)}`;
	expect(staleDeliveryRows(root, readProjectConfig(root), report)).toEqual([
		expect.stringContaining(tree),
	]);
});

test("delivery evidence rejects a pull request from another repository", () => {
	commitAll(root);
	git(
		root,
		"remote",
		"add",
		"origin",
		"https://github.com/example/billing.git",
	);
	const report = `## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |\n| billing | ${headCommit(root)} | feature | https://github.com/example/payroll/pull/1 | green |`;
	const config = readProjectConfig(root);
	expect(staleDeliveryRows(root, config, report)).toEqual([
		expect.stringContaining("pull request"),
	]);
	const gitlabReport = report.replace(
		"https://github.com/example/payroll/pull/1",
		"https://gitlab.com/example/billing/-/merge_requests/1",
	);
	expect(staleDeliveryRows(root, config, gitlabReport)).toEqual([
		expect.stringContaining("pull request"),
	]);
	write("src/legacy.ts", "export const changed = true;\n");
	expect(staleDeliveryRows(root, config, gitlabReport)).toEqual([
		expect.stringContaining("does not hold the current code"),
	]);
});

test("B1 REQ-5: Delivery cannot skip PR verification with an alternate URL", () => {
	commitAll(root);
	setDeliveryRemote(root);
	const config = readProjectConfig(root);
	const row = deliveryRow(headCommit(root));
	for (const url of [
		"https://github.com/example/other/pull/1/",
		"http://example.org/unverified",
	]) {
		const report = `## Delivery\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${row.replace(/https:\S+/, url)}`;
		expect(staleDeliveryRows(root, config, report)).toEqual([
			expect.stringContaining("pull request"),
		]);
	}
});

test("REQ-5 delivery verifies backticked GitHub proof against HTTPS and SSH origins", () => {
	commitAll(root);
	setDeliveryRemote(root);
	const old = headCommit(root);
	commitAll(root);
	const head = headCommit(root);
	const row = deliveryRow(head)
		.replace("/pull/1", "/pull/1/")
		.replace(/\| (\S+) (?=\|)/g, "| `$1` ");
	const report = `## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${row}`;
	const original = childProcess.spawnSync;
	let proof = `${old}\tfeat/login\ttrue\n`;
	let status = 0;
	const gh = spyOn(childProcess, "spawnSync").mockImplementation(((
		command: string,
		args: readonly string[],
		options: childProcess.SpawnSyncOptions,
	) =>
		command === "gh"
			? {
					status,
					stdout: Buffer.from(proof),
					stderr: Buffer.alloc(0),
					pid: 1,
					signal: null,
					output: [],
				}
			: original(command, args, options)) as typeof original);
	try {
		const problems = () =>
			staleDeliveryRows(root, readProjectConfig(root), report);
		expect(problems()).toEqual([expect.stringContaining("verified green CI")]);
		proof = `${head}\tfeat/login\tfalse\n`;
		expect(problems()).toEqual([expect.stringContaining("verified green CI")]);
		proof = `${head}\tfeat/login\ttrue\n`;
		git(root, "remote", "set-url", "origin", "https://github.com/example");
		expect(problems()).toEqual([expect.stringContaining("must belong")]);
		for (const remote of [
			"https://user@github.com/example/app.git",
			"https://x-access-token:T@github.com/example/app.git",
			"ssh://git@github.com:22/example/app.git",
			"git@github.com:example/app.git",
			"org-1@github.com:example/app.git",
			"git@github-work:example/app.git",
			"ssh://git@ssh.github.com:443/example/app.git",
		]) {
			git(root, "remote", "set-url", "origin", remote);
			expect(problems()).toEqual([]);
		}
		git(root, "remote", "set-url", "origin", "git@github-work:other/app.git");
		expect(problems()).toEqual([expect.stringContaining("must belong")]);
		git(root, "remote", "set-url", "origin", "git@github.com:example/app.git");
		status = 1;
		expect(problems()).toEqual([
			expect.stringContaining("gh could not verify the pull request"),
		]);
		expect(problems()[0]).toContain("gh auth login");
	} finally {
		gh.mockRestore();
	}
});

test("a refused migration feature keeps the finished task and its advice", () => {
	mkdirSync(join(root, ".trume"), { recursive: true });
	const advice = join(root, ".trume", "advice.md");
	startTask(root, { id: "standalone", reqs: [] });
	writeFileSync(advice, "diagnosis\n");
	updateState(stateFilePath(root), (state) => {
		if (state.task) state.task.phase = "done";
	});
	expect(() => startFeature(root, "Billing")).toThrow(
		"not in the migration backlog",
	);
	expect(existsSync(advice)).toBe(true);
	expect(readState(stateFilePath(root)).task?.id).toBe("standalone");
});

test("a migration feature needs legacy runs before Implement and the user's cutover approval to close", async () => {
	const started = startFeature(root, "Migrate billing");
	const dir = stagePath(started, "implement");
	expect(feature()?.migrationUnits).toEqual(["bill"]);
	for (const name of ["research", "brainstorm", "grill"] as const) {
		write(
			stagePath(started, name),
			read(stagePath(started, name))
				.replace(/<!--[\s\S]*?-->/g, "Real content.")
				.replace(
					/## Decisions[\s\S]*?(?=^## )/m,
					`## Decisions\n${decisions}\n\n`,
				),
		);
		featureStop(root);
	}
	write(
		stagePath(started, "spec"),
		"## Goal\nBilling.\n\n## Requirements\n- REQ-1: Write invoices.\n\n## Out of Scope\nNone.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	approveDoc(root, "F001", "spec");
	featureStop(root);
	write(
		stagePath(started, "plan"),
		"## Tasks\n\n### T01 Invoices\n- REQ: REQ-1\n- Files: src/bill.ts\n- [x] Edge REQ-1 [Scale] zero invoices => empty list\n",
	);
	updateState(stateFilePath(root), (state) => {
		delete state.feature?.layeredPlan;
	});
	expect(featureStop(root)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("legacy behavior"),
	});
	expect(feature()?.phase).toBe("plan");

	const [evidence] = (await import("node:fs"))
		.readdirSync(join(root, dir))
		.map((unit) => `${dir}/${unit}`);
	edit(evidence as string, [
		["| Legacy | | | |", "| Legacy | clerk | june | en |"],
		["## Steps\n", "## Steps\n\nBill account 7.\n"],
		["## Legacy Result\n", "## Legacy Result\n\nOne invoice row.\n"],
		["- Legacy run:", "- Legacy run: php billing.php 7 printed one row."],
	]);
	featureStop(root);
	expect(feature()?.phase).toBe("implement");
	expect(feature()?.legacyVersion).toBeString();

	// The plan task is done; the next stop evaluates.
	const state = readState(stateFilePath(root));
	writeFileSync(
		stateFilePath(root),
		`${JSON.stringify({ ...state, feature: { ...state.feature, phase: "evaluate", testReqs: { "test/bill.test.js": ["REQ-1"] }, tasks: state.feature?.tasks?.map((t) => ({ ...t, done: true })) } })}\n`,
	);
	write(
		"test/bill.test.js",
		'// REQ-1\nrequire("node:test")("invoice parity", () => { if (require("node:fs").existsSync(".trume/red")) throw Error("parity failed"); console.log("TRUME_PARITY_PASS test/bill.test.js"); });\n',
	);
	const config = readProjectConfig(root);
	expect(await featureTaskStop(root, "s1", config)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Target Result"),
	});

	edit(evidence as string, [
		["| New | | | |", "| New | clerk | june | en |"],
		["## Target Result\n", "## Target Result\n\nOne invoice row.\n"],
		["- Automated test:", "- Automated test: test/bill.test.js"],
		["## Verdict\n", "## Verdict\n\nSame rows.\n"],
		["## Cutover Grill\n", "## Cutover Grill\n\nSwitch on Monday.\n"],
		["## Rollback\n", "## Rollback\n\nRe-enable the PHP job.\n"],
		["status: draft", "status: done"],
		["verdict: pending", "verdict: matches-legacy"],
	]);
	expect(() => approveFeature(root, ["F001", "cutover"])).toThrow();
	write("package.json", '{"version":"1.0.0"}\n');
	commitAll(root);
	expect(await runCli(root, ["next"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("delivery record is incomplete"),
	});
	write("package.json", '{"version":"1.1.0"}\n');
	write("CHANGELOG.md", "# 1.1.0\n\nAdd invoice parity.\n");
	commitAll(root);
	setDeliveryRemote(root);
	const checks = mockPassingDelivery();
	delivery = checks;
	const report = stagePath(started, "evaluation");
	write(
		report,
		read(report).replace(
			"\n\n## Requirements",
			`${deliveryRow(headCommit(root))}\n## Requirements`,
		),
	);
	expect(await runCli(root, ["next"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("approve F001 cutover"),
	});
	expect(await runCli(root, ["next"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("approve F001 cutover"),
	});
	expect(await featureTaskStop(root, "s1", config)).toEqual({ type: "allow" });
	const shipped = read(report);
	write(report, shipped.replace("| green |", "| pending |"));
	expect(await featureTaskStop(root, "s1", config, true)).toMatchObject({
		reason: expect.stringContaining("delivery record is incomplete"),
	});
	expect(feature()?.approvalAsked).toBeUndefined();
	write(report, shipped);
	await featureTaskStop(root, "s1", config);
	const configPath = "trume/project.yaml";
	const testConfig = read(configPath);
	checks.mockImplementationOnce((dir) => {
		write(
			configPath,
			testConfig.replace("node --test test/bill.test.js", "node --version"),
		);
		return `${headCommit(dir)}\tfeat/login\ttrue`;
	});
	expect(await featureTaskStop(root, "s1", config)).toMatchObject({
		reason: expect.stringContaining("changed after verification"),
	});
	write(configPath, testConfig);
	await featureTaskStop(root, "s1", config);
	write(".trume/red", "");
	expect(await featureTaskStop(root, "s1", config)).toMatchObject({
		reason: expect.stringContaining("test command fails"),
	});
	expect(() => approveFeature(root, ["F001", "cutover"])).toThrow(
		"after evaluation passes",
	);
	rmSync(join(root, ".trume/red"));
	await featureTaskStop(root, "s1", config);
	const skipSave = spyOn(featureState, "setFeature").mockReturnValueOnce(false);
	try {
		expect(await runCli(root, ["next"])).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("run trume status for the current step"),
		});
	} finally {
		skipSave.mockRestore();
	}
	expect(feature()?.phase).toBe("evaluate");
	// A target change after the question needs a new decision.
	write("src/bill.ts", "export const total = 1;\n");
	expect(() => approveFeature(root, ["F001", "cutover"])).toThrow(
		"Review the current parity evidence",
	);
	rmSync(join(root, "src/bill.ts"));
	// So does deleting committed code.
	rmSync(join(root, "src/legacy.ts"));
	expect(() => approveFeature(root, ["F001", "cutover"])).toThrow(
		"Review the current parity evidence",
	);
	write("src/legacy.ts", "export {};\n");
	// A committed report must not close the feature on a fresh clone yet.
	expect(read(stagePath(started, "evaluation"))).toContain(
		"verdict: cutover pending",
	);

	// A legacy observation rewritten after Implement voids the evidence.
	const filled = read(evidence as string);
	edit(evidence as string, [["One invoice row.\n", "Two invoice rows.\n"]]);
	expect(await featureTaskStop(root, "s1", config)).toMatchObject({
		reason: expect.stringContaining("restore the legacy observations"),
	});
	write(evidence as string, filled);

	const current = feature();
	if (!current) throw new Error("Expected a migration feature");
	expect(
		cutoverEvidence(root, { ...current, migrationUnits: [] }).problems.join(),
	).toContain(
		"the current unit map differs from the units assigned to this feature",
	);
	const baseline = "trume/00-baseline/baseline.md";
	const approvedBaseline = read(baseline);
	write(baseline, `${approvedBaseline}\nChanged baseline.\n`);
	expect(cutoverEvidence(root, current).problems.join("\n")).toContain(
		"approve baseline",
	);
	write(baseline, approvedBaseline);

	const semantics = "trume/00-baseline/legacy-semantics.md";
	write(
		semantics,
		`${read(semantics)}| LS-002 | Skips zero rows | Include zero | Ignore zero | billing.php |\n`,
	);
	expect(cutoverEvidence(root, current).problems.join("\n")).toContain(
		"approve baseline",
	);
	const reviewer = {
		cli: "codex",
		sessionId: "main",
		agentId: "baseline-reapproval",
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
			lastMessage: `Reviewed: ${baselineFile}\nVERDICT: pass`,
		},
		root,
	);
	expect(await runCli(root, ["approve", "baseline"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("approved the Migration baseline"),
	});
	expect(cutoverEvidence(root, current).problems).toEqual([]);

	await featureTaskStop(root, "s1", config);
	const save = spyOn(featureState, "setFeature").mockReturnValueOnce(false);
	try {
		expect(() => approveFeature(root, ["F001", "cutover"])).toThrow(
			"The active feature changed",
		);
	} finally {
		save.mockRestore();
	}
	expect(approveFeature(root, ["F001", "cutover"])).toContain(
		"approved migration cutover",
	);
	expect(await featureTaskStop(root, "s1", config)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("closed"),
	});
	expect(feature()?.phase).toBe("closed");
	expect(read(stagePath(started, "evaluation"))).toContain("Approved by user");
	expect(read(stagePath(started, "evaluation"))).toContain("verdict: pass");
}, 30_000);

test("with cutover confirmation off, a cited deviation still waits for the user", async () => {
	write(
		"trume/project.yaml",
		read("trume/project.yaml").replace(
			/migrationCutover: true/,
			"migrationCutover: false",
		),
	);
	const started = startFeature(root, "Migrate billing");
	const dir = stagePath(started, "implement");
	write(
		stagePath(started, "spec"),
		"## Goal\nBilling.\n\n## Requirements\n- REQ-1: Write invoices.\n\n## Out of Scope\nNone.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	write(
		"test/bill.test.js",
		'// REQ-1\nrequire("node:test")("invoice parity", () => console.log("    TRUME_PARITY_PASS test/bill.test.js"));\n',
	);
	const [unitDir] = (await import("node:fs")).readdirSync(join(root, dir));
	const evidence = `${dir}/${unitDir}`;
	edit(evidence, [
		["| Legacy | | | |", "| Legacy | clerk | june | en |"],
		["| New | | | |", "| New | clerk | june | en |"],
		["## Steps\n", "## Steps\n\nBill account 7.\n"],
		["## Legacy Result\n", "## Legacy Result\n\nOne row with a fax field.\n"],
		["- Legacy run:", "- Legacy run: php billing.php 7 printed one row."],
		["## Target Result\n", "## Target Result\n\nOne row without fax.\n"],
		["- Automated test:", "- Automated test: test/bill.test.js"],
		["## Verdict\n", "## Verdict\n\nFax dropped per DEV-001.\n"],
		["## Cutover Grill\n", "## Cutover Grill\n\nSwitch on Monday.\n"],
		["## Rollback\n", "## Rollback\n\nRe-enable the PHP job.\n"],
		["status: draft", "status: done"],
		["verdict: pending", "verdict: approved-deviation"],
	]);
	write(
		"trume/00-baseline/deviation-log.md",
		"## Deviations\n\n| ID | Unit | Legacy | New | Reason | Approved by | Date | Status |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| DEV-001 | bill | fax field | no fax field | retired | Mei | 2026-11-26 | approved |\n",
	);
	const state = readState(stateFilePath(root));
	writeFileSync(
		stateFilePath(root),
		`${JSON.stringify({
			...state,
			feature: {
				...state.feature,
				phase: "evaluate",
				layeredPlan: undefined,
				testReqs: { "test/bill.test.js": ["REQ-1"] },
				tasks: [],
				legacyVersion: legacyEvidence(root, started, ["bill"]).version,
			},
		})}\n`,
	);
	commitAll(root);
	const report = stagePath(started, "evaluation");
	setDeliveryRemote(root);
	delivery = mockPassingDelivery();
	write(
		report,
		`## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${deliveryRow(headCommit(root))}`,
	);
	const approvedDeviation = read(evidence);
	write(
		evidence,
		approvedDeviation.replace("approved-deviation", "matches-legacy"),
	);
	expect(cutoverEvidence(root, started).problems.join("\n")).toContain(
		"matches-legacy cannot cite a deviation",
	);
	write(evidence, approvedDeviation);
	expect(
		await featureTaskStop(root, "s1", readProjectConfig(root)),
	).toMatchObject({
		reason: expect.stringContaining("approve F001 cutover"),
	});
	expect(feature()?.phase).toBe("evaluate");
});

test.each([
	["executed", "Approved by configuration"],
	["skipped", "parity test did not run"],
	["workspace", "root commands.test"],
])(
	"Bug 10b: matching parity needs executed tests (%s)",
	async (runner, expected) => {
		write(
			"trume/project.yaml",
			read("trume/project.yaml").replace(
				/migrationCutover: true/,
				"migrationCutover: false",
			),
		);
		const started = startFeature(root, "Migrate billing");
		const dir = stagePath(started, "implement");
		write(
			stagePath(started, "spec"),
			"## Goal\nBilling.\n\n## Requirements\n- REQ-1: Write invoices.\n\n## Out of Scope\nNone.\n\n## Open Questions\nNone.\n\n" +
				specSections,
		);
		write(
			"test/bill.test.js",
			'// REQ-1\nrequire("node:test")("invoice parity", () => console.log("TRUME_PARITY_PASS test/bill.test.js"));\n',
		);
		if (runner === "workspace") {
			write("api/check.cjs", "process.exit(0);\n");
			commitAll(join(root, "api"));
			write(
				"trume/project.yaml",
				"mode: migration\napprovals:\n  migrationCutover: false\nrepos:\n  api:\n    path: api\n    commands:\n      test: node check.cjs\n",
			);
		}
		if (runner === "skipped")
			write(
				"trume/project.yaml",
				read("trume/project.yaml").replace(
					"node --test test/bill.test.js",
					'node -e "process.exit(0)"',
				),
			);
		const [unitDir] = (await import("node:fs")).readdirSync(join(root, dir));
		const evidence = `${dir}/${unitDir}`;
		edit(evidence, [
			["| Legacy | | | |", "| Legacy | clerk | june | en |"],
			["| New | | | |", "| New | clerk | june | en |"],
			["## Steps\n", "## Steps\n\nBill account 7.\n"],
			["## Legacy Result\n", "## Legacy Result\n\nOne row with a fax field.\n"],
			["- Legacy run:", "- Legacy run: php billing.php 7 printed one row."],
			["## Target Result\n", "## Target Result\n\nOne row with a fax field.\n"],
			["- Automated test:", "- Automated test: test/bill.test.js"],
			["## Verdict\n", "## Verdict\n\nSame rows.\n"],
			["## Cutover Grill\n", "## Cutover Grill\n\nSwitch on Monday.\n"],
			["## Rollback\n", "## Rollback\n\nRe-enable the PHP job.\n"],
			["status: draft", "status: done"],
			["verdict: pending", "verdict: matches-legacy"],
		]);
		const state = readState(stateFilePath(root));
		writeFileSync(
			stateFilePath(root),
			`${JSON.stringify({
				...state,
				feature: {
					...state.feature,
					phase: "evaluate",
					layeredPlan: undefined,
					testReqs: { "test/bill.test.js": ["REQ-1"] },
					tasks: [],
					legacyVersion: legacyEvidence(root, started, ["bill"]).version,
				},
			})}\n`,
		);
		commitAll(root);
		const decision = await featureTaskStop(root, "s1", readProjectConfig(root));
		expect(JSON.stringify(decision)).not.toContain("approve F001 cutover");
		const report = read(stagePath(started, "evaluation"));
		expect(report).toContain(expected);
	},
);

test("REQ-1 R5-02: PR URL suffixes preserve ownership and CI checks", () => {
	commitAll(root);
	setDeliveryRemote(root);
	const config = readProjectConfig(root);
	const row = deliveryRow(headCommit(root));
	const url = "https://github.com/example/app/pull/1";
	const original = childProcess.spawnSync;
	const gh = spyOn(childProcess, "spawnSync").mockImplementation(((
		command: string,
		args: readonly string[],
		options: childProcess.SpawnSyncOptions,
	) =>
		command === "gh"
			? {
					status: args[2] === url ? 0 : 1,
					stdout: Buffer.from("stale\tfeat/login\tfalse\n"),
					stderr: Buffer.alloc(0),
					pid: 1,
					signal: null,
					output: [],
				}
			: original(command, args, options)) as typeof original);
	try {
		for (const [pr, problem] of [
			[`${url}?view=files`, "verified green CI"],
			[`${url}/files`, "verified green CI"],
			[`${url}#x`, "verified green CI"],
			[`${url.replace("/app/", "/other/")}/files`, "must belong"],
		] as const) {
			const report = `## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${row.replace(url, pr)}`;
			expect(staleDeliveryRows(root, config, report)).toEqual([
				expect.stringContaining(problem),
			]);
		}
	} finally {
		gh.mockRestore();
	}
});
