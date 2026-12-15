import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	evaluationProblems,
	shippedRepos,
	staleDeliveryRows,
} from "../src/core/feature-evaluation.ts";
import { startNextTask } from "../src/core/feature-tasks.ts";
import * as gitCommands from "../src/core/git.ts";
import { stagedFeature, stagePath } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { syncRepoBranches } from "../src/core/repos.ts";
import {
	productSnapshot,
	reviewContract,
	reviewDiffFile,
	writeReviewDiff,
} from "../src/core/review-diff.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { changedFiles } from "../src/core/task-changes.ts";
import * as locks from "../src/core/task-locks.ts";
import { hashFile } from "../src/core/test-lock.ts";
import { runSuite, suiteFingerprint } from "../src/core/test-runner.ts";
import { documentReviewVersions } from "../src/core/user-turn.ts";
import { verifyStop } from "../src/core/verify.ts";
import { startTaskWorktree } from "../src/core/worktree.ts";
import { mergeTaskWorktree } from "../src/core/worktree-merge.ts";
import { checkWorkspaceRepoPaths } from "../src/core/worktree-paths.ts";
import { pruneMergedWorktrees } from "../src/core/worktree-prune.ts";
import { runCli } from "./fixtures/cli.ts";
import { git } from "./fixtures/git.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";
import { specSections } from "./fixtures/spec.ts";

const { readLocks } = locks;
let temp: string;
let root: string;
let workspace: string;
const taskBranch = "trume/F001-T01";
const featureBranch = "feat/F001-login";
const repos = ["api", "code/web"] as const;
const task = {
	id: "T01",
	title: "Login",
	reqs: ["REQ-1"],
	files: ["api/app.js", "code/web/app.js"],
	depends: [],
	done: false,
};
beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "trume-workspace-multi-"));
	root = join(temp, "app");
	workspace = join(temp, "app.F001-T01");
	for (const repo of repos) {
		const cwd = join(root, repo);
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, "app.js"), "export {};\n");
		writeFileSync(
			join(cwd, "test.cjs"),
			`require('node:fs').accessSync('app.js'); console.log('${repo}');`,
		);
		git(cwd, "init", "-q", "-b", "main");
		git(cwd, "config", "user.name", "t");
		git(cwd, "config", "user.email", "t@example.test");
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", "seed");
	}
	mkdirSync(join(root, "trume", "05-plans"), { recursive: true });
	writeFileSync(join(root, "trume", "05-plans", "F001-login.md"), "# Login\n");
	writeFileSync(
		join(root, "trume", "project.yaml"),
		"execution: multi\nrepos:\n  api:\n    path: api\n    commands:\n      test: node test.cjs\n  web:\n    path: code/web\n    commands:\n      test: node test.cjs\n",
	);
	mkdirSync(join(root, ".trume"));
	writeFileSync(
		stateFilePath(root),
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F001",
				name: "Login",
				phase: "implement",
				route: "feature",
				dir: "trume/06-implementation/F001-login",
				testReqs: {},
				tasks: [task],
			},
		}),
	);
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

test("starts a workspace with every child repo and records the feature branches", () => {
	const web = join(root, "code/web");
	git(web, "branch", featureBranch);
	git(web, "commit", "--allow-empty", "-qm", "main only");
	const webBase = git(web, "rev-parse", "HEAD");
	expect(startTaskWorktree(root, "T01")).toEqual({
		path: workspace,
		branch: taskBranch,
	});
	const inside = readState(stateFilePath(workspace));
	expect(inside.parent).toEqual({ root, branch: "workspace", task: "T01" });
	expect(inside.task).toMatchObject({
		id: "F001-T01",
		phase: "test",
		files: task.files,
	});
	expect(
		readFileSync(join(workspace, "trume", "05-plans", "F001-login.md"), "utf8"),
	).toBe("# Login\n");
	expect(
		existsSync(join(workspace, ".claude", "agents", "implementer.md")),
	).toBe(true);
	expect(existsSync(join(workspace, ".codex", "agents", "reviewer.toml"))).toBe(
		true,
	);
	for (const repo of repos) {
		const parent = join(root, repo);
		const child = join(workspace, repo);
		expect(git(parent, "branch", "--show-current")).toBe(featureBranch);
		expect(git(child, "branch", "--show-current")).toBe(taskBranch);
		expect(git(child, "rev-parse", "HEAD")).toBe(
			git(parent, "rev-parse", "HEAD"),
		);
	}
	expect(git(web, "log", "-1", "--format=%s")).toBe("seed");
	const recorded = {
		api: {
			branch: featureBranch,
			lastCommit: git(join(root, "api"), "rev-parse", "HEAD"),
			// The start commit: an unchanged repo needs no Delivery row.
			base: git(join(root, "api"), "rev-parse", "HEAD"),
		},
		web: {
			branch: featureBranch,
			lastCommit: git(web, "rev-parse", "HEAD"),
			base: webBase,
		},
	};
	expect(readState(stateFilePath(root)).feature?.repos).toEqual(recorded);
	expect(inside.feature?.repos).toEqual(recorded);
	expect(readLocks(root)).toEqual({
		T01: { files: task.files, worktree: workspace, branch: taskBranch },
	});
}, 30_000);

test("REQ-4 a workspace cannot replace a revised parent checklist", () => {
	const plan = "trume/05-plans/F001-login.md";
	const base = "## Tasks\n### T01 Login\n- [ ] check A\n- [ ] check C\n";
	writeFileSync(join(root, plan), base);
	startTaskWorktree(root, "T01");
	writeFileSync(
		join(workspace, plan),
		base.replace("[ ] check A", "[x] check A"),
	);
	const revised = base.replace("check A", "check B");
	writeFileSync(join(root, plan), revised);
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task);
	expect(merge()).toContain("merge conflict");
	expect(readFileSync(join(root, plan), "utf8")).toBe(revised);
	expect(readLocks(root).T01?.merged).toBeUndefined();
	writeFileSync(join(root, plan), base.replace("[ ] check C", "[x] check C"));
	expect(merge()).toBeUndefined();
	expect(readFileSync(join(root, plan), "utf8")).toBe(
		base.replaceAll("[ ]", "[x]"),
	);
}, 30_000);

test("REQ-4 TC-1 EVALUATE rejects repairs outside every repo runner", async () => {
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	feature.phase = "evaluate";
	feature.layeredPlan = true;
	feature.testPathsRecorded = true;
	mkdirSync(join(root, "trume/03-specs"));
	writeFileSync(
		join(root, stagePath(feature, "spec")),
		"## Requirements\n- REQ-1: Login.\n",
	);
	writeFileSync(join(root, stagePath(feature, "plan")), layeredLoginPlan);
	mkdirSync(join(root, "tests"));
	writeFileSync(join(root, "tests/repair.test.ts"), "// REQ-1 TC-1");
	const config = readProjectConfig(root);
	const result = await evaluationProblems(root, feature, config);
	expect(result.problems).toContainEqual(
		expect.stringContaining("tests/repair.test.ts is outside"),
	);
	expect(result.requirements.get("REQ-1")).toEqual([]);
}, 30_000);

