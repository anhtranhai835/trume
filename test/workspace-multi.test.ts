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
	shippedRepos,
	staleDeliveryRows,
} from "../src/core/feature-evaluation.ts";
import { startNextTask } from "../src/core/feature-tasks.ts";
import * as gitCommands from "../src/core/git.ts";
import { stagedFeature, stagePath } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { syncRepoBranches } from "../src/core/repos.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import {
	productSnapshot,
	reviewContract,
	reviewDiffFile,
	writeReviewDiff,
} from "../src/core/review-diff.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { changedFiles, filesOutsideScope } from "../src/core/task-changes.ts";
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

test("D1: REQ-1 changing a shared script during REVIEW invalidates the verdict", async () => {
	updateState(stateFilePath(root), (state) => {
		state.feature?.tasks?.[0]?.files.push("shared.js");
	});
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, "shared.js"), "review this");
	updateState(stateFilePath(workspace), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "refactor";
		state.task.refactorFinished = true;
	});
	const event = { cli: "claude", sessionId: "s1", cwd: workspace } as const;
	await verifyStop(
		{ ...event, kind: "stop", stopHookActive: false },
		workspace,
	);
	expect(readState(stateFilePath(workspace)).task?.phase).toBe("review");
	const reviewer = { ...event, agentId: "review", agentType: "reviewer" };
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, workspace);
	writeFileSync(join(workspace, "shared.js"), "unreviewed");
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			stopHookActive: false,
			lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
		},
		workspace,
	);
	expect(readState(stateFilePath(workspace)).task?.phase).toBe("code");
}, 30_000);

test("D10: REQ-1 single execution reviews planned workspace root files", () => {
	const config = join(root, "trume/project.yaml");
	writeFileSync(
		config,
		readFileSync(config, "utf8").replace("multi", "single"),
	);
	updateState(stateFilePath(root), (state) => {
		state.feature?.tasks?.[0]?.files.push("shared.js", "old.js", "new.js");
	});
	for (const file of ["shared.js", "old.js"])
		writeFileSync(join(root, file), "before");
	startNextTask(root, "s1");
	writeFileSync(join(root, "shared.js"), "after");
	writeFileSync(join(root, "new.js"), "added");
	rmSync(join(root, "old.js"));
	expect(
		writeReviewDiff(root, readState(stateFilePath(root)).task),
	).toBeUndefined();
	const diff = readFileSync(join(root, reviewDiffFile), "utf8");
	expect(diff).toContain("Modified: shared.js");
	expect(diff).toContain("Deleted: old.js");
	expect(diff).toContain("# new.js");
});

test("E3: REQ-1 review and scope warnings include unplanned root code", () => {
	const config = join(root, "trume/project.yaml");
	writeFileSync(
		config,
		readFileSync(config, "utf8").replace("multi", "single"),
	);
	const shared = join(root, "shared.js");
	writeFileSync(shared, "before");
	writeFileSync(join(root, "stable.js"), "unchanged");
	startNextTask(root, "s1");
	const active = readState(stateFilePath(root)).task;
	if (!active) throw new Error("missing task");
	writeFileSync(shared, "after");
	expect(writeReviewDiff(root, active)).toBeUndefined();
	const diff = readFileSync(join(root, reviewDiffFile), "utf8");
	expect(diff).toContain("Modified: shared.js");
	expect(diff).not.toContain("stable.js");
	expect(
		filesOutsideScope(root, active, readProjectConfig(root).paths),
	).toEqual(["shared.js"]);
});

