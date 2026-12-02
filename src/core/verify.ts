import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { refreshCharacterizationProofs } from "./characterize.ts";
import { designReference } from "./design.ts";
import type { HookDecision, HookEvent } from "./event.ts";
import { installPathspecs } from "./install-paths.ts";
import { stagePath, taskEscalation } from "./layout.ts";
import {
	type AgentRole,
	matchesExpectedModel,
	roleModel,
	subagentCall,
} from "./models.ts";
import {
	type ProjectConfig,
	packagePathKey,
	readProjectConfig,
} from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import {
	removeSimplification,
	revertSimplification,
	saveSimplification,
} from "./simplify.ts";
import { skillName } from "./skill-names.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	adviceFilePath,
	isClosingTask,
	isReviewBlocked,
	maxAttempts,
	type RuntimeState,
	readState,
	resumeBlocked,
	stateFilePath,
	type TaskState,
	updateState,
	withTask,
	writeAtomic,
} from "./state.ts";
import {
	changedFiles,
	classifyRedRun,
	filesOutsideScope,
	findChangedTestFiles,
	findMissingReqs,
	gitOutput,
	hashFile,
	simplifiableFiles,
	snapshotFiles,
	taskContextLine,
	verifyLockedTestHashes,
} from "./task.ts";
import type { HookCli } from "./types.ts";

const maxCapturedOutput = 16 * 1024 * 1024;
const allow = { type: "allow" } as const;
const changedWhileTesting = {
	type: "continue",
	reason:
		"trume: VERIFY — files kept changing while the tests ran, so no green run covers the current code.\nNext: Let writes finish before stopping again. Ignore generated test artifacts where appropriate.",
} as const;

export const reviewDiffFile = ".trume/review-diff.patch";

// The read-only reviewer cannot run git on Claude Code, so the diff it
// reviews (with deletions, and the new files to read in full) is written
// for it when the task enters REVIEW.
// A repo without any commit yet diffs against the empty tree.
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export function writeReviewDiff(projectRoot: string, task?: TaskState): void {
	const diffs: string[] = [];
	const added: string[] = [];
	// Workspace repos prefix their paths with the repo folder.
	for (const repo of projectRepos(
		projectRoot,
		readProjectConfig(projectRoot),
	)) {
		const base =
			task?.baseCommits?.[repo.key] ??
			(gitOutput(repo.dir, ["rev-parse", "--verify", "HEAD"])
				? "HEAD"
				: emptyTree);
		diffs.push(
			gitOutput(repo.dir, [
				"diff",
				base,
				"--no-color",
				"--no-ext-diff",
				`--src-prefix=a/${repo.prefix}`,
				`--dst-prefix=b/${repo.prefix}`,
				"--",
				".",
				":(exclude).trume",
				...installPathspecs,
			])?.toString("utf8") ??
				`(git diff ${base} is not available in ${repo.prefix || "."})\n`,
		);
		for (const file of gitOutput(repo.dir, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			".",
			":(exclude).trume",
			...installPathspecs,
		])
			?.toString("utf8")
			.split("\0") ?? []) {
			if (file && !file.startsWith(".trume/"))
				added.push(`${repo.prefix}${file}`);
		}
	}
	const diff = diffs.join("\n");
	writeAtomic(
		join(projectRoot, reviewDiffFile),
		`${diff}\n# New files, not in the diff above (read them in full):\n${added.map((file) => `# ${file}`).join("\n") || "# (none)"}\n`,
	);
}

// A green run counts only for the files it ran on. When the fingerprint moves
// during the run (another editor, a parallel session, generated output), run
// once more on the new files; `stable: false` means it moved again.
type SuiteCheck = {
	fingerprint: string | undefined;
	run: () => Promise<TestResult>;
	label?: string;
};

type CheckoutBaseline = NonNullable<RuntimeState["checkoutBaselines"]>[string];

async function testedRun(check: () => SuiteCheck, initial = check()) {
	let before = initial;
	let result = await before.run();
	let after = result.passed ? check() : undefined;
	if (after && after.fingerprint !== before.fingerprint) {
		before = after;
		result = await before.run();
		after = result.passed ? check() : undefined;
	}
	return {
		result,
		after: after?.fingerprint,
		stable: !result.passed || after?.fingerprint === before.fingerprint,
		label: before.label,
	};
}

// The test step as shown to the agent: the root command, or each workspace
// repo's own command. undefined = nothing to run.
export function testLabel(
	projectRoot: string,
	config: ProjectConfig,
): string | undefined {
	if (!config.repos || config.commands.test) return config.commands.test;
	const tested = projectRepos(projectRoot, config).filter(
		(repo) => repo.commands.test,
	);
	return tested.length
		? tested.map((repo) => `${repo.key}: ${repo.commands.test}`).join(" · ")
		: undefined;
}