test("REQ-4 legacy evaluation ignores unrelated root fixtures without runners", async () => {
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	feature.phase = "evaluate";
	delete feature.testReqs;
	mkdirSync(join(root, "trume/03-specs"));
	writeFileSync(
		join(root, stagePath(feature, "spec")),
		"## Requirements\n- REQ-1: Login.\n",
	);
	writeFileSync(join(root, "api/login.test.js"), "// REQ-1");
	writeFileSync(join(root, "fixture.test.js"), "// REQ-99");
	const config = readProjectConfig(root);
	const result = await evaluationProblems(root, feature, config);
	expect(result.problems).toEqual([]);
	expect(result.requirements.get("REQ-1")).toEqual(["api/login.test.js"]);
}, 30_000);

test("REQ-4 per-repo runners reject parent script drift and allow generated files", () => {
	const project = join(root, "trume/project.yaml");
	const config = readFileSync(project, "utf8").replace(
		"node test.cjs",
		"node ../scripts/check.js",
	);
	writeFileSync(project, `install: link\n${config}`);
	const script = "scripts/check.js";
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, script), "original\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(root, script), "parent edit\n");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toContain(
		"workspace root test inputs differ from the parent: scripts/check.js",
	);
	// The workspace install generated its own .gitignore.
	writeFileSync(join(root, script), "original\n");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
}, 30_000);

test("REQ-4 restoring a shared runner requires fresh verification and review", async () => {
	const project = join(root, "trume/project.yaml");
	writeFileSync(
		project,
		readFileSync(project, "utf8").replace("node test.cjs", "node ../check.js"),
	);
	writeFileSync(join(root, "check.js"), "process.exit(1);");
	startTaskWorktree(root, "T01");
	const script = join(workspace, "check.js");
	writeFileSync(script, "process.exit(0);");
	const config = readProjectConfig(workspace);
	expect((await runSuite(workspace, config)).passed).toBe(true);
	const path = stateFilePath(workspace);
	updateState(path, (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "done";
		state.task.reviewStatus = "approved";
		state.task.reviewedProduct = productSnapshot(workspace, state.task);
		state.task.reviewFingerprint = suiteFingerprint(workspace, config, true);
		state.lastPassFingerprint = suiteFingerprint(workspace, config);
	});
	writeFileSync(script, "process.exit(1);");
	expect(mergeTaskWorktree(workspace, readState(path), task)).toContain(
		"code changed after review",
	);
	expect((await runSuite(workspace, config)).passed).toBe(false);
	writeFileSync(script, "process.exit(0);");
	expect(mergeTaskWorktree(workspace, readState(path), task)).toContain(
		"unsupported workspace root edit",
	);
	expect(readFileSync(join(root, "check.js"), "utf8")).toContain("exit(1)");
	expect(readLocks(root).T01?.merged).toBeUndefined();
	const retry = readState(path);
	expect(retry.task).toMatchObject({ phase: "code", reviewStatus: "pending" });
	expect(retry.task?.reviewedProduct).toBeUndefined();
	expect(retry.lastPassFingerprint).toBeUndefined();
}, 30_000);

test("R6-03: merge leaves a reconciled root input untouched", () => {
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node scripts/check.js\n",
		{ flag: "a" },
	);
	const file = "scripts/check.js";
	const parent = join(root, file);
	mkdirSync(dirname(parent));
	writeFileSync(parent, "// original\n");
	startTaskWorktree(root, "T01");
	const state = readState(stateFilePath(workspace));
	if (!state.task) throw new Error("missing task");
	state.task.reviewedProduct = productSnapshot(workspace, state.task);
	writeFileSync(parent, "// updated\n");
	const before = statSync(parent).ino;
	writeFileSync(join(workspace, file), readFileSync(parent));
	expect(mergeTaskWorktree(workspace, state, task)).toContain(
		"code changed after review",
	);
	state.task.reviewedProduct = productSnapshot(workspace, state.task);
	expect(mergeTaskWorktree(workspace, state, task)).toBeUndefined();
	expect(statSync(parent).ino).toBe(before);
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(workspace)).toBe(false);
}, 30_000);

test("REQ-4 review covers root scripts until the workspace merges", () => {
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node scripts/test.js\n",
		{ flag: "a" },
	);
	const script = "scripts/test.js";
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, script), "original\n");
	startTaskWorktree(root, "T01");
	const state = readState(stateFilePath(workspace));
	if (!state.task) throw new Error("missing task");
	writeFileSync(join(workspace, script), "reviewed\n");
	expect(writeReviewDiff(workspace, state.task)).toBeUndefined();
	const patch = readFileSync(join(workspace, reviewDiffFile), "utf8");
	expect(patch).toContain(script);
	state.task.reviewedProduct = productSnapshot(workspace, state.task);
	writeFileSync(join(workspace, script), "unreviewed\n");
	expect(mergeTaskWorktree(workspace, state, task)).toContain(
		"code changed after review",
	);
	expect(readFileSync(join(root, script), "utf8")).toBe("original\n");
}, 30_000);

test("REQ-4 legacy executable copies merge only with matching execute bits", () => {
	if (process.platform === "win32") return;
	const scripts = ["check.sh", "check.test.sh"];
	for (const file of scripts)
		writeFileSync(join(root, file), "#!/bin/sh\n", { mode: 0o755 });
	startTaskWorktree(root, "T01");
	const path = stateFilePath(workspace);
	updateState(path, (state) => {
		delete state.workspaceRootModes;
		state.workspaceRootCopies = Object.fromEntries(
			scripts.map((file) => [file, hashFile(join(root, file))]),
		);
	});
	const merge = () => mergeTaskWorktree(workspace, readState(path), task);
	for (const file of scripts) {
		chmodSync(join(workspace, file), 0o644);
		expect(merge()).toContain(file);
		chmodSync(join(workspace, file), 0o755);
	}
	expect(merge()).toBeUndefined();
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(workspace)).toBe(false);
}, 30_000);

test("REQ-4 reopening a legacy workspace refreshes copied and delivered executables", () => {
	if (process.platform === "win32") return;
	const copied = "check.sh";
	const delivered = "check.test.js";
	writeFileSync(join(root, copied), "#!/bin/sh\n", { mode: 0o755 });
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, delivered), "// test\n", { mode: 0o755 });
	const path = stateFilePath(workspace);
	expect(mergeTaskWorktree(workspace, readState(path), task)).toBeUndefined();
	updateState(path, (state) => {
		delete state.workspaceRootModes;
		state.workspaceRootCopies = { [copied]: hashFile(join(root, copied)) };
		state.mergedWorktreeDocs = { [delivered]: hashFile(join(root, delivered)) };
	});
	updateState(stateFilePath(root), (state) => {
		if (!state.feature?.tasks?.[0]) throw new Error("Expected T01");
		state.feature.phase = "implement";
		state.feature.tasks[0].done = false;
	});
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
	for (const file of [copied, delivered])
		expect(statSync(join(workspace, file)).mode & 0o111).toBe(0o111);
}, 30_000);