test("C1: REQ-1 review lists changed, added and deleted workspace files", () => {
	const architecture = "trume/architecture.md";
	updateState(stateFilePath(root), (state) => {
		state.feature?.tasks?.[0]?.files.push(architecture);
	});
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node check.js\n",
		{
			flag: "a",
		},
	);
	for (const file of ["check.js", "old.js", "stable.js", architecture])
		writeFileSync(join(root, file), "original");
	startTaskWorktree(root, "T01");
	for (const file of ["check.js", "new.js", architecture])
		writeFileSync(join(workspace, file), "updated");
	rmSync(join(workspace, "old.js"));
	const child = readState(stateFilePath(workspace));
	expect(writeReviewDiff(workspace, child.task)).toBeUndefined();
	const diff = readFileSync(join(workspace, reviewDiffFile), "utf8");
	expect(diff).toContain("Modified: check.js");
	expect(diff).toContain("Modified: trume/architecture.md");
	expect(diff).toContain("Deleted: old.js");
	expect(diff).toContain("# new.js");
	expect(diff).not.toContain("stable.js");
}, 30_000);

test("C2: REQ-1 per-repo suites merge planned root files over the original", () => {
	const file = "scripts/shared.js";
	const planned = { ...task, files: [...task.files, file] };
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = [planned];
	});
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, file), "original");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, file), "task");
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), planned);
	writeFileSync(join(root, file), "parent");
	expect(merge()).toContain(file);
	expect(readFileSync(join(root, file), "utf8")).toBe("parent");
	writeFileSync(join(root, file), "original");
	expect(merge()).toBeUndefined();
	expect(readFileSync(join(root, file), "utf8")).toBe("task");
}, 30_000);

test.skipIf(process.platform === "win32")(
	"C3: REQ-1 rollback restores a deleted script's permissions",
	() => {
		const script = join(root, "run.test.js");
		writeFileSync(script, "#!/usr/bin/env node\n");
		chmodSync(script, 0o751);
		startTaskWorktree(root, "T01");
		rmSync(join(workspace, "run.test.js"));
		writeFileSync(join(workspace, "new.test.js"), "// REQ-1");
		mkdirSync(join(root, "new.test.js"));
		expect(
			mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
		).toContain("new.test.js");
		expect(statSync(script).mode & 0o777).toBe(0o751);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"E9: REQ-1 legacy executable copies merge only when both sides agree",
	() => {
		const file = "run.test.js";
		const parent = join(root, file);
		writeFileSync(parent, "#!/usr/bin/env node\n", { mode: 0o755 });
		startTaskWorktree(root, "T01");
		const path = stateFilePath(workspace);
		updateState(path, (state) => {
			state.workspaceRootCopies = { [file]: hashFile(parent) };
		});
		const merge = () => mergeTaskWorktree(workspace, readState(path), task);
		chmodSync(join(workspace, file), 0o644);
		expect(merge()).toContain(file);
		chmodSync(join(workspace, file), statSync(parent).mode);
		expect(merge()).toBeUndefined();
		expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
		expect(existsSync(join(workspace, file))).toBe(false);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"D11: REQ-1 workspace merges deliver executable scripts and mode-only edits",
	() => {
		const files = ["existing.sh", "new.sh"];
		const planned = { ...task, files };
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.tasks = [planned];
		});
		writeFileSync(join(root, "existing.sh"), "#!/bin/sh\n");
		chmodSync(join(root, "existing.sh"), 0o640);
		startTaskWorktree(root, "T01");
		writeFileSync(join(workspace, "new.sh"), "#!/bin/sh\n");
		for (const file of files) chmodSync(join(workspace, file), 0o755);
		const child = readState(stateFilePath(workspace));
		expect(writeReviewDiff(workspace, child.task)).toBeUndefined();
		expect(readFileSync(join(workspace, reviewDiffFile), "utf8")).toContain(
			"Modified: existing.sh",
		);
		const collision = join(root, "new.sh");
		mkdirSync(collision);
		expect(mergeTaskWorktree(workspace, child, planned)).toContain("new.sh");
		expect(statSync(join(root, "existing.sh")).mode & 0o777).toBe(0o640);
		rmSync(collision, { recursive: true });
		expect(mergeTaskWorktree(workspace, child, planned)).toBeUndefined();
		for (const file of files)
			expect(statSync(join(root, file)).mode & 0o777).toBe(0o755);
	},
	30_000,
);