function suiteFingerprint(
	projectRoot: string,
	config: ProjectConfig,
): string | undefined {
	const rootTest = config.commands.test;
	if (!config.repos) return fingerprint(projectRoot, rootTest ?? "");
	// The workspace root is no git checkout: a root command covers every repo
	// and the root's own files (its scripts, configs).
	const repos = projectRepos(projectRoot, config);
	const parts = repos
		.filter((repo) => rootTest || repo.commands.test)
		.map((repo) => [
			repo.key,
			fingerprint(repo.dir, rootTest ?? repo.commands.test ?? ""),
		]);
	// ponytail: walks every root file outside the repos on each check.
	if (rootTest)
		parts.push([
			"(root)",
			JSON.stringify(
				snapshotFiles(
					projectRoot,
					(path) => !repos.some((repo) => path.startsWith(repo.prefix)),
				),
			),
		]);
	if (parts.some(([, part]) => part === undefined)) return undefined;
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Every repo, changed or not; stable: false when files moved during the run.
export async function stableFullRun(root: string, config: ProjectConfig) {
	const { result, stable, after } = await testedRun(() =>
		fullSuiteCheck(root, config, false),
	);
	// No fingerprint (not a git checkout) proves nothing about the code.
	return { ...result, stable: stable && after !== undefined };
}

function fullSuiteCheck(
	root: string,
	config: ProjectConfig,
	onlyChanged = true,
): SuiteCheck {
	return {
		fingerprint: suiteFingerprint(root, config),
		run: () => runSuite(root, config, onlyChanged),
	};
}

// Run the project's tests. In a workspace each repo runs its own test in its
// folder; `onlyChanged` skips a repo whose files match its last green run.
export async function runSuite(
	projectRoot: string,
	config: ProjectConfig,
	onlyChanged = true,
): Promise<TestResult> {
	const { timeout } = config.commands;
	if (!config.repos || config.commands.test)
		return runTest(config.commands.test ?? "", projectRoot, timeout);
	const known = onlyChanged
		? (readState(stateFilePath(projectRoot)).repoPasses ?? {})
		: {};
	const passes: Record<string, string> = {};
	const outputs: string[] = [];
	let failed: TestResult | undefined;
	for (const repo of projectRepos(projectRoot, config)) {
		const test = repo.commands.test;
		if (!test) continue;
		const before = fingerprint(repo.dir, test);
		if (before && known[repo.key] === before) {
			passes[repo.key] = before;
			continue;
		}
		const result = await runTest(test, repo.dir, timeout);
		outputs.push(`[${repo.key}] ${test}\n${result.output}`);
		if (result.passed) {
			if (before && fingerprint(repo.dir, test) === before) {
				passes[repo.key] = before;
				// Save each pass at once: a Stop hook that times out on a later
				// repo must not rerun the repos that already passed.
				ensureRuntimeDir(projectRoot);
				updateState(stateFilePath(projectRoot), (state) => {
					state.repoPasses = { ...state.repoPasses, [repo.key]: before };
				});
			}
		} else
			failed ??= {
				...result,
				problem: result.problem && `${repo.key}: ${result.problem}`,
			};
	}
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		state.repoPasses = passes;
	});
	const output = outputs.join("\n\n");
	return failed ? { ...failed, output } : { passed: true, output, exitCode: 0 };
}

function packageTests(
	root: string,
	config: ProjectConfig,
	baseline?: CheckoutBaseline,
) {
	if (!config.packages || !baseline) return undefined;
	let files: Record<string, string> | undefined;
	try {
		files = changedFiles(root, baseline.head);
	} catch {
		return undefined;
	}
	if (!files) return undefined;
	const previous = baseline.files;
	const packages = Object.entries(config.packages);
	const selected = new Set<string>();
	for (const path of new Set([
		...Object.keys(files),
		...Object.keys(previous),
	])) {
		if (
			Object.hasOwn(files, path) &&
			Object.hasOwn(previous, path) &&
			files[path] === previous[path]
		)
			continue;
		const match = packages.find(([, pkg]) =>
			packagePathKey(path).startsWith(`${packagePathKey(pkg.path)}/`),
		);
		if (!match?.[1].commands.test) return undefined;
		selected.add(match[0]);
	}
	return selected.size
		? packages.flatMap(([name, pkg]) => {
				const test = pkg.commands.test;
				return selected.has(name) && test
					? [{ name, path: pkg.path, test }]
					: [];
			})
		: undefined;
}