test("REQ-4 root script delivery preserves the reviewed executable bits", () => {
	if (process.platform === "win32") return;
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: ./scripts/check.sh\n",
		{ flag: "a" },
	);
	const existing = "scripts/bootstrap.sh";
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, existing), "#!/bin/sh\n", { mode: 0o644 });
	startTaskWorktree(root, "T01");
	const state = readState(stateFilePath(workspace));
	if (!state.task) throw new Error("missing task");
	const file = "scripts/check.sh";
	const script = join(workspace, file);
	chmodSync(join(workspace, existing), 0o755);
	writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	state.task.reviewedProduct = productSnapshot(workspace, state.task);
	chmodSync(script, 0o644);
	expect(mergeTaskWorktree(workspace, state, task)).toContain(
		"code changed after review",
	);
	chmodSync(script, 0o755);
	const collision = join(root, file);
	mkdirSync(collision);
	expect(mergeTaskWorktree(workspace, state, task)).toContain(file);
	expect(statSync(join(root, existing)).mode & 0o111).toBe(0);
	rmSync(collision, { recursive: true });
	expect(mergeTaskWorktree(workspace, state, task)).toBeUndefined();
	expect(statSync(join(root, existing)).mode & 0o111).toBe(0o111);
	expect(statSync(join(root, file)).mode & 0o111).toBe(0o111);
}, 30_000);

test("REQ-4 a renamed workspace root input cannot silently survive delivery", () => {
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node suite.js\n",
		{ flag: "a" },
	);
	writeFileSync(join(root, "suite.js"), "original\n");
	startTaskWorktree(root, "T01");
	renameSync(join(workspace, "suite.js"), join(workspace, "replacement.js"));
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toContain("deleted or renamed workspace root input: suite.js");
	expect(readFileSync(join(root, "suite.js"), "utf8")).toBe("original\n");
	expect(existsSync(join(root, "replacement.js"))).toBe(false);
	expect(readLocks(root).T01?.merged).toBeUndefined();
}, 30_000);

test("a task workspace runs a suite declared at the workspace root", async () => {
	const project = join(root, "trume", "project.yaml");
	writeFileSync(
		project,
		`${readFileSync(project, "utf8")}commands:\n  test: npm test\n`,
	);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ scripts: { test: "node scripts/checks/suite.cjs" } }),
	);
	const parentScript = join(root, "scripts/checks/suite.cjs");
	mkdirSync(dirname(parentScript), { recursive: true });
	writeFileSync(
		parentScript,
		"for (const file of ['api/app.js', 'code/web/app.js']) require('node:fs').accessSync(file);",
	);
	expect((await runSuite(root, readProjectConfig(root), false)).passed).toBe(
		true,
	);
	startTaskWorktree(root, "T01");
	expect(
		(await runSuite(workspace, readProjectConfig(workspace), false)).passed,
	).toBe(true);
	const originalScript = readFileSync(parentScript);
	writeFileSync(parentScript, "console.log('updated');\n", { flag: "a" });
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toContain("workspace root test inputs differ from the parent");
	writeFileSync(parentScript, originalScript);
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	updateState(stateFilePath(root), (state) => {
		const feature = state.feature;
		const reopened = feature?.tasks?.[0];
		if (!feature || !reopened) throw new Error("missing task");
		feature.phase = "implement";
		reopened.done = false;
	});
	writeFileSync(parentScript, "console.log('updated');\n", { flag: "a" });
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
	expect(
		readFileSync(join(workspace, "scripts/checks/suite.cjs"), "utf8"),
	).toBe(readFileSync(parentScript, "utf8"));
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	writeFileSync(join(workspace, "package.json"), "task-local edit\n");
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(join(workspace, "scripts"))).toBe(false);
	expect(readFileSync(join(workspace, "package.json"), "utf8")).toBe(
		"task-local edit\n",
	);
}, 30_000);

test.each(["root", "per-repo"])(
	"Bug 16: %s tests get shared inputs and merge root edits and additions without overwriting parent changes",
	(mode) => {
		if (mode === "root")
			writeFileSync(
				join(root, "trume/project.yaml"),
				"commands:\n  test: node --test\n",
				{
					flag: "a",
				},
			);
		const helper = "tests/helper.js";
		const added = "tests/new/f001.e2e.test.ts";
		const parentHelper = join(root, helper);
		const parentTest = join(root, added);
		mkdirSync(dirname(parentHelper));
		writeFileSync(parentHelper, "original");
		writeFileSync(join(root, "DESIGN.md"), "UI rules");
		startTaskWorktree(root, "T01");
		expect(readFileSync(join(workspace, "DESIGN.md"), "utf8")).toBe("UI rules");
		expect(readFileSync(join(workspace, helper), "utf8")).toBe("original");
		writeFileSync(join(workspace, helper), "task");
		mkdirSync(dirname(join(workspace, added)));
		writeFileSync(join(workspace, added), "// REQ-1");
		writeFileSync(join(workspace, "trume/local.js"), "private");
		const merge = () =>
			mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task);

		writeFileSync(parentHelper, "parent");
		expect(merge()).toContain("workspace root test inputs differ");
		expect(readFileSync(parentHelper, "utf8")).toBe("parent");
		writeFileSync(parentHelper, "original");
		mkdirSync(dirname(parentTest));
		writeFileSync(parentTest, "parent test");
		expect(merge()).toContain("workspace root test inputs differ");
		expect(readFileSync(parentTest, "utf8")).toBe("parent test");
		rmSync(parentTest);

		// A later destination fails after both a replacement and an addition.
		writeFileSync(join(workspace, "tests/z.test.js"), "// another test");
		const collision = join(root, "tests/z.test.js");
		mkdirSync(collision);
		expect(merge()).toContain("z.test.js");
		expect(readFileSync(parentHelper, "utf8")).toBe("original");
		expect(existsSync(parentTest)).toBe(false);
		expect(readLocks(root).T01?.merged).toBeUndefined();
		rmSync(collision, { recursive: true });
		expect(merge()).toBeUndefined();
		expect(readFileSync(parentHelper, "utf8")).toBe("task");
		expect(readFileSync(parentTest, "utf8")).toBe("// REQ-1");
		expect(existsSync(join(root, "trume/local.js"))).toBe(false);
		expect(readState(stateFilePath(root)).feature?.phase).toBe("evaluate");
		rmSync(join(workspace, "trume/local.js"));
		expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
		expect(existsSync(workspace)).toBe(false);
	},
	30_000,
);

test("a reviewed spec cannot be approved in a task workspace", async () => {
	startTaskWorktree(root, "T01");
	const path = stagePath(stagedFeature("F001", "F001-login"), "spec");
	mkdirSync(dirname(join(workspace, path)), { recursive: true });
	writeFileSync(
		join(workspace, path),
		"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	const stateFile = stateFilePath(workspace);
	updateState(stateFile, (state) => {
		state.documentReviews = documentReviewVersions(workspace, state);
	});
	const result = await runCli(workspace, ["approve", "spec"]);
	expect(result.code).toBe(2);
	expect(result.stderr).toMatch(/revise and approve.*main checkout/i);
	expect(readState(stateFile).feature?.approvals?.spec).toBeUndefined();
}, 30_000);

test.each(["main", "HEAD"])(
	"opens a task workspace after a repo watched on %s moves to a feature branch",
	(watched) => {
		const api = join(root, "api");
		const base = git(api, "rev-parse", "HEAD");
		if (watched === "HEAD") git(api, "switch", "--detach");
		expect(syncRepoBranches(root)).toBeUndefined();
		expect(readState(stateFilePath(root)).feature?.repos?.api?.branch).toBe(
			watched,
		);
		git(api, "switch", "-c", "custom-login");
		git(api, "commit", "--allow-empty", "-qm", "feature work");
		const lastCommit = git(api, "rev-parse", "HEAD");

		expect(startTaskWorktree(root, "T01").path).toBe(workspace);
		expect(readState(stateFilePath(root)).feature?.repos?.api).toEqual({
			branch: "custom-login",
			base,
			lastCommit,
		});
	},
	30_000,
);

test("a dirty child repo stops startup before branches, worktrees or locks are created", () => {
	writeFileSync(join(root, "code/web", "notes.txt"), "local work\n");
	expect(() => startTaskWorktree(root, "T01")).toThrow(/web.*commit first/i);
	for (const repo of repos) {
		expect(git(join(root, repo), "branch", "--show-current")).toBe("main");
		expect(git(join(root, repo), "branch", "--list", taskBranch)).toBe("");
	}
	expect(readLocks(root)).toEqual({});
	expect(existsSync(workspace)).toBe(false);

	const config = readProjectConfig(root);
	expect(() =>
		checkWorkspaceRepoPaths(
			root,
			[
				{
					key: "skills",
					dir: join(root, ".claude", "skills", "custom"),
					prefix: ".claude/skills/custom/",
					commands: {},
				},
			],
			{ ...config, install: "link" },
		),
	).toThrow("overlaps another task workspace directory");

	rmSync(join(root, "code/web", "notes.txt"));
	const competing = join(temp, "competing");
	git(
		join(root, "code/web"),
		"worktree",
		"add",
		"-qb",
		featureBranch,
		competing,
	);
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"web: could not switch from main to the feature branch",
	);
}, 30_000);

