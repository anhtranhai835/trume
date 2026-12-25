import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startFeature } from "../src/core/feature.ts";
import { approveDoc } from "../src/core/feature-approval.ts";
import { shippedRepos } from "../src/core/feature-evaluation.ts";
import { foundationProblems } from "../src/core/foundation.ts";
import { stagePath } from "../src/core/layout.ts";
import {
	defaultTestGlobs,
	parseProjectConfig,
	readProjectConfig,
} from "../src/core/project.ts";
import { findProjectRoot } from "../src/core/raw-log.ts";
import { syncRepoBranches } from "../src/core/repos.ts";
import { reviewedCodeChanged } from "../src/core/review-diff.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { startTask } from "../src/core/task.ts";
import { changedFiles } from "../src/core/task-changes.ts";
import { stableFullRun, suiteFingerprint } from "../src/core/test-runner.ts";
import { recordSessionBaseline, verifyStop } from "../src/core/verify.ts";
import { userCommand } from "../src/core/workflow-actions.ts";
import { initProject } from "../src/install/init.ts";
import { runCli } from "./fixtures/cli.ts";
import { git as gitIn } from "./fixtures/git.ts";
import {
	completedArchitecture,
	deliveryRow,
	mockPassingDelivery,
	setDeliveryRemote,
	specSections,
} from "./fixtures/spec.ts";

let root: string;
let deliveryProof: ReturnType<typeof mockPassingDelivery>;
const write = (path: string, content: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
};
const git = (repo: string, ...args: string[]) =>
	gitIn(join(root, repo), ...args);
// Each repo's test appends its name to ../runs.txt, so the test sees which ran.
const recorder = (name: string) =>
	`require("node:fs").appendFileSync("../runs.txt", "${name} ");`;
const runs = () => readFileSync(join(root, "runs.txt"), "utf8").trim();
const stop = {
	cli: "claude",
	sessionId: "s1",
	cwd: "",
	kind: "stop",
	stopHookActive: false,
} as const;

function cli(args: string[], hook?: object) {
	return runCli(
		root,
		args,
		hook &&
			JSON.stringify({
				session_id: "s1",
				transcript_path: join(root, "session.jsonl"),
				cwd: root,
				...hook,
			}),
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-workspace-"));
	for (const repo of ["frontend", "backend"]) {
		write(`${repo}/record.cjs`, recorder(repo));
		write(`${repo}/src/app.js`, "export {};\n");
		git(repo, "init", "-q", "-b", "main");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "seed");
	}
	deliveryProof = mockPassingDelivery();
	write("runs.txt", "");
	write(
		"trume/project.yaml",
		[
			"schemaVersion: 1",
			"repos:",
			"  frontend:",
			"    path: frontend",
			"    commands:",
			"      test: node record.cjs",
			"  backend:",
			"    path: backend",
			"    commands:",
			"      test: node record.cjs",
			"",
		].join("\n"),
	);
});
afterEach(() => {
	deliveryProof.mockRestore();
	rmSync(root, { recursive: true, force: true });
});

test("a session in a child repo finds the workspace root", () => {
	expect(findProjectRoot(join(root, "backend", "src"))).toBe(root);
	expect(Object.keys(readProjectConfig(root).repos ?? {})).toEqual([
		"frontend",
		"backend",
	]);
});

test("rejects repos outside the workspace", () => {
	write(
		"trume/project.yaml",
		"schemaVersion: 1\nrepos:\n  api:\n    path: ../api\n",
	);
	expect(() => readProjectConfig(root)).toThrow("inside the workspace");
});

test("D13: REQ-1 config test keeps help and flags out of project.yaml", async () => {
	const config = "commands: {}\n";
	write("trume/project.yaml", config);
	for (const [args, code] of [
		[["--help"], 0],
		[["-h"], 0],
		[["--repo=api"], 2],
		[["--repo", "api", "--unknown"], 2],
	] as const) {
		const result = await cli(["config", "test", ...args]);
		expect(result.code).toBe(code);
		expect(result.stdout + result.stderr).toContain("trume config test");
		expect(readFileSync(join(root, "trume/project.yaml"), "utf8")).toBe(config);
	}
});