function stopSuite(
	root: string,
	config: ProjectConfig,
	baseline?: CheckoutBaseline,
): SuiteCheck {
	const packages = packageTests(root, config, baseline);
	if (!packages) return fullSuiteCheck(root, config);
	return {
		fingerprint: fingerprint(root, JSON.stringify(packages)),
		label: packages.map(({ name, test }) => `${name}: ${test}`).join(" · "),
		run: async () => {
			const outputs: string[] = [];
			let failed: TestResult | undefined;
			for (const { name, path, test } of packages) {
				const result = await runTest(
					test,
					join(root, path),
					config.commands.timeout,
				);
				outputs.push(`[${name}] ${test}\n${result.output}`);
				if (!result.passed)
					failed ??= {
						...result,
						problem: result.problem && `${name}: ${result.problem}`,
					};
			}
			const output = outputs.join("\n\n");
			return failed
				? { ...failed, output }
				: { passed: true, output, exitCode: 0 };
		},
	};
}
const maxBaselines = 20;
const activeSubagentGraceMs = 120_000;
type VerifyDecision = Extract<HookDecision, { type: "allow" | "continue" }>;

// A Stop that fires while the expected subagent is still running (Claude can
// move an Agent call to the background) is let through once within the grace
// period; otherwise the stale run marker is dropped.
function waitOnceForSubagent(state: RuntimeState, role: AgentRole): boolean {
	const sub = state.task?.activeSubagent;
	if (!state.task || !sub) return false;
	const startedAt = Date.parse(sub.startedAt);
	if (
		sub.role === role &&
		!sub.waited &&
		Date.now() - startedAt < activeSubagentGraceMs
	) {
		state.task = withTask(state.task, {
			activeSubagent: { ...sub, waited: true },
		});
		return true;
	}
	state.task = withTask(state.task, {});
	return false;
}

export function trimFailureLog(output: string): string {
	const plain = stripVTControlCharacters(output).trimEnd();
	if (!plain) return "(no output)";
	const lines = plain.split(/\r\n|\r|\n/);
	const firstFailure = lines.findIndex((line) => /fail|error|✗|×/i.test(line));
	const start =
		firstFailure < 0 ? Math.max(0, lines.length - 40) : firstFailure;
	return lines
		.slice(start, start + 40)
		.map((line) => line.slice(0, 300))
		.join("\n");
}

function fingerprint(cwd: string, command: string): string | undefined {
	const paths = ["--", ".", ":(exclude).trume", ...installPathspecs];
	try {
		const status = gitOutput(cwd, [
			"status",
			"--porcelain=v1",
			"-uall",
			"-z",
			...paths,
		]);
		if (!status) return undefined;
		const diff = gitOutput(cwd, [
			"diff",
			"HEAD",
			"--binary",
			"--no-ext-diff",
			"--no-textconv",
			...paths,
		]);
		if (!diff) return undefined;
		// A different clean checkout also has an empty status and diff.
		const index = gitOutput(cwd, ["ls-files", "--stage", "-z", ...paths]);
		const untracked = gitOutput(cwd, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			...paths,
		]);
		if (!index || !untracked) return undefined;
		const hash = createHash("sha256");
		const add = (data: Buffer) => hash.update(`${data.length}:`).update(data);
		add(Buffer.from(command));
		add(status);
		add(diff);
		add(index);
		add(untracked);
		const filenames = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(untracked);
		for (const filename of filenames.split("\0")) {
			if (!filename) continue;
			const path = join(cwd, filename);
			const entry = lstatSync(path);
			// A symlink counts by where it points, as Git records it.
			if (entry.isSymbolicLink())
				add(Buffer.from(`link:${readlinkSync(path)}`));
			else if (entry.isFile()) add(readFileSync(path));
			else return undefined;
		}
		return hash.digest("hex");
	} catch {
		// A failed Git call or a file that disappears cannot prove a cache hit.
		return undefined;
	}
}

type TestResult = {
	output: string;
	passed?: boolean;
	problem?: string;
	exitCode?: number;
};