test("a failed second branch switch puts the first repo back, so a retry is not blocked", () => {
	const api = join(root, "api");
	const web = join(root, "code/web");
	const head = git(api, "rev-parse", "HEAD");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.repos = {
			api: { branch: "main", lastCommit: head, base: head },
		};
	});
	const competing = join(temp, "competing");
	git(web, "worktree", "add", "-qb", featureBranch, competing);
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"web: could not switch from main to the feature branch",
	);
	expect(git(api, "branch", "--show-current")).toBe("main");
	git(web, "worktree", "remove", "--force", competing);
	git(web, "branch", "-D", featureBranch);
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
	expect(git(api, "branch", "--show-current")).toBe(featureBranch);
}, 30_000);

test.each(["main", "detached"])(
	"a failed HEAD read rolls back every repo switched from a %s checkout",
	(start) => {
		const api = join(root, "api");
		const web = join(root, "code/web");
		if (start === "detached") {
			git(web, "branch", featureBranch);
			git(web, "switch", "--detach");
			git(web, "commit", "--allow-empty", "-qm", "detached commit");
		}
		const head = git(web, "rev-parse", "HEAD");
		const realGit = gitCommands.git;
		const readHead = spyOn(gitCommands, "git").mockImplementation(
			(cwd, args) =>
				cwd === web &&
				args.join(" ") === "rev-parse HEAD" &&
				git(web, "branch", "--show-current") === featureBranch
					? { ok: false, out: "HEAD is temporarily unavailable" }
					: realGit(cwd, args),
		);
		try {
			expect(() => startTaskWorktree(root, "T01")).toThrow(
				"web: could not read HEAD: HEAD is temporarily unavailable",
			);
		} finally {
			readHead.mockRestore();
		}
		expect(git(api, "branch", "--show-current")).toBe("main");
		expect(git(web, "branch", "--show-current")).toBe(
			start === "detached" ? "" : start,
		);
		expect(git(web, "rev-parse", "HEAD")).toBe(head);
		expect(readState(stateFilePath(root)).feature?.repos).toBeUndefined();
		expect(startTaskWorktree(root, "T01").path).toBe(workspace);
	},
	30_000,
);

test("a failed child worktree add rolls back the earlier worktree and the lock", () => {
	mkdirSync(workspace);
	expect(() => startTaskWorktree(root, "T01")).toThrow("is not a workspace");
	rmSync(workspace, { recursive: true });
	git(
		join(root, "code/web"),
		"worktree",
		"add",
		"-qb",
		taskBranch,
		join(temp, "competing-task"),
	);
	expect(() => startTaskWorktree(root, "T01")).toThrow("git worktree add");
	expect(readLocks(root)).toEqual({});
	expect(existsSync(workspace)).toBe(false);
	expect(git(join(root, "api"), "branch", "--list", taskBranch)).toBe("");
	expect(git(join(temp, "competing-task"), "branch", "--show-current")).toBe(
		taskBranch,
	);
}, 30_000);

test("a later task cannot move the feature to a different branch", () => {
	updateState(stateFilePath(root), (state) => {
		state.feature?.tasks?.push({ ...task, id: "T02", files: ["api/other.js"] });
	});
	startTaskWorktree(root, "T01");
	git(join(root, "api"), "switch", "-qc", "dev");
	expect(() => startTaskWorktree(root, "T02")).toThrow(/api.*feat\/F001-login/);
	expect(readState(stateFilePath(root)).feature?.repos?.api?.branch).toBe(
		featureBranch,
	);
	expect(readLocks(root).T02).toBeUndefined();
}, 30_000);

test("changed files, the review diff and Stop use the child repos in the task workspace", async () => {
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, "api", "app.js"), "export const login = 1;\n");
	expect(Object.keys(changedFiles(workspace) ?? {})).toEqual(["api/app.js"]);
	updateState(stateFilePath(workspace), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "code";
		state.task.codeVerifiedBy = {
			agentId: "impl-1",
			agentType: "implementer",
			model: "haiku",
			at: new Date().toISOString(),
		};
	});
	const stop = {
		cli: "claude",
		sessionId: "task",
		cwd: workspace,
		kind: "stop",
		stopHookActive: false,
	} as const;
	expect(await verifyStop(stop, workspace)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("every test passes"),
	});
	updateState(stateFilePath(workspace), (state) => {
		if (state.task?.phase !== "refactor") throw new Error("missing refactor");
		state.task.refactorFinished = true;
	});
	await verifyStop(stop, workspace);
	expect(
		Object.keys(readState(stateFilePath(workspace)).repoPasses ?? {}),
	).toEqual(["api", "web"]);
	expect(readState(stateFilePath(workspace)).task).toMatchObject({
		phase: "review",
	});
	expect(readFileSync(join(workspace, reviewDiffFile), "utf8")).toContain(
		"diff --git a/api/app.js b/api/app.js",
	);
}, 30_000);

test("R5-06: a shared root script change invalidates a repo pass", async () => {
	const project = join(root, "trume/project.yaml");
	writeFileSync(
		project,
		readFileSync(project, "utf8").replace(
			"node test.cjs",
			"node ../scripts/check.js",
		),
	);
	mkdirSync(join(root, "scripts"));
	const script = join(root, "scripts/check.js");
	const config = readProjectConfig(root);
	writeFileSync(script, "process.exit(0);");
	expect((await runSuite(root, config)).passed).toBe(true);
	writeFileSync(script, "process.exit(1);");
	expect((await runSuite(root, config)).passed).toBe(false);
}, 30_000);