test("B3 REQ-1: editing a root script after review blocks merge", () => {
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node check.js\n",
		{
			flag: "a",
		},
	);
	writeFileSync(join(root, "check.js"), "original\n");
	startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(workspace));
	if (!child.task) throw new Error("missing task");
	child.task.reviewedProduct = productSnapshot(workspace, child.task);
	writeFileSync(join(workspace, "check.js"), "unreviewed\n");
	expect(mergeTaskWorktree(workspace, child, task)).toContain(
		"code changed after review",
	);
	expect(readFileSync(join(root, "check.js"), "utf8")).toBe("original\n");
}, 30_000);

test("B8 REQ-1: planned architecture changes merge only over the original", () => {
	const file = "trume/architecture.md";
	const planned = { ...task, files: [...task.files, file] };
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = [planned];
	});
	writeFileSync(join(root, file), "original");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, file), "new data model");
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), planned);
	writeFileSync(join(root, file), "parent edit");
	expect(merge()).toContain(file);
	expect(readFileSync(join(root, file), "utf8")).toBe("parent edit");
	writeFileSync(join(root, file), "original");
	expect(merge()).toBeUndefined();
	expect(readFileSync(join(root, file), "utf8")).toBe("new data model");
}, 30_000);

test("B9 REQ-1: root deletions roll back on failure and merge on retry", () => {
	const file = "obsolete.test.js";
	writeFileSync(join(root, file), "original");
	startTaskWorktree(root, "T01");
	rmSync(join(workspace, file));
	writeFileSync(join(workspace, "new.test.js"), "// REQ-1\n");
	const collision = join(root, "new.test.js");
	mkdirSync(collision);
	const merge = () =>
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task);
	expect(merge()).toContain("new.test.js");
	expect(readFileSync(join(root, file), "utf8")).toBe("original");
	rmSync(collision, { recursive: true });
	expect(merge()).toBeUndefined();
	expect(existsSync(join(root, file))).toBe(false);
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
	// Copying the parent's version into the task settles the difference.
	writeFileSync(
		join(workspace, "scripts/checks/suite.cjs"),
		readFileSync(parentScript),
	);
	expect(
		mergeTaskWorktree(workspace, readState(stateFilePath(workspace)), task),
	).toBeUndefined();
	writeFileSync(parentScript, originalScript);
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
	// Other root files are no test input.
	writeFileSync(join(root, "notes.txt"), "x");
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

test("E2: REQ-1 reattaching a workspace protects unmerged catalog edits", () => {
	const file = "trume/component-catalog.md";
	writeFileSync(join(root, file), "# Catalog\n");
	startTaskWorktree(root, "T01");
	const local = join(workspace, file);
	writeFileSync(local, "# Catalog\n### Button\n");
	locks.updateLocks(root, (current) => {
		delete current.T01;
	});
	expect(() => startTaskWorktree(root, "T01")).toThrow(file);
	expect(readFileSync(local, "utf8")).toContain("### Button");
	expect(readLocks(root).T01).toBeUndefined();
	writeFileSync(local, "# Catalog\n");
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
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
	expect(staleDeliveryRows(root, config, delivery)).toEqual([
		expect.stringContaining("pull request"),
	]);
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
}, 30_000);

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

function mergeWorkspaceTask(path = workspace, planned = task) {
	return mergeTaskWorktree(path, readState(stateFilePath(path)), planned);
}

function reopenTask() {
	updateState(stateFilePath(root), (state) => {
		if (!state.feature?.tasks?.[0]) throw new Error("Expected T01");
		state.feature.phase = "implement";
		state.feature.tasks[0].done = false;
	});
}

test("REQ-1 output the workspace root ignores is neither reviewed nor merged", () => {
	writeFileSync(
		join(root, "trume/project.yaml"),
		"commands:\n  test: node check.js\n",
		{ flag: "a" },
	);
	writeFileSync(
		join(root, ".gitignore"),
		".trume/\n/api/\n/code/web/\ncoverage/\n",
	);
	git(root, "init", "-q");
	startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(workspace)).task;
	if (!inside) throw new Error("Expected T01");
	const before = productSnapshot(workspace, inside);
	mkdirSync(join(workspace, "coverage"));
	writeFileSync(join(workspace, "coverage/lcov.info"), "task run\n");
	expect(productSnapshot(workspace, inside)).toBe(before);
	writeFileSync(join(workspace, "check.js"), "// REQ-1\n");
	expect(productSnapshot(workspace, inside)).not.toBe(before);
	expect(mergeWorkspaceTask()).toBeUndefined();
	expect(existsSync(join(root, "check.js"))).toBe(true);
	expect(existsSync(join(root, "coverage"))).toBe(false);
}, 30_000);