test("config test sets a missing repo command and changes it only in the user's turn", async () => {
	write(
		"trume/project.yaml",
		"repos:\n  api:\n    path: backend\n    commands: {}\n  web:\n    path: frontend\n    commands:\n      test: node record.cjs\ncommands:\n  test: npm test\n",
	);
	const args = ["config", "test", "--repo", "api"];
	expect((await cli([...args, "node record.cjs"])).code).toBe(0);
	expect(readProjectConfig(root)).toMatchObject({
		commands: { test: "npm test" },
		repos: {
			api: { commands: { test: "node record.cjs" } },
			web: { commands: { test: "node record.cjs" } },
		},
	});
	const change = [...args, "node --test"];
	const denied = await cli(change);
	expect(denied.code).not.toBe(0);
	expect(denied.stderr).toContain("user's answer");
	expect(
		(
			await cli(["hook", "claude"], {
				hook_event_name: "UserPromptSubmit",
				prompt: "Use node --test for api",
			})
		).code,
	).toBe(0);
	expect(
		(
			await cli(["hook", "claude"], {
				hook_event_name: "PreToolUse",
				tool_use_id: "tool1",
				tool_name: "Bash",
				tool_input: { command: 'trume config test --repo api "node --test"' },
			})
		).code,
	).toBe(0);
	expect((await cli(change)).code).toBe(0);
	expect(readProjectConfig(root).repos?.api?.commands.test).toBe("node --test");
	const audit = readFileSync(join(root, ".trume/audit.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(audit).toContainEqual(
		expect.objectContaining({
			action: "config-test",
			repo: "api",
			previous: "node record.cjs",
			test: "node --test",
		}),
	);
});

test("unknown repo names and missing repo tests identify the available targets", async () => {
	write(
		"trume/project.yaml",
		"repos:\n  api:\n    path: backend\n  web:\n    path: frontend\n    commands:\n      test: node record.cjs\n",
	);
	const unknown = await cli([
		"config",
		"test",
		"--repo",
		"unknown",
		"node --test",
	]);
	expect(unknown.code).not.toBe(0);
	expect(unknown.stderr).toMatch(/unknown.*api.*web/i);
	const problems = foundationProblems(root, readProjectConfig(root)).join("\n");
	expect(problems).toContain("trume config test --repo api");
	expect(problems).not.toContain("trume config test --repo web");
});

test("Stop runs every repo's tests, then only the repo that changed", async () => {
	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	expect(runs()).toBe("frontend backend");
	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	expect(runs()).toBe("frontend backend");
	write("backend/src/app.js", "export const b = 1;\n");
	await verifyStop({ ...stop, cwd: root }, root);
	expect(runs()).toBe("frontend backend backend");
	// A failing repo fails the Stop and names itself.
	write("frontend/record.cjs", "process.exit(1);\n");
	const failed = await verifyStop({ ...stop, cwd: root }, root);
	expect(failed).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("frontend"),
	});
}, 30_000);

test("changed files carry the repo folder", () => {
	write("frontend/src/new.js", "x\n");
	write("backend/src/app.js", "y\n");
	expect(Object.keys(changedFiles(root) ?? {}).sort()).toEqual([
		"backend/src/app.js",
		"frontend/src/new.js",
	]);
});

test("a repo gets the feature branch when it first changes, and drift is reported", () => {
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(git("frontend", "branch", "--show-current")).toBe("main");

	write("frontend/src/app.js", "export const login = 1;\n");
	const elsewhere = join(root, "linked-checkout");
	git("frontend", "worktree", "add", "-qb", "feat/F001-login", elsewhere);
	expect(syncRepoBranches(root)).toContain(
		"frontend: could not switch to feat/F001-login; the changes stay on main",
	);
	expect(git("frontend", "branch", "--show-current")).toBe("main");
	git("frontend", "worktree", "remove", elsewhere);
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(git("frontend", "branch", "--show-current")).toBe("feat/F001-login");
	expect(git("backend", "branch", "--show-current")).toBe("main");
	const recorded = readState(stateFilePath(root)).feature?.repos?.frontend;
	// base: an uncommitted change that is later dropped ships nothing.
	expect(recorded).toEqual({
		branch: "feat/F001-login",
		lastCommit: git("frontend", "rev-parse", "HEAD"),
		base: git("frontend", "rev-parse", "HEAD"),
	});
	expect(readFileSync(join(root, "frontend/src/app.js"), "utf8")).toContain(
		"login",
	);

	// A new commit moves lastCommit along; a rewritten history is reported once.
	git("frontend", "commit", "-qam", "feat: login");
	expect(syncRepoBranches(root)).toBeUndefined();
	const head = git("frontend", "rev-parse", "HEAD");
	expect(
		readState(stateFilePath(root)).feature?.repos?.frontend?.lastCommit,
	).toBe(head);
	git("frontend", "reset", "-q", "--hard", "HEAD~1");
	expect(syncRepoBranches(root)).toContain("frontend");
	expect(syncRepoBranches(root)).toBeUndefined();
});

test("REQ-1 an unchanged branch warning sends the agent back once", async () => {
	startFeature(root, "Login");
	write("frontend/src/app.js", "export const login = 1;\n");
	git(
		"frontend",
		"worktree",
		"add",
		"-qb",
		"feat/F001-login",
		join(root, "linked-checkout"),
	);
	const stopHook = async () =>
		(
			await cli(["hook", "claude"], {
				hook_event_name: "Stop",
				stop_hook_active: false,
			})
		).stdout;
	expect(await stopHook()).toContain("the changes stay on main");
	expect(await stopHook()).not.toContain("the changes stay on main");
});