test("a repo's pass holds until its own files or a shared root fixture change", async () => {
	const marker = join(temp, "marker.txt");
	for (const repo of repos)
		writeFileSync(
			join(root, repo, "test.cjs"),
			`require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");`,
		);
	const config = readProjectConfig(root);
	const runs = () => readFileSync(marker, "utf8").length;
	await runSuite(root, config);
	expect(runs()).toBe(2);
	await runSuite(root, config);
	expect(runs()).toBe(2);
	// Reserved host files are not shared test inputs.
	mkdirSync(join(root, ".cursor"));
	writeFileSync(join(root, ".cursor/notes.txt"), "x");
	await runSuite(root, config);
	expect(runs()).toBe(2);
	// A fixture at the workspace root feeds every repo's tests.
	mkdirSync(join(root, "tests"));
	writeFileSync(join(root, "tests", "fixture.json"), "{}");
	await runSuite(root, config);
	expect(runs()).toBe(4);
	// A change inside one repo leaves the other repo's pass alone.
	writeFileSync(join(root, "api", "data.json"), "{}");
	await runSuite(root, config);
	expect(runs()).toBe(5);
}, 30_000);

test("the repos of a workspace share one test timeout", async () => {
	for (const repo of repos)
		writeFileSync(join(root, repo, "test.cjs"), "setTimeout(() => {}, 2000);");
	const path = join(root, "trume", "project.yaml");
	const project = readFileSync(path, "utf8");
	writeFileSync(path, `${project}commands:\n  timeout: 3\n`);
	const result = await runSuite(root, readProjectConfig(root));
	expect(result.passed).toBeUndefined();
	expect(result.problem).toContain("web: could not verify (timed out");
}, 30_000);

test("a repo timeout takes precedence over an earlier red test", async () => {
	writeFileSync(join(root, "api", "test.cjs"), "process.exit(1);\n");
	writeFileSync(
		join(root, "code/web", "test.cjs"),
		"setTimeout(() => {}, 5000);\n",
	);
	const path = join(root, "trume", "project.yaml");
	writeFileSync(path, `${readFileSync(path, "utf8")}commands:\n  timeout: 2\n`);
	const result = await runSuite(root, readProjectConfig(root));
	expect(result.problem).toContain("web: could not verify (timed out");
}, 30_000);

test("CODE reruns a green repo whose integration test reads another repo", async () => {
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	const spec = join(root, stagePath(feature, "spec"));
	mkdirSync(dirname(spec), { recursive: true });
	writeFileSync(spec, "## Requirements\n\n- REQ-1: Allow login.\n");
	writeFileSync(join(root, "api", "app.js"), "module.exports = 1;\n");
	writeFileSync(
		join(root, "code/web", "test.cjs"),
		'require("node:assert/strict").equal(require("../../api/app.js"), 1);\n',
	);
	for (const repo of repos) {
		git(join(root, repo), "add", ".");
		git(
			join(root, repo),
			"commit",
			"--allow-empty",
			"-qm",
			"integration fixture",
		);
	}
	startTaskWorktree(root, "T01");
	const stop = {
		cli: "claude",
		sessionId: "task",
		cwd: workspace,
		kind: "stop",
		stopHookActive: false,
	} as const;
	writeFileSync(
		join(workspace, "api", "requirement.test.cjs"),
		'// REQ-1\nrequire("node:assert/strict").equal(require("./app.js"), 2);\n',
	);
	writeFileSync(
		join(workspace, "api", "test.cjs"),
		'require("./requirement.test.cjs");\n',
	);
	await verifyStop(stop, workspace);
	expect(readState(stateFilePath(workspace)).task?.phase).toBe("code");
	writeFileSync(join(workspace, "api", "app.js"), "module.exports = 2;\n");
	updateState(stateFilePath(workspace), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.codeVerifiedBy = {
			agentId: "impl-1",
			agentType: "implementer",
			model: "haiku",
			at: new Date().toISOString(),
		};
	});
	await verifyStop(stop, workspace);
	expect(readState(stateFilePath(workspace)).task?.phase).toBe("code");
}, 30_000);

test("a spent timeout leaves the remaining repos unrun", async () => {
	const marker = join(temp, "marker.txt");
	for (const repo of repos)
		writeFileSync(
			join(root, repo, "test.cjs"),
			`require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x"); setTimeout(() => {}, 3000);`,
		);
	const path = join(root, "trume", "project.yaml");
	const project = readFileSync(path, "utf8");
	writeFileSync(path, `${project}commands:\n  timeout: 1\n`);
	const result = await runSuite(root, readProjectConfig(root));
	expect(result.problem).toContain("api: could not verify (timed out");
	expect(result.output).toContain("[web] node test.cjs");
	expect(readFileSync(marker, "utf8")).toBe("x");
}, 30_000);

test("ignored files that match paths.tests feed the repo they sit in", () => {
	const path = join(root, "trume", "project.yaml");
	const project = readFileSync(path, "utf8");
	writeFileSync(path, `${project}paths:\n  tests: ["api/local/**"]\n`);
	writeFileSync(join(root, "api", ".gitignore"), "local/\n");
	mkdirSync(join(root, "api", "local"));
	const config = readProjectConfig(root);
	writeFileSync(join(root, "api", "local", "data.json"), "a");
	const first = suiteFingerprint(root, config, true);
	expect(first).toBeString();
	writeFileSync(join(root, "api", "local", "data.json"), "b");
	expect(suiteFingerprint(root, config, true)).not.toBe(first);
});

test("R5-09: a failed workspace merge restores parent reports, plan and catalog", () => {
	const plan = "trume/05-plans/F001-login.md";
	const original = "## Tasks\n### T01 Login\n- [ ] Login\n";
	const catalog = "trume/component-catalog.md";
	const reports = "trume/06-implementation/F001-login";
	writeFileSync(join(root, plan), original);
	writeFileSync(join(root, catalog), "Existing\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, plan), original.replace("[ ]", "[x]"));
	writeFileSync(join(workspace, catalog), "Updated\n");
	for (const dir of [root, workspace])
		mkdirSync(join(dir, reports), { recursive: true });
	writeFileSync(join(root, reports, "T01-review.md"), "Original\n");
	writeFileSync(join(workspace, reports, "T01-review.md"), "Revised\n");
	writeFileSync(join(workspace, reports, "T01-review-2.md"), "New\n");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) delete state.feature.tasks;
	});
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toContain("no longer tracks F001");
	expect(readFileSync(join(root, reports, "T01-review.md"), "utf8")).toBe(
		"Original\n",
	);
	expect(existsSync(join(root, reports, "T01-review-2.md"))).toBe(false);
	expect(readFileSync(join(root, plan), "utf8")).toBe(original);
	expect(readFileSync(join(root, catalog), "utf8")).toBe("Existing\n");
}, 30_000);

test("R6-06: workspace architecture edits merge only against their base", () => {
	const file = "trume/architecture.md";
	const parent = join(root, file);
	const planned = { ...task, files: [...task.files, file] };
	const setTasks = (tasks: (typeof task)[]) =>
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.tasks = tasks;
		});
	setTasks([planned]);
	writeFileSync(parent, "Original\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, file), "Login component\n");
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), planned);

	writeFileSync(parent, "Concurrent edit\n");
	expect(merge()).toContain(`merge conflict: ${file}`);
	expect(readFileSync(parent, "utf8")).toBe("Concurrent edit\n");

	writeFileSync(parent, "Original\n");
	setTasks([]);
	expect(merge()).toContain("no longer tracks F001");
	expect(readFileSync(parent, "utf8")).toBe("Original\n");

	setTasks([planned]);
	expect(merge()).toBeUndefined();
	expect(readFileSync(parent, "utf8")).toBe("Login component\n");
}, 30_000);