test("REQ-1 a restart refuses to overwrite documents edited in the task workspace", () => {
	const glossary = "trume/glossary.md";
	writeFileSync(join(root, glossary), "# Glossary\n");
	writeFileSync(join(root, "api/.git/info/exclude"), "local.json\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, "api/local.json"), "{}\n");
	const edited = "# Glossary\n- Session: a signed-in visit\n";
	writeFileSync(join(workspace, glossary), edited);
	// The merge does not carry this document back, so it says so first.
	expect(mergeWorkspaceTask()).toContain(glossary);
	writeFileSync(join(workspace, glossary), "# Glossary\n");
	expect(mergeWorkspaceTask()).toBeUndefined();
	writeFileSync(join(workspace, glossary), edited);
	expect(pruneMergedWorktrees(root)).toEqual([]);
	reopenTask();
	expect(() => startTaskWorktree(root, "T01")).toThrow(glossary);
	expect(readFileSync(join(workspace, glossary), "utf8")).toBe(edited);
	writeFileSync(join(root, glossary), edited);
	expect(startTaskWorktree(root, "T01").path).toBe(workspace);
}, 30_000);

test("REQ-1 prune removes a document only the main checkout changed", () => {
	const glossary = join(root, "trume/glossary.md");
	writeFileSync(glossary, "# Glossary\n");
	startTaskWorktree(root, "T01");
	writeFileSync(glossary, "# Glossary\n- Session: a signed-in visit\n");
	expect(mergeWorkspaceTask()).toBeUndefined();
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual(["T01"]);
	expect(left).toEqual([]);
	expect(existsSync(workspace)).toBe(false);
}, 30_000);

test.each([
	["only caught up with the feature branch", false],
	["was merged by hand", true],
])(
	"REQ-1 a repo whose task branch %s: reported %s",
	(_, byHand) => {
		startTaskWorktree(root, "T01");
		const web = join(root, "code/web");
		const webTask = join(workspace, "code/web");
		writeFileSync(join(workspace, "api/app.js"), "export const api = 1;\n");
		const from = byHand ? webTask : web;
		writeFileSync(join(from, "app.js"), "export const web = 1;\n");
		git(from, "commit", "-qam", "web work");
		if (byHand) git(web, "merge", "-q", taskBranch);
		else git(webTask, "merge", "-q", featureBranch);
		const failure = mergeWorkspaceTask();
		if (byHand)
			expect(failure).toContain("web: the task branch was integrated");
		else expect(failure).toBeUndefined();
	},
	30_000,
);

// Both spellings name one folder on Windows; elsewhere the paths stay as is.
test("REQ-1 a different path casing on Windows still starts, restarts and prunes a task", () => {
	const windows = process.platform === "win32";
	const project = join(root, "trume/project.yaml");
	writeFileSync(
		project,
		`${readFileSync(project, "utf8").replace("path: api", windows ? "path: Api" : "path: api")}commands:\n  test: node check.js\n`,
	);
	writeFileSync(join(root, "api/.git/info/exclude"), "local.json\n");
	startTaskWorktree(root, "T01");
	const settings = join(workspace, "api/local.json");
	writeFileSync(settings, "{}\n");
	expect(mergeWorkspaceTask()).toBeUndefined();
	reopenTask();
	const other = root.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
	const { path } = startTaskWorktree(other, "T01");
	expect(readState(stateFilePath(path)).task?.phase).toBe("test");
	expect(mergeWorkspaceTask(path)).toBeUndefined();
	rmSync(settings);
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(workspace)).toBe(false);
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

test("REQ-1 R5-06: a shared root script change invalidates a repo pass", async () => {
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

test("REQ-1 R5-09: a failed workspace merge restores parent reports, plan and catalog", () => {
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

test("REQ-1 independent tasks merge after another one delivers a root file", () => {
	const second = { ...task, id: "T02", files: ["code/web/other.js"] };
	const first = { ...task, files: ["api/app.js", "check.test.js"] };
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = [first, second];
	});
	startTaskWorktree(root, "T01");
	const { path } = startTaskWorktree(root, "T02");
	writeFileSync(join(workspace, "check.test.js"), "// REQ-1\n");
	expect(mergeWorkspaceTask(workspace, first)).toBeUndefined();
	expect(mergeWorkspaceTask(path, second)).toBeUndefined();
	expect(existsSync(join(root, "check.test.js"))).toBe(true);
}, 30_000);

test("REQ-1 a workspace task delivers its feedback and parity evidence", () => {
	const evidence =
		"trume/06-implementation/F001-login/login-parity-evidence.md";
	const feedback = "trume/FEEDBACK.md";
	const planned = { ...task, files: [...task.files, evidence] };
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = [planned];
	});
	mkdirSync(dirname(join(root, evidence)), { recursive: true });
	writeFileSync(join(root, evidence), "empty\n");
	writeFileSync(join(root, feedback), "- first\n");
	startTaskWorktree(root, "T01");
	writeFileSync(join(workspace, evidence), "order 7 matches\n");
	writeFileSync(join(workspace, feedback), "- first\n- from the task\n");
	writeFileSync(join(root, feedback), "- first\n- from the parent");
	expect(mergeWorkspaceTask(workspace, planned)).toBeUndefined();
	expect(readFileSync(join(root, evidence), "utf8")).toBe("order 7 matches\n");
	expect(readFileSync(join(root, feedback), "utf8")).toBe(
		"- first\n- from the parent\n- from the task\n",
	);
}, 30_000);

test("REQ-1 refuses to drop a task's edit to a shared root script", () => {
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, "scripts/check.js"), "original\n");
	startTaskWorktree(root, "T01");
	const script = join(workspace, "scripts/check.js");
	writeFileSync(script, "changed\n");
	expect(mergeWorkspaceTask()).toContain("shared root file scripts/check.js");
	rmSync(script);
	expect(mergeWorkspaceTask()).toContain("shared root file scripts/check.js");
	writeFileSync(script, "original\n");
	expect(mergeWorkspaceTask()).toBeUndefined();
}, 30_000);

test("REQ-1 two workspace tasks that add to one root test file both merge", () => {
	const file = "check.test.js";
	const start = "// base\n";
	writeFileSync(join(root, file), start);
	const second = { ...task, id: "T02", files: ["code/web/other.js"] };
	const third = { ...task, id: "T03", files: ["code/web/third.js"] };
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = [task, second, third];
	});
	startTaskWorktree(root, "T01");
	const other = startTaskWorktree(root, "T02").path;
	const conflicting = startTaskWorktree(root, "T03").path;
	writeFileSync(join(workspace, file), `${start}one();\n`);
	writeFileSync(join(other, file), `${start}two();\n`);
	writeFileSync(join(conflicting, file), "// changed\n");
	expect(mergeWorkspaceTask()).toBeUndefined();
	expect(mergeWorkspaceTask(other, second)).toBeUndefined();
	const both = `${start}one();\ntwo();\n`;
	expect(readFileSync(join(root, file), "utf8")).toBe(both);
	expect(mergeWorkspaceTask(conflicting, third)).toContain(file);
	expect(readFileSync(join(root, file), "utf8")).toBe(both);
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual(["T01", "T02"]);
	expect(left).toEqual([]);
}, 30_000);