test("Bug 10a: work committed on main between Stops follows the feature branch", () => {
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();
	// backend is changed and committed before the next Stop sees it.
	git("backend", "branch", "feat/F001-login");
	write("backend/src/app.js", "export const b = 2;\n");
	git("backend", "commit", "-qam", "feat: backend");
	const committed = git("backend", "rev-parse", "HEAD");
	expect(syncRepoBranches(root)).toContain("the changes stay on main");
	git("backend", "branch", "-m", "feat/F001-login", "old");
	expect(syncRepoBranches(root)).toBeUndefined();
	const backend = readState(stateFilePath(root)).feature?.repos?.backend;
	expect(backend?.branch).toBe("feat/F001-login");
	expect(git("backend", "branch", "--show-current")).toBe(
		backend?.branch ?? "",
	);
	expect(backend?.lastCommit).toBe(committed);
	expect(backend?.base).not.toBe(backend?.lastCommit);

	write("frontend/src/app.js", "export const login = 1;\n");
	syncRepoBranches(root);
	git("frontend", "commit", "-qam", "feat: login");
	syncRepoBranches(root);
	const head = git("frontend", "rev-parse", "HEAD");
	// Standing on main for a while is not a rewritten feature branch.
	git("frontend", "switch", "-q", "main");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(
		readState(stateFilePath(root)).feature?.repos?.frontend?.lastCommit,
	).toBe(head);
});

test("tracks feature-branch commits between Stops, detached HEAD, and pre-existing feature branches", () => {
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();

	// Clean watched repo switches to the feature branch and commits before Stop.
	git("backend", "switch", "-qc", "feat/F001-login");
	write("backend/src/app.js", "export const b = 3;\n");
	git("backend", "commit", "-qam", "feat: backend branch");
	expect(syncRepoBranches(root)).toBeUndefined();
	const featureAfterBackend = readState(stateFilePath(root)).feature;
	expect(featureAfterBackend?.repos?.backend?.branch).toBe("feat/F001-login");
	expect(
		featureAfterBackend &&
			shippedRepos(root, readProjectConfig(root), featureAfterBackend),
	).toEqual(["backend"]);

	// Detached HEAD creates the feature branch on first change instead of recording HEAD.
	git("frontend", "switch", "-q", "--detach", "HEAD");
	write("frontend/src/app.js", "export const detached = 1;\n");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(git("frontend", "branch", "--show-current")).toBe("feat/F001-login");
	expect(readState(stateFilePath(root)).feature?.repos?.frontend?.branch).toBe(
		"feat/F001-login",
	);

	// Pre-existing feature branch behind main keeps the pre-switch HEAD as base.
	git("frontend", "checkout", "--", ".");
	git("frontend", "switch", "-q", "main");
	const branchTip = git("frontend", "rev-parse", "feat/F001-login");
	write("frontend/src/other.js", "export const m = 1;\n");
	git("frontend", "add", "src/other.js");
	git("frontend", "commit", "-qm", "chore: advance main");
	const mainHead = git("frontend", "rev-parse", "HEAD");
	updateState(stateFilePath(root), (state) => {
		if (state.feature?.repos) delete state.feature.repos.frontend;
	});
	write("frontend/src/dirty.js", "export const d = 1;\n");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(git("frontend", "branch", "--show-current")).toBe("feat/F001-login");
	expect(readState(stateFilePath(root)).feature?.repos?.frontend).toEqual({
		branch: "feat/F001-login",
		lastCommit: branchTip,
		base: mainHead,
	});
	expect(syncRepoBranches(root)).toBeUndefined();
	rmSync(join(root, "frontend/src/dirty.js"));
	const featureAfterRevert = readState(stateFilePath(root)).feature;
	expect(
		featureAfterRevert &&
			shippedRepos(root, readProjectConfig(root), featureAfterRevert),
	).toEqual(["frontend", "backend"]);
});

test("keeps the watched base when local edits move onto an existing feature branch", () => {
	startFeature(root, "Login");
	const base = git("frontend", "rev-parse", "HEAD");
	syncRepoBranches(root);
	git("frontend", "switch", "-qc", "feat/F001-login");
	write("frontend/src/app.js", "export const login = 1;\n");
	git("frontend", "commit", "-qam", "feat: login");
	const tip = git("frontend", "rev-parse", "HEAD");
	git("frontend", "switch", "-q", "main");
	write("frontend/local.txt", "Local edits.\n");
	syncRepoBranches(root);
	rmSync(join(root, "frontend/local.txt"));

	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	expect(feature.repos?.frontend).toEqual({
		branch: "feat/F001-login",
		lastCommit: tip,
		base,
	});
	expect(shippedRepos(root, readProjectConfig(root), feature)).toEqual([
		"frontend",
	]);
});