test("keeps the catalog entries a workspace task added, next to entries merged since", () => {
	const catalog = "trume/component-catalog.md";
	writeFileSync(join(root, catalog), "# Catalog\n\n### Button\n\nUI.\n");
	startTaskWorktree(root, "T01");
	const web = join(root, "code/web");
	const webTip = git(web, "rev-parse", featureBranch);
	git(web, "switch", "main");
	git(web, "commit", "--allow-empty", "-qm", "main advanced");
	writeFileSync(
		join(workspace, catalog),
		"# Catalog\n\n### Button\n\nUI.\n\n### Input\n\nField.\n",
	);
	// Another task merged its own entry in the meantime.
	writeFileSync(
		join(root, catalog),
		"# Catalog\n\n### Avatar\n\nImage.\n\n### Button\n\nUI.\n",
	);
	writeFileSync(join(workspace, "api", "app.js"), "export const login = 1;\n");
	const child = readState(stateFilePath(workspace));
	const lock = spyOn(locks, "withWorkspaceWorktrees").mockImplementationOnce(
		() => {
			throw new Error("could not lock worktrees");
		},
	);
	try {
		expect(mergeTaskWorktree(workspace, child, task)).toBe(
			"could not lock worktrees",
		);
		expect(readLocks(root).T01?.merged).toBeUndefined();
	} finally {
		lock.mockRestore();
	}
	expect(mergeTaskWorktree(workspace, child, task)).toBeUndefined();
	expect(readState(stateFilePath(root)).feature?.repos?.web?.lastCommit).toBe(
		webTip,
	);
	expect(readFileSync(join(root, catalog), "utf8")).toBe(
		"# Catalog\n\n### Avatar\n\nImage.\n\n### Button\n\nUI.\n\n### Input\n\nField.\n",
	);
	pruneMergedWorktrees(root);
	expect(readFileSync(join(root, catalog), "utf8")).toContain("### Input");
}, 30_000);

test("keeps a child worktree with a late commit until the feature branch contains it", () => {
	startTaskWorktree(root, "T01");
	const api = join(root, "api");
	const apiTask = join(workspace, "api");
	writeFileSync(join(apiTask, "app.js"), "export const login = 1;\n");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	git(apiTask, "commit", "--allow-empty", "-qm", "late task commit");
	const late = git(apiTask, "rev-parse", "HEAD");
	git(api, "switch", "main");
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(git(apiTask, "rev-parse", "HEAD")).toBe(late);
	expect(left.join("\n")).toContain("commits that were not merged");
	expect(readLocks(root).T01?.merged).toBe(true);

	git(api, "switch", featureBranch);
	git(api, "merge", "--quiet", taskBranch);
	git(api, "switch", "main");
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(workspace)).toBe(false);
}, 30_000);

test("merges only the changed repo and marks the task and lock complete", () => {
	startTaskWorktree(root, "T01");
	const web = join(root, "code/web");
	const before = git(web, "rev-parse", "HEAD");
	const review = "trume/06-implementation/F001-login/T01-review.md";
	mkdirSync(dirname(join(workspace, review)), { recursive: true });
	writeFileSync(join(workspace, review), "VERDICT: pass\n");
	// A resumed task numbers its reports past the first three.
	const reviews = dirname(review);
	writeFileSync(join(workspace, reviews, "T01-review-4.md"), "VERDICT: fail\n");
	writeFileSync(join(workspace, reviews, "T01-review-notes.md"), "Notes\n");
	writeFileSync(join(workspace, reviews, "T02-review.md"), "Other task\n");
	const catalog = "trume/component-catalog.md";
	writeFileSync(join(workspace, catalog), "# Catalog\n\n### New input\n");
	writeFileSync(join(workspace, "api", "app.js"), "export const login = 1;\n");
	const testFile = "api/login.test.js";
	const path = join(workspace, testFile);
	writeFileSync(path, "// REQ-1\n");
	const childState = stateFilePath(workspace);
	updateState(childState, (child) => {
		if (!child.task) throw new Error("Expected a workspace task");
		child.task.phase = "done";
		child.task.lockedTests = { [testFile]: hashFile(path) };
		child.task.testReqs = { [testFile]: ["REQ-1"] };
	});
	expect(
		mergeTaskWorktree(workspace, readState(childState), task),
	).toBeUndefined();
	const api = join(root, "api");
	expect(git(api, "log", "-1", "--format=%s")).toBe(
		`Merge T01 (F001) into ${featureBranch}`,
	);
	expect(git(api, "log", "-1", "--format=%s", "HEAD^2")).toBe(
		"feat(F001): T01 Login",
	);
	expect(git(api, "show", "HEAD:app.js")).toBe("export const login = 1;");
	expect(git(web, "rev-parse", "HEAD")).toBe(before);
	expect(readFileSync(join(root, review), "utf8")).toBe("VERDICT: pass\n");
	expect(readFileSync(join(root, reviews, "T01-review-4.md"), "utf8")).toBe(
		"VERDICT: fail\n",
	);
	expect(existsSync(join(root, reviews, "T01-review-notes.md"))).toBe(false);
	expect(existsSync(join(root, reviews, "T02-review.md"))).toBe(false);
	// Cleanup keeps files the merge did not carry back; these two are test input.
	rmSync(join(workspace, reviews, "T01-review-notes.md"));
	rmSync(join(workspace, reviews, "T02-review.md"));
	expect(readFileSync(join(root, catalog), "utf8")).toContain("### New input");
	const feature = readState(stateFilePath(root)).feature;
	expect(feature).toMatchObject({
		phase: "evaluate",
		tasks: [{ done: true }],
		testReqs: { [testFile]: ["REQ-1"] },
	});
	expect(readLocks(root).T01?.merged).toBe(true);
	if (!feature) throw new Error("Expected a feature");
	const config = readProjectConfig(root);
	expect(shippedRepos(root, config, feature)).toEqual(["api"]);
	const delivery = `## Delivery\n| Repository | Commit |\n| --- | --- |\n| api | ${git(api, "rev-parse", "HEAD")} |`;
	expect(staleDeliveryRows(root, config, delivery)).toEqual([]);
	expect(startNextTask(root, "s2", true)).toBeUndefined();
}, 30_000);

test.each(["conflict", "wrong branch", "commit failure"] as const)(
	"a later repo's %s leaves every parent clean and the task retryable",
	(failure) => {
		startTaskWorktree(root, "T01");
		const web = join(root, "code/web");
		const webTask = join(workspace, "code/web");
		if (failure === "conflict") {
			writeFileSync(join(web, "app.js"), "export const web = 'parent';\n");
			git(web, "commit", "-qam", "parent change");
		} else if (failure === "wrong branch") {
			git(web, "switch", "-q", "main");
		} else {
			const hooks = join(web, ".git", "hooks");
			git(web, "config", "core.hooksPath", hooks);
			writeFileSync(join(hooks, "commit-msg"), "#!/bin/sh\nexit 1\n", {
				mode: 0o755,
			});
		}
		writeFileSync(join(workspace, "api", "app.js"), "export const api = 1;\n");
		writeFileSync(join(webTask, "app.js"), "export const web = 'task';\n");
		if (failure === "commit failure")
			git(
				webTask,
				"-c",
				"core.hooksPath=disabled",
				"commit",
				"-qam",
				"task change",
			);
		const before = repos.map((repo) =>
			git(join(root, repo), "rev-parse", "HEAD"),
		);
		const reason = mergeTaskWorktree(
			workspace,
			readState(stateFilePath(workspace)),
			task,
		);
		expect(reason).toContain("web:");
		if (failure === "conflict") expect(reason).toContain("app.js");
		expect(
			repos.map((repo) => git(join(root, repo), "rev-parse", "HEAD")),
		).toEqual(before);
		for (const repo of repos) {
			expect(git(join(root, repo), "status", "--porcelain")).toBe("");
			expect(existsSync(join(root, repo, ".git", "MERGE_HEAD"))).toBe(false);
		}
		expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(
			false,
		);
		expect(readLocks(root).T01?.merged).toBeUndefined();
	},
	30_000,
);