// Kills the shell and every process it started. Killing only the shell (what
// spawnSync's timeout does on Windows) leaves the test runner running.
function killTree(child: ChildProcess): void {
	if (child.pid === undefined) return;
	if (process.platform === "win32") {
		const result = spawnSync(
			"taskkill",
			["/pid", String(child.pid), "/T", "/F"],
			{
				windowsHide: true,
				timeout: 5_000,
			},
		);
		if (result.error || result.status !== 0) {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

export function runTest(
	command: string,
	cwd: string,
	timeout: number,
	extraEnv: Record<string, string> = {},
): Promise<TestResult> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const output = () => Buffer.concat(chunks).toString("utf8").trimEnd();
		let settled = false;
		const finish = (result: TestResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ChildProcess;
		try {
			child = spawn(command, {
				shell: true,
				cwd,
				windowsHide: true,
				// Own process group on POSIX so the whole tree can be killed.
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...extraEnv, FORCE_COLOR: "0", NO_COLOR: "1" },
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			resolve({ output: "", problem: `could not verify (${message})` });
			return;
		}
		const collect = (data: Buffer) => {
			if (size >= maxCapturedOutput) return;
			chunks.push(data);
			size += data.length;
		};
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
		const timer = setTimeout(() => {
			killTree(child);
			finish({
				output: output(),
				problem: `could not verify (timed out after ${timeout}s)`,
			});
		}, timeout * 1_000);
		child.on("error", (error) =>
			finish({
				output: output(),
				problem: `could not verify (${error.message})`,
			}),
		);
		child.on("close", (status) => {
			const text = output();
			const commandNotFound =
				process.platform === "win32" &&
				status === 1 &&
				/is not recognized as an internal or external command/i.test(text);
			if (
				status === null ||
				[126, 127, 9009].includes(status) ||
				commandNotFound
			) {
				finish({
					output: text,
					problem: "could not verify (the test command did not finish)",
				});
				return;
			}
			finish({ output: text, passed: status === 0, exitCode: status });
		});
	});
}

// Keep the original baseline on resume and compaction. Capture checkout files
// from the start even when the stack Grill will configure the tests later.
export function recordSessionBaseline(
	event: Extract<HookEvent, { kind: "session-start" }>,
	projectRoot: string,
): void {
	if (event.source === "resume" || event.source === "compact") return;
	const config = readProjectConfig(projectRoot);
	const statePath = stateFilePath(projectRoot);
	const { sessionId } = event;
	const state = readState(statePath);
	// The same fingerprint Stop compares, so workspaces (per-repo commands,
	// no git checkout at the root) record a usable baseline too.
	const baseline =
		testLabel(projectRoot, config) !== undefined &&
		!Object.hasOwn(state.baselines ?? {}, sessionId)
			? suiteFingerprint(projectRoot, config)
			: undefined;
	let checkout: CheckoutBaseline | undefined;
	if (
		!config.repos &&
		!Object.hasOwn(state.checkoutBaselines ?? {}, sessionId)
	) {
		const head =
			gitOutput(projectRoot, ["rev-parse", "--verify", "HEAD"])
				?.toString()
				.trim() ?? null;
		try {
			const files = changedFiles(projectRoot, head);
			if (files) checkout = { head, files };
		} catch {
			// A checkout that cannot be read does not provide a baseline.
		}
	}
	if (baseline === undefined && !checkout) return;
	ensureRuntimeDir(projectRoot);
	updateState(statePath, (state) => {
		const baselines = state.baselines ?? {};
		if (baseline !== undefined && !Object.hasOwn(baselines, sessionId)) {
			state.baselines = Object.fromEntries([
				...Object.entries(baselines).slice(-(maxBaselines - 1)),
				[sessionId, baseline],
			]);
		}
		if (checkout && !Object.hasOwn(state.checkoutBaselines ?? {}, sessionId)) {
			state.checkoutBaselines = Object.fromEntries([
				...Object.entries(state.checkoutBaselines ?? {}).slice(
					-(maxBaselines - 1),
				),
				[sessionId, checkout],
			]);
		}
	});
}

function recordVerifyFailure(
	projectRoot: string,
	state: RuntimeState,
	escalationPath: string,
	sessionId: string,
	heading: string,
	commandLabel: string,
	details: string,
	reasonForAttempt: (count: number) => string,
	debuggerHint?: string,
): VerifyDecision {
	const previous = Object.hasOwn(state.attempts, sessionId)
		? state.attempts[sessionId]
		: undefined;
	const attempts = [...(previous ?? []), new Date().toISOString()];
	const count = attempts.length;
	const signal = skillSignalContext(state, sessionId);
	if (signal.skill) {
		const escalated = count === maxAttempts;
		appendTaskAudit(projectRoot, {
			action: escalated ? "escalation" : "verify-retry",
			taskId: state.task?.id ?? state.feature?.id ?? "-",
			reason: escalated
				? "verification escalated"
				: "verification needs a retry",
			targets: [],
			...signal,
		});
	}
	if (count === maxAttempts) {
		mkdirSync(dirname(escalationPath), { recursive: true });
		writeAtomic(
			escalationPath,
			[
				heading,
				"",
				`Test command: ${commandLabel}`,
				"",
				...attempts.map((time, index) => `${index + 1}. ${time}`),
				"",
				"Last log",
				"",
				...details.split("\n").map((line) => `    ${line}`),
				"",
				"Fix it by hand or write down instructions, then delete this file to continue.",
				"",
			].join("\n"),
		);
		delete state.attempts[sessionId];
		if (
			state.task &&
			(state.task.phase === "test" ||
				state.task.phase === "code" ||
				state.task.phase === "simplify" ||
				state.task.phase === "review")
		) {
			state.task = withTask(state.task, {
				phase: "blocked",
				blockedFrom: state.task.phase,
			});
		}
		return allow;
	}

	state.attempts = { ...state.attempts, [sessionId]: attempts };
	const guidance =
		count === 1
			? ""
			: `\nUse skill ${skillName("debug", readProjectConfig(projectRoot).install)}: find the root cause before fixing; do not guess.`;
	const diagnosis =
		debuggerHint && count === maxAttempts - 1 ? `\n${debuggerHint}` : "";
	return {
		type: "continue",
		reason: `${reasonForAttempt(count)}${guidance}${diagnosis}`,
	};
}

function debuggerHint(
	cli: HookCli,
	config: ProjectConfig,
	forImplementer = false,
): string | undefined {
	if (!config.debugger) return undefined;
	const handoff = forImplementer
		? ", then pass the diagnosis to the implementer"
		: "";
	return `Before the last fix attempt, call ${subagentCall(cli, "debugger", config.models)} with the failure log and what was tried. The diagnosis is saved to .trume/advice.md${handoff}.`;
}

export async function verifyStop(
	event: Extract<HookEvent, { kind: "stop" }>,
	projectRoot: string,
): Promise<VerifyDecision> {
	const recordFailure = recordVerifyFailure.bind(undefined, projectRoot);
	const config = readProjectConfig(projectRoot);
	const test = testLabel(projectRoot, config);
	const statePath = stateFilePath(projectRoot);
	let current = readState(statePath);
	const single = config.execution === "single";
	const escalationPath = join(
		projectRoot,
		taskEscalation(current.feature, current.task?.id),
	);
	if (existsSync(escalationPath)) return allow;
	if (current.task?.phase === "blocked") {
		// escalation.md is gone: the user handled it, so resume where the task
		// stopped with fresh retry counters. Tasks blocked before blockedFrom
		// existed stay blocked until `trume task start` or `reopen-test`.
		if (!current.task.blockedFrom || isReviewBlocked(current.task))
			return allow;
		current = updateState(statePath, (state) => {
			resumeBlocked(state);
			return state;
		});
	}
	const activeTask = current.task;
	const uiReference = designReference(current.feature);

	if (activeTask?.phase === "test") {
		ensureRuntimeDir(projectRoot);
		if (test === undefined) {
			const details = "trume/project.yaml does not set commands.test";
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					"(not set)",
					details,
					(count) =>
						`trume: TEST step could not be verified (attempt ${count}/${maxAttempts}): ${details}.\nNext: Set the test command with trume config test and run the new tests.`,
				);
			});
		}

		const changed = findChangedTestFiles(
			projectRoot,
			activeTask.baseTestSnapshots,
			config.paths.tests,
			config.paths.ignore,
		);
		if (changed.length === 0) {
			const details = `no new or edited test file matches paths.tests (${config.paths.tests.join(", ")})`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: task ${activeTask.id} is at step TEST but ${details} (attempt ${count}/${maxAttempts}).\nNext: Add the requirement tests under paths.tests and run them red.`,
				);
			});
		}

		const changedPaths = changed.map(({ path }) => path);
		const missingReqs = findMissingReqs(
			projectRoot,
			changedPaths,
			activeTask.reqs,
		);
		if (missingReqs.length > 0) {
			const details = `the new tests do not mention these requirement ids: ${missingReqs.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST step does not pass (attempt ${count}/${maxAttempts}): ${details}.\nNext: Name the missing REQ IDs in their tests and run the tests red.`,
				);
			});
		}

		const result = await runSuite(projectRoot, config);
		const red = classifyRedRun(result, changedPaths);
		if (!red.ok) {
			const log = trimFailureLog(result.output);
			const details = `${red.reason}\n${log}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST step does not pass (attempt ${count}/${maxAttempts}): ${red.reason}\nNext: Run tests that fail for the missing behavior. Use the output below to fix setup or test errors.\n${log}`,
					// A run that already passes is not red; only failing runs count.
					result.passed ? undefined : debuggerHint(event.cli, config),
				);
			});
		}

		// Lock the versions that ran red; a save during the run means they did not.
		// Older tests (earlier tasks) stay locked too, so CODE cannot weaken a
		// test it broke.
		const lockedTests = {
			...Object.fromEntries(
				Object.entries(activeTask.baseTestSnapshots).filter(([path, hash]) => {
					const file = join(projectRoot, path);
					return existsSync(file) && hashFile(file) === hash;
				}),
			),
			...Object.fromEntries(changed.map(({ path, hash }) => [path, hash])),
		};
		if (
			changed.some(
				({ path, hash }) =>
					!existsSync(join(projectRoot, path)) ||
					hashFile(join(projectRoot, path)) !== hash,
			)
		)
			return changedWhileTesting;
		return updateState(statePath, (state): VerifyDecision => {
			if (existsSync(escalationPath)) return allow;
			if (state.task?.phase !== "test" || state.task.id !== activeTask.id)
				return allow;
			state.task = withTask(state.task, {
				phase: "code",
				lockedTests,
				reviewStatus: "pending",
				reviewAttempts: 0,
				codeVerifiedBy: undefined,
				implementerRejectedReason: undefined,
				reviewRejectedReason: undefined,
			});
			delete state.attempts[event.sessionId];
			delete state.lastPassFingerprint;
			return {
				type: "continue",
				reason: `trume: the new tests fail as expected; locked ${changedPaths.length} test files (${changedPaths.join(", ")}). Next: CODE step — ${single ? "write product code until every test passes" : `call ${subagentCall(event.cli, "implementer", config.models)} to write product code until every test passes`} (locked test files may not be edited).${uiReference}`,
			};
		});
	}

	if (activeTask?.phase === "code") {
		const tamperedBefore = verifyLockedTestHashes(
			projectRoot,
			activeTask.lockedTests,
		);
		if (tamperedBefore.length > 0) {
			ensureRuntimeDir(projectRoot);
			const details = `locked test files were changed without permission: ${tamperedBefore.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
					test ?? "(not set)",
					details,
					(count) =>
						`trume: CODE — found ${details} (attempt ${count}/${maxAttempts}).\nNext: Restore the locked version before going on.`,
				);
			});
		}
		const implementer = subagentCall(event.cli, "implementer", config.models);
		const verifiedImpl = activeTask.codeVerifiedBy;
		const implValid =
			verifiedImpl !== undefined &&
			matchesExpectedModel(
				event.cli,
				roleModel(config.models, event.cli, "implementer"),
				verifiedImpl.model,
			);
		if (!single && !implValid) {
			ensureRuntimeDir(projectRoot);
			const reasonDetail =
				activeTask.implementerRejectedReason ??
				(activeTask.reviewStatus === "failed" && activeTask.lastReviewFile
					? `${implementer} has not yet fixed what review ${activeTask.lastReviewFile} found`
					: `the CODE step must be done by ${implementer}`);
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				if (
					state.task?.phase === "code" &&
					waitOnceForSubagent(state, "implementer")
				) {
					return allow;
				}
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
					test ?? "(not set)",
					reasonDetail,
					(count) =>
						`trume: CODE step does not pass (attempt ${count}/${maxAttempts}): ${reasonDetail}.\nNext: ${activeTask.reviewStatus === "failed" ? taskContextLine(activeTask, { cli: event.cli, models: config.models, debugger: config.debugger }) : `Call ${implementer}.`}`,
				);
			});
		}
		if (test === undefined) {
			ensureRuntimeDir(projectRoot);
			const details = "trume/project.yaml does not set commands.test";
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
					"(not set)",
					details,
					(count) =>
						`trume: CODE step could not be verified (attempt ${count}/${maxAttempts}): ${details}.\nNext: Set the test command with trume config test and run the suite.`,
				);
			});
		}
		const { result, after, stable } = await testedRun(() =>
			fullSuiteCheck(projectRoot, config),
		);
		const tamperedAfter = verifyLockedTestHashes(
			projectRoot,
			activeTask.lockedTests,
		);
		ensureRuntimeDir(projectRoot);
		if (tamperedAfter.length > 0) {
			const details = `locked test files were changed without permission: ${tamperedAfter.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: found ${details} (attempt ${count}/${maxAttempts}). Restore the locked version before going on.`,
				);
			});
		}
		if (!stable)
			return updateState(statePath, (state) => {
				if (state.task?.phase !== "code" || state.task.id !== activeTask.id)
					return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
					test,
					changedWhileTesting.reason,
					(count) =>
						`${changedWhileTesting.reason} (attempt ${count}/${maxAttempts})`,
				);
			});
		const outside = result.passed
			? filesOutsideScope(projectRoot, activeTask, config.paths)
			: [];
		if (outside.length) {
			appendTaskAudit(projectRoot, {
				action: "scope-warning",
				...skillSignalContext(current, event.sessionId),
				taskId: activeTask.id,
				reason: "files outside the task's plan Files",
				targets: outside,
			});
		}
		const scopeWarning = outside.length
			? ` Warning: files outside the Files of task ${activeTask.id} were changed: ${outside.join(", ")}. Give this list to the reviewer; add any required file to the task's Files in ${current.feature?.route === "feature" ? stagePath(current.feature, "plan") : "the plan"}.`
			: "";
		const simplify =
			result.passed && config.simplify
				? simplifiableFiles(projectRoot, activeTask, config.paths)
				: [];
		return updateState(statePath, (state): VerifyDecision => {
			if (existsSync(escalationPath)) return allow;
			if (state.task?.phase !== "code" || state.task.id !== activeTask.id)
				return allow;
			if (result.passed) {
				if (config.mode === "inherit")
					refreshCharacterizationProofs(projectRoot, state, state.task);
				if (simplify.length) {
					state.task = withTask(state.task, {
						phase: "simplify",
						simplifySnapshot: simplify,
						simplifyBackup: saveSimplification(projectRoot, simplify),
					});
					delete state.attempts[event.sessionId];
					delete state.lastPassFingerprint;
					rmSync(adviceFilePath(projectRoot), { force: true });
					return {
						type: "continue",
						reason: `trume: every test passes. ${taskContextLine(state.task, { cli: event.cli, models: config.models, execution: config.execution })}${uiReference}${scopeWarning}`,
					};
				}
				writeReviewDiff(projectRoot, state.task);
				if (after === undefined) delete state.lastPassFingerprint;
				else state.lastPassFingerprint = after;
				delete state.attempts[event.sessionId];
				rmSync(adviceFilePath(projectRoot), { force: true });
				if (state.task?.phase === "code") {
					state.task = withTask(state.task, {
						phase: "review",
						reviewStatus: "pending",
						reviewRejectedReason: undefined,
					});
				}
				return {
					type: "continue",
					reason: `trume: every test passes. Next: call ${subagentCall(event.cli, "reviewer", config.models)} to review the code and return Reviewed: task ${activeTask.id} followed by VERDICT: pass or VERDICT: fail.${uiReference}${scopeWarning}`,
				};
			}
			if (state.task?.phase === "code") {
				state.task = withTask(state.task, { codeVerifiedBy: undefined });
			}
			const log = trimFailureLog(result.output);
			const details = result.problem ? `${result.problem}\n${log}` : log;
			return recordFailure(
				state,
				escalationPath,
				event.sessionId,
				`# trume — Task ${activeTask.id} stuck in CODE after 3 attempts`,
				test,
				details,
				(count) =>
					`trume: CODE — tests do not pass yet (attempt ${count}/${maxAttempts}): ${test}\nNext: Fix the cause in product code and rerun the suite.\n${details}`,
				debuggerHint(event.cli, config, !single),
			);
		});
	}

	if (activeTask?.phase === "simplify") {
		// Every SIMPLIFY problem counts as an attempt: after three the task
		// blocks with escalation.md instead of repeating the same Stop forever.
		const simplifyFailure = (
			state: RuntimeState,
			details: string,
			next: string,
		): VerifyDecision => {
			if (existsSync(escalationPath)) return allow;
			return recordFailure(
				state,
				escalationPath,
				event.sessionId,
				`# trume — Task ${activeTask.id} stuck in SIMPLIFY after 3 attempts`,
				test ?? "(not set)",
				details,
				(count) =>
					`trume: SIMPLIFY is not complete (attempt ${count}/${maxAttempts}): ${details}\nNext: ${next}`,
			);
		};
		const failSimplify = (details: string, next: string) => {
			ensureRuntimeDir(projectRoot);
			return updateState(statePath, (state) =>
				state.task?.phase === "simplify" && state.task.id === activeTask.id
					? simplifyFailure(state, details, next)
					: allow,
			);
		};
		const unstableSuite = () =>
			failSimplify(
				"files changed while the suite was running.",
				"Let writes finish and ignore generated test artifacts where appropriate.",
			);
		if (test === undefined)
			return failSimplify(
				"SIMPLIFY requires the full suite.",
				"Set commands.test before review.",
			);
		const { simplifyBackup, simplifySnapshot } = activeTask;
		if (!simplifyBackup || !simplifySnapshot)
			return failSimplify(
				"the simplification backup is missing.",
				"Resolve it before review.",
			);
		const checkLockedTests = () =>
			verifyLockedTestHashes(projectRoot, activeTask.lockedTests);
		const lockedTestGuidance =
			"Ask the user to restore the locked versions or authorize reopening TEST.";
		const tamperedBefore = checkLockedTests();
		if (tamperedBefore.length)
			return failSimplify(
				`locked test files were changed without permission: ${tamperedBefore.join(", ")}.`,
				lockedTestGuidance,
			);
		if (
			config.simplify &&
			config.execution === "multi" &&
			!activeTask.simplifierFinished
		) {
			ensureRuntimeDir(projectRoot);
			return updateState(statePath, (state): VerifyDecision => {
				if (
					state.task?.simplifyBackup !== simplifyBackup ||
					state.task.simplifierFinished
				)
					return allow;
				if (waitOnceForSubagent(state, "simplifier")) return allow;
				const next =
					taskContextLine(state.task, {
						cli: event.cli,
						models: config.models,
						execution: config.execution,
					}) ?? "Finish the simplifier pass before review.";
				return simplifyFailure(
					state,
					state.task.simplifierRejectedReason ??
						"the simplifier pass has not finished.",
					next,
				);
			});
		}
		const restore = () => {
			updateState(statePath, (state) => {
				if (state.task?.simplifyBackup === simplifyBackup)
					revertSimplification(projectRoot, simplifyBackup, simplifySnapshot);
			});
		};
		if (!config.simplify) restore();
		const check = () => fullSuiteCheck(projectRoot, config, false);
		let checked = await testedRun(check);
		if (!checked.stable) return unstableSuite();
		const reverted = !config.simplify || !checked.result.passed;
		if (config.simplify && !checked.result.passed) {
			restore();
			checked = await testedRun(check);
			if (!checked.stable) return unstableSuite();
		}
		const tampered = checkLockedTests();
		let finished = false;
		const decision = updateState(statePath, (state): VerifyDecision => {
			if (
				state.task?.phase !== "simplify" ||
				state.task.simplifyBackup !== simplifyBackup
			)
				return allow;
			if (tampered.length)
				return simplifyFailure(
					state,
					`locked test files were changed without permission: ${tampered.join(", ")}.`,
					lockedTestGuidance,
				);
			if (!checked.result.passed)
				return simplifyFailure(
					state,
					`restored the green CODE files, but the suite still fails.\n${trimFailureLog(checked.result.output)}`,
					"Check the failure before review.",
				);
			writeReviewDiff(projectRoot, state.task);
			state.task = withTask(state.task, {
				phase: "review",
				reviewStatus: "pending",
				reviewRejectedReason: undefined,
				simplifyBackup: undefined,
				simplifySnapshot: undefined,
				simplifierFinished: undefined,
				simplifierRejectedReason: undefined,
			});
			if (checked.after === undefined) delete state.lastPassFingerprint;
			else state.lastPassFingerprint = checked.after;
			delete state.attempts[event.sessionId];
			finished = true;
			return {
				type: "continue",
				reason: `trume: ${reverted ? "restored the green CODE files and verified the full suite" : "the full suite passes after SIMPLIFY"}. Next: ${taskContextLine(state.task, { cli: event.cli, models: config.models })}${uiReference}`,
			};
		});
		if (finished) removeSimplification(projectRoot, simplifyBackup);
		return decision;
	}

	if (activeTask?.phase === "review") {
		ensureRuntimeDir(projectRoot);
		const reviewer = subagentCall(event.cli, "reviewer", config.models);
		const details =
			activeTask.reviewRejectedReason ??
			`no valid review result from ${reviewer} yet`;
		return updateState(statePath, (state) => {
			if (existsSync(escalationPath)) return allow;
			if (
				state.task?.phase === "review" &&
				waitOnceForSubagent(state, "reviewer")
			) {
				return allow;
			}
			return recordFailure(
				state,
				escalationPath,
				event.sessionId,
				`# trume — Task ${activeTask.id} stuck in REVIEW after 3 attempts`,
				test ?? "(review)",
				details,
				(count) =>
					`trume: REVIEW step is not complete (attempt ${count}/${maxAttempts}): ${details}.\nNext: Call ${reviewer} for Reviewed: task ${activeTask.id} and a VERDICT: pass or VERDICT: fail.`,
			);
		});
	}

	// Same rule as Guard: a reviewed task holds its locks until Stop closes its
	// plan task; after that the tests are free to change.
	if (activeTask && isClosingTask(activeTask, current.feature)) {
		const tamperedDone = verifyLockedTestHashes(
			projectRoot,
			activeTask.lockedTests,
		);
		if (tamperedDone.length > 0) {
			ensureRuntimeDir(projectRoot);
			const details = `locked test files were changed without permission: ${tamperedDone.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} had its tests changed after it was done`,
					test ?? "(not set)",
					details,
					(count) =>
						`trume: DONE — found ${details} (attempt ${count}/${maxAttempts}).\nNext: Restore the locked version.`,
				);
			});
		}
	}

	if (test === undefined) return allow;
	const before = suiteFingerprint(projectRoot, config);
	const baseline = Object.hasOwn(current.baselines ?? {}, event.sessionId)
		? current.baselines?.[event.sessionId]
		: undefined;
	if (
		before !== undefined &&
		(before === current.lastPassFingerprint || before === baseline)
	)
		return allow;

	const packageBaseline = Object.hasOwn(
		current.checkoutBaselines ?? {},
		event.sessionId,
	)
		? current.checkoutBaselines?.[event.sessionId]
		: undefined;
	const check = () => stopSuite(projectRoot, config, packageBaseline);
	const scoped = config.packages ? check() : undefined;
	if (
		scoped?.fingerprint !== undefined &&
		scoped.fingerprint === current.lastPassFingerprint
	)
		return allow;
	const { result, after, stable, label } = await testedRun(check, scoped);
	const checkedTest = label ?? test;
	if (!stable) return changedWhileTesting;
	ensureRuntimeDir(projectRoot);
	return updateState(statePath, (state): VerifyDecision => {
		if (existsSync(escalationPath)) return allow;
		const { sessionId } = event;
		if (result.passed) {
			if (after === undefined) delete state.lastPassFingerprint;
			else state.lastPassFingerprint = after;
			delete state.attempts[sessionId];
			rmSync(adviceFilePath(projectRoot), { force: true });
			return allow;
		}
		const log = trimFailureLog(result.output);
		const details = result.problem ? `${result.problem}\n${log}` : log;
		return recordFailure(
			state,
			escalationPath,
			sessionId,
			"# trume — Tests still failing after 3 attempts",
			checkedTest,
			details,
			(count) =>
				`trume: VERIFY — tests do not pass yet (attempt ${count}/${maxAttempts}): ${checkedTest}\nNext: Find and fix the cause in the output below, then rerun the tests.\n${details}`,
			debuggerHint(event.cli, config),
		);
	});
}