test.each(["Stop", "trume next", "trume next during a branch switch"])(
	"%s requires delivery for work committed on a new branch between Stops",
	async (entry) => {
		const feature = startFeature(root, "Login");
		syncRepoBranches(root);
		write(
			stagePath(feature, "spec"),
			"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
				specSections,
		);
		approveDoc(root, "F001", "spec");
		write("frontend/test/login.test.js", "// REQ-1\n");
		const switchDuringTests = entry === "trume next during a branch switch";
		if (switchDuringTests)
			write(
				"frontend/record.cjs",
				`${recorder("frontend")}\nrequire("node:child_process").execFileSync("git", ["switch", "-q", "feat/F001-login"], { cwd: "../backend" });\n`,
			);
		syncRepoBranches(root);
		git("frontend", "add", "record.cjs", "test/login.test.js");
		git("frontend", "commit", "-qm", "feat: login test");
		syncRepoBranches(root);
		// Even when Delivery needs another repo, report a rewritten branch once.
		git("frontend", "commit", "--amend", "-qm", "test: cover login");
		updateState(stateFilePath(root), (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = "evaluate";
			delete state.feature.layeredPlan;
			state.feature.testReqs = { "frontend/test/login.test.js": ["REQ-1"] };
		});
		git("backend", "switch", "-qc", "feat/F001-login");
		write("backend/src/app.js", "export const login = 1;\n");
		git("backend", "commit", "-qam", "feat: login implementation");
		if (switchDuringTests) git("backend", "switch", "-q", "main");
		const report = stagePath(feature, "evaluation");
		for (const name of ["frontend", "backend"])
			setDeliveryRemote(join(root, name), name);
		const delivery = `## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${deliveryRow(git("frontend", "rev-parse", "HEAD"), "frontend")}`;
		write(report, delivery);
		const advance = () =>
			entry === "Stop"
				? cli(["hook", "claude"], {
						hook_event_name: "Stop",
						stop_hook_active: false,
					})
				: cli(["next"]);
		const incomplete = await advance();
		expect(incomplete.stdout).toContain("Delivery has no row for backend");
		expect(incomplete.stdout).toContain(
			"is no longer in feat/F001-login's history",
		);
		const current = readState(stateFilePath(root)).feature;
		expect(current?.phase).toBe("evaluate");
		const head = git("backend", "rev-parse", "HEAD");
		expect(current?.repos?.backend).toMatchObject({
			branch: "feat/F001-login",
			lastCommit: head,
		});
		write(report, `${delivery.trimEnd()}${deliveryRow(head, "backend")}`);
		const closed = await advance();
		expect(closed.stdout).toContain("F001 is closed");
		expect(closed.stdout).not.toContain("is no longer in");
	},
	30_000,
);

test.each([false, true])(
	"reports rewritten history at Stop with verification skipped=%s",
	async (shadow) => {
		startFeature(root, "Login");
		// Past the doc steps, so Stop runs the tests.
		updateState(stateFilePath(root), (state) => {
			if (state.feature) state.feature.phase = "implement";
		});
		write("frontend/src/app.js", "export const login = 1;\n");
		syncRepoBranches(root);
		git("frontend", "commit", "-qam", "feat: login");
		syncRepoBranches(root);
		git("frontend", "reset", "-q", "--hard", "HEAD~1");
		write("frontend/record.cjs", "process.exit(1);\n");

		if (shadow) {
			const path = "trume/project.yaml";
			write(
				path,
				readFileSync(join(root, path), "utf8") + "\ngates:\n  verify: shadow\n",
			);
		}
		const result = await runCli(
			root,
			["hook", "claude"],
			JSON.stringify({
				session_id: "s1",
				transcript_path: join(root, "session.jsonl"),
				cwd: root,
				hook_event_name: "Stop",
				stop_hook_active: false,
			}),
		);
		const out = JSON.parse(result.stdout);
		// The failing tests and the drift note both reach the agent.
		expect(out.decision).toBe("block");
		if (shadow) expect(out.reason).not.toContain("tests do not pass yet");
		else expect(out.reason).toContain("tests do not pass yet");
		expect(out.reason).toContain("is no longer in feat/F001-login's history");
	},
	30_000,
);

test("Evaluate reports rewritten history when reading the delivery report fails", async () => {
	const feature = startFeature(root, "Login");
	write("frontend/src/app.js", "export const login = 1;\n");
	syncRepoBranches(root);
	git("frontend", "commit", "-qam", "feat: login");
	syncRepoBranches(root);
	git("frontend", "reset", "-q", "--hard", "HEAD~1");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.phase = "evaluate";
	});
	// Reading a directory at the report path fails after the suite runs.
	mkdirSync(join(root, stagePath(feature, "evaluation")), { recursive: true });
	const result = await cli(["next"]);
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("EISDIR");
	expect(result.stderr).toContain("is no longer in feat/F001-login's history");
});

test("Evaluate reruns verification after moving work onto a branch with different code", async () => {
	startFeature(root, "Login");
	syncRepoBranches(root);
	git("backend", "switch", "-qc", "feat/F001-login");
	write(
		"backend/record.cjs",
		`${recorder("backend")}\nprocess.exitCode = 1;\n`,
	);
	git("backend", "commit", "-qam", "test: fail on the feature branch");
	git("backend", "switch", "-q", "main");
	write("backend/local.txt", "Local work.\n");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.phase = "evaluate";
	});

	const moved = await cli(["next"]);
	expect(moved.stdout).toContain(
		"files changed while reconciling workspace branches",
	);
	expect(git("backend", "branch", "--show-current")).toBe("feat/F001-login");
	expect(readState(stateFilePath(root)).feature?.phase).toBe("evaluate");
	const checked = await cli(["next"]);
	expect(checked.stdout).toContain("test command fails");
}, 30_000);