test.each([false, true])(
	"prunes a merged task workspace with extra user files: %s",
	(keepFile) => {
		startTaskWorktree(root, "T01");
		writeFileSync(
			join(workspace, "api", "app.js"),
			"export const login = 1;\n",
		);
		expect(
			mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
		).toBeUndefined();
		if (keepFile) {
			writeFileSync(join(workspace, "notes.txt"), "keep me\n");
			const customAgent = join(workspace, ".claude", "agents", "custom.md");
			writeFileSync(customAgent, "# My agent\n");
			expect(startNextTask(root, "main")).toContain(
				`left ${workspace}: it holds files trume did not create`,
			);
			expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe(
				"keep me\n",
			);
			expect(readFileSync(customAgent, "utf8")).toBe("# My agent\n");
		} else {
			git(join(root, "api"), "branch", "-m", "renamed-feature");
			expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
		}
		for (const repo of repos) {
			expect(existsSync(join(workspace, repo))).toBe(false);
			expect(git(join(root, repo), "branch", "--list", taskBranch)).toBe("");
		}
		for (const dir of ["trume", ".trume", ".codex/agents"]) {
			expect(existsSync(join(workspace, dir))).toBe(false);
		}
		expect(existsSync(join(workspace, ".claude/agents/implementer.md"))).toBe(
			false,
		);
		expect(existsSync(join(workspace, ".claude/agents"))).toBe(keepFile);
		expect(existsSync(workspace)).toBe(keepFile);
		expect(readLocks(root)).toEqual({});
	},
	30_000,
);

test("Bug 9a: prune keeps user files and removes the numbered replacement workspace", () => {
	writeFileSync(join(root, "trume", "guide.md"), "# Guide\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, "api", "app.js"), "export const login = 1;\n");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	const guide = join(workspace, "trume", "guide.md");
	const notes = join(workspace, "trume", "05-plans", "notes.md");
	writeFileSync(guide, "# Guide, edited in the task\n");
	writeFileSync(notes, "task notes\n");
	const left: string[] = [];
	const plan = join(workspace, "trume/05-plans/F001-login.md");
	const catalog = join(workspace, "trume/component-catalog.md");
	writeFileSync(plan, "# Login, edited after merge\n");
	writeFileSync(catalog, "# Catalog, edited after merge\n");
	expect(pruneMergedWorktrees(root, left)).toEqual(["T01"]);
	expect(left).toEqual([
		`left ${workspace}: it holds files trume did not create`,
	]);
	expect(readFileSync(guide, "utf8")).toBe("# Guide, edited in the task\n");
	expect(readFileSync(notes, "utf8")).toBe("task notes\n");
	// What the merge carried back, or left untouched, is removed.
	expect(existsSync(join(workspace, "trume", "project.yaml"))).toBe(false);
	expect(readFileSync(plan, "utf8")).toBe("# Login, edited after merge\n");
	expect(readFileSync(catalog, "utf8")).toBe("# Catalog, edited after merge\n");
	for (const repo of repos)
		expect(existsSync(join(workspace, repo))).toBe(false);
	expect(existsSync(join(workspace, ".trume"))).toBe(false);
	updateState(stateFilePath(root), (state) => {
		const feature = state.feature;
		const reopened = feature?.tasks?.[0];
		if (!feature || !reopened) throw new Error("missing task");
		feature.phase = "implement";
		reopened.done = false;
	});
	const reopened = startTaskWorktree(root, "T01");
	expect(reopened.path).toBe(`${workspace}.2`);
	const state = readState(stateFilePath(reopened.path));
	expect(state.task?.phase).toBe("test");
	expect(mergeTaskWorktree(reopened.path, state, task)).toBeUndefined();
	for (const suffix of [".1", ".2.old", ".2"]) {
		locks.updateLocks(root, (all) => {
			if (all.T01) all.T01.worktree = workspace + suffix;
		});
		if (suffix !== ".2") expect(pruneMergedWorktrees(root)).toEqual([]);
	}
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(readLocks(root).T01).toBeUndefined();
	expect(existsSync(reopened.path)).toBe(false);
	for (const repo of repos)
		expect(git(join(root, repo), "branch", "--list", taskBranch)).toBe("");
	expect(readFileSync(notes, "utf8")).toBe("task notes\n");
}, 30_000);

test.each(["spec", "test command", "test command after review"] as const)(
	"a workspace task must match the parent's current %s before merge",
	(change) => {
		const feature = readState(stateFilePath(root)).feature;
		if (!feature) throw new Error("missing feature");
		const spec = join(root, stagePath(feature, "spec"));
		mkdirSync(dirname(spec), { recursive: true });
		writeFileSync(spec, "## Requirements\n\n- REQ-1: Allow login.\n");
		startTaskWorktree(root, "T01");
		updateState(stateFilePath(workspace), (state) => {
			if (state.task)
				state.task.reviewContract = reviewContract(
					workspace,
					state.feature,
					readProjectConfig(workspace),
				);
		});
		if (change === "spec") {
			writeFileSync(spec, "## Requirements\n\n- REQ-1: Require MFA.\n");
		} else {
			const path = join(root, "trume/project.yaml");
			writeFileSync(
				path,
				readFileSync(path, "utf8").replace("node test.cjs", "node mfa.cjs"),
			);
			if (change === "test command after review")
				writeFileSync(
					join(workspace, "trume/project.yaml"),
					readFileSync(path),
				);
		}
		const api = join(root, "api");
		const head = git(api, "rev-parse", "HEAD");
		writeFileSync(join(workspace, "api/app.js"), "export const login = 1;\n");
		expect(
			mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
		).toContain(change === "spec" ? "spec" : "test command");
		expect(git(api, "rev-parse", "HEAD")).toBe(head);
	},
);

test("a task merge can retry after a parent review report write fails", () => {
	startTaskWorktree(root, "T01");
	const review = "trume/06-implementation/F001-login/T01-review.md";
	const destination = join(root, review);
	mkdirSync(destination, { recursive: true });
	mkdirSync(dirname(join(workspace, review)), { recursive: true });
	writeFileSync(join(workspace, review), "VERDICT: pass\n");
	const api = join(root, "api");
	const before = git(api, "rev-parse", "HEAD");
	writeFileSync(join(workspace, "api/app.js"), "export const login = 1;\n");
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task);
	expect(merge()).toContain("T01-review.md");
	expect(git(api, "rev-parse", "HEAD")).toBe(before);
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(false);
	rmSync(destination, { recursive: true });
	expect(merge()).toBeUndefined();
	expect(readFileSync(destination, "utf8")).toBe("VERDICT: pass\n");
});