test("starting a feature warns about repos that already have uncommitted work", () => {
	write("backend/notes.txt", "local work\n");
	const line = userCommand(root, "feature", ["Login"])?.();
	expect(line).toContain("Warning: backend already have uncommitted changes");
});

test("init lists the child git repos with their own commands", () => {
	rmSync(join(root, "trume"), { recursive: true });
	write(
		"backend/package.json",
		// Only the test runs per repo, so lint and build are left out.
		JSON.stringify({
			scripts: { test: "node record.cjs", lint: "x", build: "y" },
		}),
	);
	initProject(root, { mode: "idea", language: "English", force: false });
	const config = readProjectConfig(root);
	expect(config.repos).toEqual({
		backend: {
			path: "backend",
			mainBranch: "main",
			commands: { test: "npm run test" },
		},
		frontend: { path: "frontend", mainBranch: "main", commands: {} },
	});
	expect(existsSync(join(root, ".git"))).toBe(false);
}, 30_000);

test("init also finds repos cloned into one folder such as code/", () => {
	rmSync(join(root, "trume"), { recursive: true });
	write("code/mobile/app.js", "x\n");
	git("code/mobile", "init", "-q");
	write("code/frontend/app.js", "x\n");
	git("code/frontend", "init", "-q");
	write("docs/notes.txt", "not a repo\n");
	initProject(root, { mode: "idea", language: "English", force: false });
	expect(
		Object.entries(readProjectConfig(root).repos ?? {}).map(
			([key, repo]) => `${key}=${repo.path}`,
		),
	).toEqual([
		"backend=backend",
		"code-frontend=code/frontend",
		"mobile=code/mobile",
		"frontend=frontend",
	]);
});

test("init quotes a repo folder named only with digits", () => {
	rmSync(join(root, "trume"), { recursive: true });
	write("2026/app.js", "x\n");
	git("2026", "init", "-q");
	initProject(root, { mode: "idea", language: "English", force: false });
	expect(readProjectConfig(root).repos?.["2026"]?.path).toBe("2026");
});

test("a generated workspace key keeps the keys of existing repo folders available", () => {
	rmSync(join(root, "trume"), { recursive: true });
	for (const folder of ["code/frontend", "code-frontend", "code-frontend-2"]) {
		mkdirSync(join(root, folder), { recursive: true });
		git(folder, "init", "-q");
	}
	initProject(root, { mode: "idea", language: "English", force: false });
	const repos = readProjectConfig(root).repos;
	expect(repos?.["code-frontend"]?.path).toBe("code-frontend");
	expect(repos?.["code-frontend-2"]?.path).toBe("code-frontend-2");
	expect(repos?.["code-frontend-3"]?.path).toBe("code/frontend");
	expect(repos?.frontend?.path).toBe("frontend");
});

test("a root test command in a workspace still gets a stable run", async () => {
	write(
		"trume/project.yaml",
		`${readFileSync(join(root, "trume", "project.yaml"), "utf8")}commands:\n  test: node -e "process.exit(0)"\n`,
	);
	const result = await stableFullRun(root);
	expect(result).toMatchObject({ passed: true, stable: true });
});

test("a suite retry uses the replacement test command", async () => {
	const path = "trume/project.yaml";
	const initial = `${readFileSync(join(root, path), "utf8")}commands:\n  test: node replace-suite.cjs\n`;
	write(path, initial);
	const replacement = initial.replace(
		"node replace-suite.cjs",
		'node -e "process.exit(1)"',
	);
	write(
		"replace-suite.cjs",
		`require("node:fs").writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(replacement)});\n`,
	);
	const result = await stableFullRun(root);
	expect(result).toMatchObject({ passed: false, exitCode: 1 });
});

test("Stop reruns a root suite after its root script changes", async () => {
	write("suite.cjs", "process.exit(0);\n");
	write(
		"trume/project.yaml",
		`${readFileSync(join(root, "trume", "project.yaml"), "utf8")}commands:\n  test: node suite.cjs\n`,
	);
	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	write("suite.cjs", "process.exit(1);\n");
	expect(await verifyStop({ ...stop, cwd: root }, root)).toMatchObject({
		type: "continue",
	});
});

test.each(process.platform === "win32" ? [] : ["no Git", "tracked", "ignored"])(
	"Stop reruns tests after a shared fixture link changes (%s)",
	async (rootKind) => {
		write("fixtures/pass.json", '{"ok":true}\n');
		write("fixtures/fail.json", '{"ok":false}\n');
		const link = join(root, "fixtures", "local.json");
		symlinkSync("pass.json", link);
		write(
			"frontend/record.cjs",
			`${recorder("frontend")} if (!require('../fixtures/local.json').ok) process.exit(1);`,
		);
		const config = "trume/project.yaml";
		write(
			config,
			`${readFileSync(join(root, config), "utf8")}paths:\n  tests: ["fixtures/local.json"]\n`,
		);
		if (rootKind !== "no Git") {
			write(
				".gitignore",
				`/frontend/\n/backend/\n${rootKind === "ignored" ? "fixtures/\n" : ""}`,
			);
			git(".", "init", "-q", "-b", "main");
			git(".", "add", ".gitignore", config);
			if (rootKind === "tracked") git(".", "add", "fixtures");
			git(".", "commit", "-qm", "seed workspace");
		}
		const event = { ...stop, cwd: root };
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		rmSync(link);
		symlinkSync("fail.json", link);
		expect(await verifyStop(event, root)).toMatchObject({ type: "continue" });
	},
);

test("a read-only session in a workspace runs no repo tests at Stop", async () => {
	mkdirSync(join(root, ".trume"), { recursive: true });
	recordSessionBaseline(
		{
			cli: "claude",
			sessionId: "s1",
			cwd: root,
			kind: "session-start",
			source: "startup",
		},
		root,
	);
	expect(readState(stateFilePath(root)).baselines?.s1).toEqual(
		expect.any(String),
	);
	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	expect(runs()).toBe("");
});

test("architecture.md must fill the sections the template requires", () => {
	const config = parseProjectConfig("commands:\n  test: bun test\n");
	write("trume/architecture.md", "---\nstatus: done\n---\n# Architecture\n");
	expect(foundationProblems(root, config)).toEqual([
		"trume/architecture.md needs these sections filled in: Stack, Structure, Cross-Cutting Decisions",
	]);
	write(
		"trume/architecture.md",
		"---\nstatus: done\n---\n# Architecture\n\n## Stack <!-- REQUIRED -->\nBun.\n\n## Structure\n<!-- guidance only -->\n",
	);
	expect(foundationProblems(root, config)).toEqual([
		"trume/architecture.md needs these sections filled in: Structure, Cross-Cutting Decisions",
	]);
	write("trume/architecture.md", completedArchitecture);
	expect(foundationProblems(root, config)).toEqual([]);
	for (const [unfinished, problem] of [
		["", "missing or empty"],
		[`---\nstatus: draft\n---\n${completedArchitecture}`, "status: draft"],
		[`${completedArchitecture}\n{reason}\n`, "{reason}"],
	] as const) {
		write("trume/architecture.md", unfinished);
		expect(foundationProblems(root, config)).toEqual([
			expect.stringContaining(problem),
		]);
	}
});

test("B7 REQ-1: a full workspace run requires every repo command", async () => {
	write(
		"trume/project.yaml",
		"repos:\n  frontend:\n    path: frontend\n  backend:\n    path: backend\n    commands:\n      test: node record.cjs\n",
	);
	expect(await stableFullRun(root)).toMatchObject({
		problem: expect.stringContaining("no test for frontend"),
	});
	expect(runs()).toBe("");
});

test("a change in a workspace repo voids the review", async () => {
	mkdirSync(join(root, ".trume"), { recursive: true });
	startTask(root, { id: "T01", reqs: [] });
	write("backend/src/app.js", "export const b = 1;\n");
	write("frontend/src/app.js", "export const f = 1;\n");
	updateState(stateFilePath(root), (state) => {
		if (state.task) {
			state.task.phase = "refactor";
			state.task.refactorFinished = true;
			state.task.codeVerifiedBy = {
				agentId: "impl-1",
				agentType: "implementer",
				model: "claude-haiku-5-5",
				at: new Date().toISOString(),
			};
		}
	});
	await verifyStop({ ...stop, cwd: root }, root);
	const task = readState(stateFilePath(root)).task;
	expect(task?.phase).toBe("review");
	if (!task) throw new Error("missing task");
	write("trume/05-plans/F001-login.md", "- [x] done\n");
	expect(reviewedCodeChanged(root, task)).toBe(false);
	write("frontend/src/app.js", "export const f = 2;\n");
	expect(reviewedCodeChanged(root, task)).toBe(true);
}, 30_000);