test.each(["merge", "commit"] as const)(
	"a workspace merge stops if a later checkout switches during the first %s",
	(during) => {
		startTaskWorktree(root, "T01");
		for (const repo of repos)
			writeFileSync(
				join(workspace, repo, "app.js"),
				"export const login = 1;\n",
			);
		const api = join(root, "api");
		const web = join(root, "code/web");
		const heads = [
			git(api, "rev-parse", "HEAD"),
			git(web, "rev-parse", "main"),
		];
		const original = gitCommands.git;
		const switchBranch = spyOn(gitCommands, "git").mockImplementation(
			(dir, args) => {
				if (dir === api && args[0] === during) {
					if (during === "commit") git(web, "merge", "--abort");
					git(web, "switch", "-q", "main");
				}
				return original(dir, args);
			},
		);
		try {
			const failure = mergeTaskWorktree(
				workspace,
				readState(stateFilePath(workspace)),
				task,
			);
			expect(failure).toContain("web: the parent branch or HEAD changed");
			if (during === "commit")
				expect(failure).toContain(
					"could not undo the merge because the branch or HEAD changed",
				);
		} finally {
			switchBranch.mockRestore();
		}
		expect([
			git(api, "rev-parse", "HEAD"),
			git(web, "rev-parse", "HEAD"),
		]).toEqual(heads);
		expect(git(web, "branch", "--show-current")).toBe("main");
	},
);

test("a merged lock of another feature does not finish the task", () => {
	startTaskWorktree(root, "T01");
	locks.updateLocks(root, (all) => {
		const lock = all.T01;
		if (lock) all.T01 = { ...lock, branch: "trume/F000-T01", merged: true };
	});
	writeFileSync(join(workspace, "api", "app.js"), "export const login = 1;\n");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toContain("T01 no longer has an active lock for F001");
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(false);
}, 30_000);

test("prune keeps ignored user files in a child worktree", () => {
	startTaskWorktree(root, "T01");
	const api = join(root, "api");
	const apiTask = join(workspace, "api");
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	writeFileSync(join(api, ".git", "info", "exclude"), "local-settings.json\n");
	const settings = join(apiTask, "local-settings.json");
	writeFileSync(settings, "{}\n");
	expect(startNextTask(root, "main")).toContain(
		`left ${workspace}: it holds files trume did not create`,
	);
	expect(readFileSync(settings, "utf8")).toBe("{}\n");
	expect(readLocks(root).T01?.merged).toBe(true);

	// Cleanup kept api and removed the other checkout. Reopening needs both.
	const webTask = join(workspace, "code/web");
	expect(existsSync(webTask)).toBe(false);
	const web = join(root, "code/web");
	git(web, "commit", "--allow-empty", "-qm", "parent advanced");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature?.tasks?.[0]) throw new Error("Expected T01");
		state.feature.phase = "implement";
		state.feature.tasks[0].done = false;
	});
	mkdirSync(dirname(webTask), { recursive: true });
	writeFileSync(webTask, "Keep this file.\n");
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"is not a workspace directory",
	);
	expect(readFileSync(webTask, "utf8")).toBe("Keep this file.\n");
	expect(readLocks(root).T01?.merged).toBe(true);
	rmSync(webTask);
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
	expect(readFileSync(settings, "utf8")).toBe("{}\n");
	expect(git(webTask, "rev-parse", "HEAD")).toBe(git(web, "rev-parse", "HEAD"));
	const reopened = readState(stateFilePath(workspace));
	expect(reopened.task?.phase).toBe("test");
	expect(readLocks(root).T01?.merged).toBeUndefined();
	expect(mergeTaskWorktree(workspace, reopened, task)).toBeUndefined();

	rmSync(settings);
	const moved = join(temp, "saved-api");
	renameSync(apiTask, moved);
	writeFileSync(apiTask, "Keep this user file.\n");
	expect(pruneMergedWorktrees(root)).toEqual([]);
	expect(readFileSync(apiTask, "utf8")).toBe("Keep this user file.\n");
	rmSync(apiTask);
	renameSync(moved, apiTask);
	const realGit = gitCommands.git;
	const remove = spyOn(gitCommands, "git").mockImplementation((cwd, args) =>
		cwd === api && args[0] === "worktree" && args[1] === "remove"
			? { ok: false, out: "worktree in use" }
			: realGit(cwd, args),
	);
	try {
		expect(pruneMergedWorktrees(root)).toEqual([]);
		expect(existsSync(apiTask)).toBe(true);
		expect(readLocks(root).T01?.merged).toBe(true);
	} finally {
		remove.mockRestore();
	}
	writeFileSync(stateFilePath(workspace), "{invalid");
	const deleteBranch = spyOn(gitCommands, "git").mockImplementation(
		(cwd, args) =>
			cwd === api && args.includes("-d")
				? { ok: false, out: "could not delete the branch" }
				: realGit(cwd, args),
	);
	try {
		const cleanupNotes: string[] = [];
		expect(pruneMergedWorktrees(root, cleanupNotes)).toEqual([]);
		expect(cleanupNotes.join("\n")).toContain(taskBranch);
		expect(readLocks(root).T01?.merged).toBe(true);
	} finally {
		deleteBranch.mockRestore();
	}
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(workspace)).toBe(false);
}, 30_000);

test("starting a task workspace keeps pre-switch HEAD as base when a repo already has feature commits", () => {
	const web = join(root, "code/web");
	const mainHead = git(web, "rev-parse", "HEAD");
	git(web, "switch", "-qc", featureBranch);
	writeFileSync(join(web, "app.js"), "export const shipped = 1;\n");
	git(web, "commit", "-qam", "feat: prior web commit");
	const featureHead = git(web, "rev-parse", "HEAD");
	git(web, "switch", "-q", "main");

	startTaskWorktree(root, "T01");
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	expect(feature.repos?.web).toEqual({
		branch: featureBranch,
		lastCommit: featureHead,
		base: mainHead,
	});
	expect(shippedRepos(root, readProjectConfig(root), feature)).toEqual(["web"]);
}, 30_000);

test("a reviewed baseline cannot be approved in a task workspace", async () => {
	const projectYaml = join(root, "trume", "project.yaml");
	writeFileSync(
		projectYaml,
		`mode: inherit\n${readFileSync(projectYaml, "utf8")}`,
	);
	mkdirSync(join(root, "trume", "00-baseline"), { recursive: true });
	writeFileSync(
		join(root, "trume", "00-baseline", "baseline.md"),
		[
			"# Baseline",
			"",
			"## Stack and Commands",
			"Node.js, node test.cjs.",
			"",
			"## Module Map",
			"api and code/web.",
			"",
			"## Existing Test State",
			"Smoke tests pass.",
			"",
			"## Tech Debt and Risks",
			"None noted.",
			"",
			"## UI Inventory",
			"- UI: none",
			"",
			"## Feature Backlog",
			"- F001: Login",
			"",
			"## Open Questions",
			"None.",
			"",
		].join("\n"),
	);
	startTaskWorktree(root, "T01");
	const stateFile = stateFilePath(workspace);
	updateState(stateFile, (state) => {
		state.documentReviews = documentReviewVersions(workspace, state);
	});
	const result = await runCli(workspace, ["approve", "baseline"]);
	expect(result.code).toBe(2);
	expect(result.stderr).toMatch(/update and approve.*main checkout/i);
	expect(result.stderr).toContain(root);
	expect(readState(stateFile).baselineApproval).toBeUndefined();
	expect(readState(stateFilePath(root)).baselineApproval).toBeUndefined();
}, 30_000);