test("Stop reruns a child repo when an ignored root fixture declared in paths.tests changes", async () => {
	write(
		"trume/project.yaml",
		[
			"schemaVersion: 1",
			"repos:",
			"  frontend:",
			"    path: frontend",
			"    commands:",
			"      test: node check.cjs",
			"  backend:",
			"    path: backend",
			"    commands:",
			"      test: node record.cjs",
			"paths:",
			`  tests: ${JSON.stringify([
				...defaultTestGlobs,
				"fixtures/local.json",
				"fixtures/notes.md",
				"{frontend,backend}/**/fixtures/[id]/{local,staging}.json",
			])}`,
			"",
		].join("\n"),
	);
	write(
		"frontend/check.cjs",
		[
			'const fs = require("node:fs");',
			'fs.appendFileSync("../runs.txt", "frontend ");',
			'if (JSON.parse(fs.readFileSync("../fixtures/local.json", "utf8")).ok !== true) process.exit(1);',
			"",
		].join("\n"),
	);
	write(".gitignore", "/frontend/\n/backend/\nfixtures/\nruns.txt\n.trume/\n");
	write("fixtures/local.json", '{"ok":true}\n');
	write("fixtures/notes.md", "v1\n");
	write("frontend/.gitignore", "fixtures/\n");
	write("frontend/fixtures/[id]/local.json", "{}\n");
	git(".", "init", "-q", "-b", "main");
	git(".", "add", ".gitignore", "trume/project.yaml");
	git(".", "commit", "-qm", "seed workspace");
	git("frontend", "add", ".gitignore", "check.cjs");
	git("frontend", "commit", "-qm", "check fixture");

	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	expect(runs()).toBe("frontend backend");

	// Ignored by paths.ignore (default **/*.md): does not invalidate cache.
	write("fixtures/notes.md", "v2\n");
	expect(await verifyStop({ ...stop, cwd: root }, root)).toEqual({
		type: "allow",
	});
	expect(runs()).toBe("frontend backend");

	// Declared in paths.tests and not ignored by paths.ignore: must rerun and fail.
	write("fixtures/local.json", '{"ok":false}\n');
	expect(await verifyStop({ ...stop, cwd: root }, root)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("frontend"),
	});
	expect(runs()).toBe("frontend backend frontend backend");

	const config = readProjectConfig(root);
	const before = suiteFingerprint(root, config);
	expect(before).toBeString();
	write("frontend/fixtures/[id]/local.json", '{"changed":true}\n');
	const after = suiteFingerprint(root, config);
	expect(after).toBeString();
	expect(after).not.toBe(before);
}, 30_000);

test("Evaluate keeps a feature open when an unrecorded repo fails to switch branches or history is rewritten", async () => {
	const feature = startFeature(root, "Login");
	write(
		stagePath(feature, "spec"),
		"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Create a session.\n\n## Out of Scope\nOAuth.\n\n## Open Questions\nNone.\n\n" +
			specSections,
	);
	approveDoc(root, "F001", "spec");
	write("frontend/test/login.test.js", "// REQ-1\n");
	syncRepoBranches(root);
	git("frontend", "add", "test/login.test.js");
	git("frontend", "commit", "-qm", "feat: login test");
	syncRepoBranches(root);

	// backend has an existing feature branch and a conflicting edit on main,
	// while its entry is absent from feature.repos (for example after a revision).
	git("backend", "switch", "-qc", "feat/F001-login");
	write("backend/src/app.js", "export const branch = 1;\n");
	git("backend", "commit", "-qam", "feat: backend login");
	git("backend", "switch", "-q", "main");
	const backendMain = git("backend", "rev-parse", "HEAD");
	write("backend/src/app.js", "export const local = 2;\n");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.phase = "evaluate";
		delete state.feature.layeredPlan;
		state.feature.testReqs = { "frontend/test/login.test.js": ["REQ-1"] };
		if (state.feature.repos) delete state.feature.repos.backend;
	});

	const beforeStop = readState(stateFilePath(root)).feature;
	if (!beforeStop) throw new Error("Expected a feature");
	expect(shippedRepos(root, readProjectConfig(root), beforeStop)).toEqual([
		"frontend",
		"backend",
	]);

	const report = stagePath(feature, "evaluation");
	const frontendHead = git("frontend", "rev-parse", "HEAD");
	for (const name of ["frontend", "backend"])
		setDeliveryRemote(join(root, name), name);
	const delivery = (rows: string) =>
		`## Delivery\n\n| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |${rows}`;
	write(report, delivery(deliveryRow(frontendHead, "frontend")));

	const blocked = await cli(["next"]);
	expect(blocked.stdout).toContain("Delivery has no row for backend");
	expect(blocked.stdout).toContain(
		"backend: could not switch to feat/F001-login",
	);
	expect(blocked.stdout).not.toContain("F001 is closed");
	const afterFailedSwitch = readState(stateFilePath(root)).feature;
	expect(afterFailedSwitch?.phase).toBe("evaluate");
	expect(afterFailedSwitch?.repos?.backend).toEqual({
		branch: "main",
		lastCommit: backendMain,
		base: backendMain,
	});

	// Clean up backend conflict so only a rewritten frontend history remains,
	// with Delivery already updated to the amended commit.
	git("backend", "checkout", "--", "src/app.js");
	git("backend", "switch", "-q", "feat/F001-login");
	const backendHead = git("backend", "rev-parse", "HEAD");
	syncRepoBranches(root);
	git("frontend", "commit", "--amend", "-qm", "feat: amended login test");
	const amendedHead = git("frontend", "rev-parse", "HEAD");
	const frontendRow = deliveryRow(amendedHead, "frontend").trimEnd();
	const backendRow = deliveryRow(backendHead, "backend");
	write(report, delivery(`${frontendRow}${backendRow}`));

	const warned = await cli(["next"]);
	expect(warned.stdout).toContain("is no longer in feat/F001-login's history");
	expect(warned.stdout).not.toContain("F001 is closed");
	expect(readState(stateFilePath(root)).feature?.phase).toBe("evaluate");
	expect(readFileSync(join(root, report), "utf8")).not.toContain(
		"verdict: pass",
	);

	// The next Stop has no new reconciliation warning and closes cleanly.
	const closed = await cli(["next"]);
	expect(closed.stdout).toContain("F001 is closed");
	expect(readState(stateFilePath(root)).feature?.phase).toBe("closed");
}, 30_000);

test("an unrecorded repo switching onto an existing ahead feature branch keeps pre-switch HEAD as base", () => {
	startFeature(root, "Login");
	const mainHead = git("backend", "rev-parse", "HEAD");
	git("backend", "switch", "-qc", "feat/F001-login");
	write("backend/src/app.js", "export const shipped = 1;\n");
	git("backend", "commit", "-qam", "feat: backend commit");
	const featureHead = git("backend", "rev-parse", "HEAD");
	git("backend", "switch", "-q", "main");
	write("backend/local.txt", "temporary edit\n");

	expect(syncRepoBranches(root)).toBeUndefined();
	rmSync(join(root, "backend/local.txt"));

	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	expect(feature.repos?.backend).toEqual({
		branch: "feat/F001-login",
		lastCommit: featureHead,
		base: mainHead,
	});
	expect(shippedRepos(root, readProjectConfig(root), feature)).toEqual([
		"backend",
	]);
});

test("REQ-4 a clean rewind of watched main needs no branch or delivery", () => {
	git("backend", "commit", "--allow-empty", "-qm", "watched");
	const watched = git("backend", "rev-parse", "HEAD");
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();
	git("backend", "reset", "-q", "--hard", "HEAD~1");
	expect(syncRepoBranches(root)).toContain(
		`commit ${watched.slice(0, 7)} that F001 built on is no longer in main's history`,
	);
	expect(git("backend", "branch", "--show-current")).toBe("main");
	expect(syncRepoBranches(root)).toBeUndefined();
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	expect(shippedRepos(root, readProjectConfig(root), feature)).toEqual([]);
});

test("REQ-4 a reset warns and moves dirty work off watched main", () => {
	const resets = [
		["backend", "--soft", ["--cached"]],
		["frontend", "--hard", []],
	] as const;
	for (const [repo] of resets) {
		write(`${repo}/src/app.js`, "export const login = 1;\n");
		git(repo, "commit", "-qam", "watched");
	}
	startFeature(root, "Login");
	syncRepoBranches(root);
	for (const [repo, mode] of resets) git(repo, "reset", mode, "HEAD~1");
	write("frontend/src/app.js", "export const login = 2;\n");
	const warning = syncRepoBranches(root);
	for (const [repo, , args] of resets) {
		expect(warning).toContain(`${repo}: commit`);
		expect(git(repo, "branch", "--show-current")).toBe("feat/F001-login");
		expect(git(repo, "diff", ...args, "--name-only")).toBe("src/app.js");
	}
	expect(syncRepoBranches(root)).toBeUndefined();
});

test("REQ-4 commits on watched main follow the feature branch even after reset", () => {
	git("frontend", "commit", "--allow-empty", "-qm", "watched");
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();
	// backend is changed and committed before the next Stop sees it.
	git("backend", "branch", "feat/F001-login");
	write("backend/src/app.js", "export const b = 2;\n");
	git("backend", "commit", "-qam", "feat: backend");
	const committed = git("backend", "rev-parse", "HEAD");
	expect(syncRepoBranches(root)).toContain("the changes stay on main");
	git("backend", "branch", "-m", "feat/F001-login", "old");
	expect(syncRepoBranches(root)).toBeUndefined();
	const backend = readState(stateFilePath(root)).feature?.repos?.backend;
	expect(backend?.branch).toBe("feat/F001-login");
	expect(git("backend", "branch", "--show-current")).toBe(
		backend?.branch ?? "",
	);
	expect(backend?.lastCommit).toBe(committed);
	expect(backend?.base).not.toBe(backend?.lastCommit);

	git("frontend", "reset", "-q", "--hard", "HEAD~1");
	write("frontend/src/app.js", "export const login = 1;\n");
	git("frontend", "commit", "-qam", "feat: login");
	expect(syncRepoBranches(root)).toContain("frontend: commit");
	expect(git("frontend", "branch", "--show-current")).toBe("feat/F001-login");
	const head = git("frontend", "rev-parse", "HEAD");
	// Standing on main for a while is not a rewritten feature branch.
	git("frontend", "switch", "-q", "main");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(
		readState(stateFilePath(root)).feature?.repos?.frontend?.lastCommit,
	).toBe(head);
});

test("REQ-1 R6-08: a commit on watched detached HEAD gets a feature branch", () => {
	git("backend", "switch", "-q", "--detach", "HEAD");
	const base = git("backend", "rev-parse", "HEAD");
	startFeature(root, "Login");
	expect(syncRepoBranches(root)).toBeUndefined();
	write("backend/src/app.js", "export const login = 1;\n");
	git("backend", "commit", "-qam", "feat: login");
	const lastCommit = git("backend", "rev-parse", "HEAD");
	expect(syncRepoBranches(root)).toBeUndefined();
	expect(git("backend", "branch", "--show-current")).toBe("feat/F001-login");
	expect(readState(stateFilePath(root)).feature?.repos?.backend).toEqual({
		branch: "feat/F001-login",
		lastCommit,
		base,
	});
});
