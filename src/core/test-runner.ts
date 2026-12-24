import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { workspaceTestProblem } from "./foundation.ts";
import { gitOutput } from "./git.ts";
import { expandGlobBraces, matchesAnyGlob, matchesGlob } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { installPathspecs } from "./install-paths.ts";
import { stageDirectory } from "./layout.ts";
import {
	defaultTestGlobs,
	type ProjectConfig,
	packagePathKey,
	readProjectConfig,
	realPackageFolder,
} from "./project.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos, type Repo } from "./repos.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "./state.ts";
import { changedFiles, snapshotFiles } from "./task-changes.ts";

const maxCapturedOutput = 16 * 1024 * 1024;

// A green run counts only for the files it ran on. When the fingerprint moves
// during the run (another editor, a parallel session, generated output), run
// once more on the new files; `stable: false` means it moved again.
type SuiteCheck = {
	fingerprint: string | undefined;
	run: () => Promise<SuiteResult>;
	label?: string;
};

type CanSaveRepoPasses = (state: RuntimeState) => boolean;

export type CheckoutBaseline = NonNullable<
	RuntimeState["checkoutBaselines"]
>[string];

export async function testedRun(check: () => SuiteCheck, initial = check()) {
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

// A project outside Git has no fingerprint at all; inside Git, a missing one
// means Git failed and proves nothing.
export function inGitCheckout(
	projectRoot: string,
	config: ProjectConfig,
): boolean {
	return projectRepos(projectRoot, config).some((repo) =>
		gitOutput(repo.dir, ["rev-parse", "--git-dir"]),
	);
}

// Ticking the plan or saving feedback during a review changes no code.
const reviewNotes = [stageDirectory("plan"), "trume/FEEDBACK.md"];

const isExcluded = (path: string, excluded: string[]) =>
	excluded.some((skip) => path === skip || path.startsWith(`${skip}/`));

// allRepos: the review covers the diff of every repo, tested or not.
export function suiteFingerprint(
	projectRoot: string,
	config: ProjectConfig,
	allRepos = false,
	excludedFile?: string,
): string | undefined {
	const rootTest = config.commands.test;
	const excluded = [
		...(excludedFile ? [excludedFile] : []),
		...(allRepos ? reviewNotes : []),
	];
	if (!config.repos)
		return fingerprint(
			projectRoot,
			rootTest ?? "",
			testInputs(config),
			excluded,
		);
	// The workspace root is no git checkout: a root command covers every repo
	// and the root's own files (its scripts, configs).
	const repos = projectRepos(projectRoot, config);
	const parts = repos
		.filter((repo) => allRepos || rootTest || repo.commands.test)
		.map((repo) => [
			repo.key,
			fingerprint(
				repo.dir,
				rootTest ?? repo.commands.test ?? "",
				testInputs(config, repo.prefix),
				excluded
					.filter((path) => path.startsWith(repo.prefix))
					.map((path) => path.slice(repo.prefix.length)),
			),
		]);
	parts.push(["(root)", rootInputs(projectRoot, config, repos, excluded)]);
	if (parts.some(([, part]) => part === undefined)) return undefined;
	return sha256(JSON.stringify(parts));
}

// The root files outside the repos that a run reads. A root command covers
// them all; otherwise the repos share only the root files that match
// paths.tests, so output a repo's test writes into the root does not move the
// fingerprint during its own run. A repo's saved pass also covers the root
// scripts its test command names.
// ponytail: a script that only package.json names is missed.
// ponytail: walks every root file outside the repos on each check.
function rootInputs(
	projectRoot: string,
	config: ProjectConfig,
	repos: Repo[],
	excluded: string[] = [],
	command = "",
): string {
	const { tests, ignore } = config.paths;
	const outsideRepos = (path: string) =>
		!isExcluded(path, excluded) &&
		!repos.some((repo) => path.startsWith(repo.prefix));
	const files = snapshotFiles(
		projectRoot,
		(path) =>
			outsideRepos(path) &&
			!matchesAnyGlob(path, ignore) &&
			(config.commands.test !== undefined ||
				matchesAnyGlob(path, tests) ||
				command.includes(posix.basename(path))),
		false,
		true,
	);
	const inputs = testInputs(config);
	const ignored = listIgnoredTestInputs(
		projectRoot,
		inputs,
		repos
			.filter((repo) => repo.prefix)
			.map((repo) => `:(exclude,literal)${repo.prefix.replace(/\/$/, "")}`),
	);
	if (ignored) {
		for (const file of ignoredTestPaths(inputs, ignored.toString("utf8"))) {
			if (!outsideRepos(file)) continue;
			const absolute = join(projectRoot, file);
			const entry = lstatSync(absolute, { throwIfNoEntry: false });
			if (entry?.isSymbolicLink())
				files[file] = `link:${readlinkSync(absolute)}`;
			else if (entry?.isFile()) files[file] = sha256(readFileSync(absolute));
		}
	}
	const sorted: Record<string, string | undefined> = {};
	for (const key of Object.keys(files).sort()) sorted[key] = files[key];
	return JSON.stringify(sorted);
}

// Every repo, changed or not; stable: false when files moved during the run.
export async function stableFullRun(root: string, reportPath?: string) {
	const { result, stable, after, label } = await testedRun(() => {
		const config = readProjectConfig(root);
		const problem = workspaceTestProblem(config);
		return {
			run: async () =>
				problem ? { output: "", problem } : runSuite(root, config, false),
			fingerprint: evaluationFingerprint(root, config, reportPath),
			label: testLabel(root, config),
		};
	});
	// No fingerprint (not a git checkout) proves nothing about the code.
	return {
		...result,
		stable: stable && after !== undefined,
		fingerprint: after,
		label,
	};
}

export function testConfiguration(config: ProjectConfig): string {
	return JSON.stringify([
		config.commands,
		config.paths.tests,
		config.paths.ignore,
		Object.entries(config.repos ?? {})
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, { path, commands }]) => [key, path, commands]),
	]);
}

export function evaluationFingerprint(
	root: string,
	config: ProjectConfig,
	reportPath?: string,
) {
	const code = suiteFingerprint(root, config, false, reportPath);
	return code === undefined
		? undefined
		: sha256(JSON.stringify([code, testConfiguration(config)]));
}

export function fullSuiteCheck(
	root: string,
	config: ProjectConfig,
	onlyChanged = true,
	canSaveRepoPasses?: CanSaveRepoPasses,
): SuiteCheck {
	return {
		fingerprint: suiteFingerprint(root, config),
		run: () => runSuite(root, config, onlyChanged, canSaveRepoPasses),
	};
}

// Run the project's tests. In a workspace each repo runs its own test in its
// folder; `onlyChanged` skips a repo whose files match its last green run.
export async function runSuite(
	projectRoot: string,
	config: ProjectConfig,
	onlyChanged = true,
	canSaveRepoPasses?: CanSaveRepoPasses,
): Promise<SuiteResult> {
	const { timeout } = config.commands;
	if (!config.repos || config.commands.test)
		return runTest(config.commands.test ?? "", projectRoot, timeout);
	const known = onlyChanged
		? (readState(stateFilePath(projectRoot)).repoPasses ?? {})
		: {};
	const run = sharedTimeout(timeout);
	const repos = projectRepos(projectRoot, config);
	// A repo's pass holds while its own files and the shared root test inputs
	// are unchanged; another repo's edits do not void it.
	const passKey = (repo: Repo, test: string) => {
		const own = fingerprint(repo.dir, test, testInputs(config, repo.prefix));
		return (
			own &&
			sha256(
				`${own}\0${rootInputs(projectRoot, config, repos, undefined, test)}`,
			)
		);
	};
	const passes: Record<string, string> = {};
	const outputs: string[] = [];
	const repoResults = new Map<string, TestResult>();
	const statePath = stateFilePath(projectRoot);
	let failed: TestResult | undefined;
	const problems: string[] = [];
	for (const repo of repos) {
		const test = repo.commands.test;
		if (!test) continue;
		const before = passKey(repo, test);
		if (before && known[repo.key] === before) {
			passes[repo.key] = before;
			continue;
		}
		const result = await run(test, repo.dir);
		repoResults.set(repo.key, result);
		outputs.push(`[${repo.key}] ${test}\n${result.output}`);
		if (result.passed) {
			if (before && passKey(repo, test) === before) {
				passes[repo.key] = before;
				// Save each pass at once: a Stop hook that times out on a later
				// repo must not rerun the repos that already passed.
				ensureRuntimeDir(projectRoot);
				updateState(statePath, (state) => {
					if (canSaveRepoPasses && !canSaveRepoPasses(state)) return;
					state.repoPasses = { ...state.repoPasses, [repo.key]: before };
				});
			}
		} else {
			failed ??= result;
			if (result.problem) problems.push(`${repo.key}: ${result.problem}`);
		}
	}
	ensureRuntimeDir(projectRoot);
	updateState(statePath, (state) => {
		if (canSaveRepoPasses && !canSaveRepoPasses(state)) return;
		state.repoPasses = passes;
	});
	const output = outputs.join("\n\n");
	if (problems.length)
		return { problem: problems.join("\n"), output, repoResults };
	return failed
		? { ...failed, output, repoResults }
		: { passed: true, output, exitCode: 0, repoResults };
}

// Git for Windows walks into directory junctions, so it also reports a change
// in a package under each junction that points at the package's folder.
function realChangedPath(root: string, path: string): string {
	try {
		const folder = realPackageFolder(root, posix.dirname(path));
		return `${folder}/${posix.basename(path)}`;
	} catch {
		return path;
	}
}

function packageTests(
	root: string,
	config: ProjectConfig,
	baseline?: CheckoutBaseline,
) {
	if (!config.packages || !baseline) return undefined;
	let files: Record<string, string> | undefined;
	try {
		files = checkoutChanges(root, config, baseline.head);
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
		const inPackage = (file: string) =>
			packages.find(([, pkg]) =>
				packagePathKey(file).startsWith(`${packagePathKey(pkg.path)}/`),
			);
		const match = inPackage(path) ?? inPackage(realChangedPath(root, path));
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

export function stopSuite(
	root: string,
	config: ProjectConfig,
	baseline?: CheckoutBaseline,
	canSaveRepoPasses?: CanSaveRepoPasses,
): SuiteCheck {
	const packages = packageTests(root, config, baseline);
	if (!packages) return fullSuiteCheck(root, config, true, canSaveRepoPasses);
	return {
		fingerprint: fingerprint(
			root,
			JSON.stringify(packages),
			testInputs(config),
		),
		label: packages.map(({ name, test }) => `${name}: ${test}`).join(" · "),
		run: async () => {
			const run = sharedTimeout(config.commands.timeout);
			const outputs: string[] = [];
			let failed: TestResult | undefined;
			for (const { name, path, test } of packages) {
				const result = await run(test, join(root, path));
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

// A result line for a test that passed, whatever words its name contains.
export const passLine = /^\s*(?:\(pass\)|pass\b|ok\b|✓|√|✔)/i;

export function trimFailureLog(output: string): string {
	const plain = stripVTControlCharacters(output).trimEnd();
	if (!plain) return "(no output)";
	const lines = plain.split(/\r\n|\r|\n/);
	const firstFailure = lines.findIndex(
		(line) => /fail|error|✗|×/i.test(line) && !passLine.test(line),
	);
	const start =
		firstFailure < 0 ? Math.max(0, lines.length - 20) : firstFailure;
	return lines
		.slice(start, start + 20)
		.map((line) => line.slice(0, 200))
		.join("\n");
}

// Custom test globs can include ignored inputs such as local fixtures.
// The built-in discovery globs in the init template also match runner output.
type TestInputs = { globs: string[]; keep: (path: string) => boolean };

function checkoutGlobs(glob: string, prefix: string): string[] {
	if (!prefix) return [glob];
	const parts = glob.split("/");
	return parts.flatMap((part, index) => {
		// A globstar can span the repo boundary and keep matching inside it.
		const parent = parts.slice(0, index + (part === "**" ? 1 : 0)).join("/");
		return matchesGlob(prefix, `${parent}/`)
			? [parts.slice(index).join("/")]
			: [];
	});
}

function testInputs(config: ProjectConfig, prefix = ""): TestInputs {
	const { tests, ignore } = config.paths;
	const declared = tests.filter(
		(glob) => !defaultTestGlobs.some((pattern) => pattern === glob),
	);
	return {
		globs: declared
			.flatMap(expandGlobBraces)
			.flatMap((glob) => checkoutGlobs(glob, prefix)),
		keep: (path) =>
			!matchesAnyGlob(`${prefix}${path}`, ignore) &&
			matchesAnyGlob(`${prefix}${path}`, declared),
	};
}

function listIgnoredTestInputs(
	cwd: string,
	inputs?: TestInputs,
	excludes: string[] = [],
): Buffer | undefined {
	if (!inputs?.globs.length) return Buffer.alloc(0);
	// Pass both bracket forms to Git and keep trume's matcher as the final filter.
	const magic = process.platform === "win32" ? ":(glob,icase)" : ":(glob)";
	const pathspecs = new Set(
		inputs.globs.flatMap((glob) => {
			const pathspec = `${magic}${glob}`;
			return glob.includes("[")
				? [pathspec, `${magic}${glob.replace(/[[\]]/g, "\\$&")}`]
				: [pathspec];
		}),
	);
	return gitOutput(cwd, [
		"ls-files",
		"--others",
		"--ignored",
		"--exclude-standard",
		"-z",
		"--",
		...pathspecs,
		":(exclude).trume",
		":(exclude,glob)**/node_modules/**",
		...excludes,
	]);
}

const decodeGitPaths = (data: Buffer) =>
	new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);

const ignoredTestPaths = (inputs: TestInputs | undefined, paths: string) =>
	paths.split("\0").filter((name) => name && inputs?.keep(name));

export function checkoutChanges(
	root: string,
	config: ProjectConfig,
	head: string | null,
): Record<string, string> | undefined {
	const inputs = testInputs(config);
	const ignored = listIgnoredTestInputs(root, inputs);
	if (!ignored) return undefined;
	const files = changedFiles(
		root,
		head,
		ignoredTestPaths(inputs, decodeGitPaths(ignored)),
	);
	// No checkout file is named ".". This entry forces a full suite if the
	// baseline predates ignored-input tracking or the declarations changed.
	if (files && inputs.globs.length) files["."] = JSON.stringify(config.paths);
	return files;
}

function fingerprint(
	cwd: string,
	command: string,
	inputs?: TestInputs,
	excluded: string[] = [],
): string | undefined {
	const paths = [
		"--",
		".",
		":(exclude).trume",
		...installPathspecs,
		...excluded.map((path) => `:(exclude,literal)${path}`),
	];
	try {
		const status = gitOutput(cwd, [
			"status",
			"--porcelain=v1",
			"-uall",
			"-z",
			...paths,
		]);
		if (!status) return undefined;
		// A different clean checkout also has an empty status.
		const index = gitOutput(cwd, ["ls-files", "--stage", "-z", ...paths]);
		const untracked = gitOutput(cwd, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			...paths,
		]);
		const ignored = listIgnoredTestInputs(cwd, inputs);
		if (!index || !untracked || !ignored) return undefined;
		const hash = createHash("sha256");
		const add = (data: Buffer) => hash.update(`${data.length}:`).update(data);
		add(Buffer.from(command));
		add(status);
		add(index);
		add(untracked);
		// Hash each changed file itself: a full diff can outgrow Git's output
		// buffer, and a dirty submodule's status stays the same between edits.
		// Porcelain paths are relative to the repository root, ls-files to cwd.
		const top = gitOutput(cwd, ["rev-parse", "--show-toplevel"])
			?.toString("utf8")
			.trim();
		if (!top) return undefined;
		const changed = new Map<string, string>();
		const entries = decodeGitPaths(status).split("\0");
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i] ?? "";
			if (!entry) continue;
			// A rename or copy names its source in the next entry.
			if (/^[RC]/.test(entry)) i++;
			if (!entry.startsWith("??"))
				changed.set(entry.slice(3), join(top, entry.slice(3)));
		}
		const files = [
			...changed,
			...decodeGitPaths(untracked)
				.split("\0")
				.filter(Boolean)
				.map((name) => [name, join(cwd, name)] as const),
			...ignoredTestPaths(inputs, decodeGitPaths(ignored)).map(
				(name) => [name, join(cwd, name)] as const,
			),
		];
		for (const [filename, path] of files.filter(
			([name]) => !isExcluded(name, excluded),
		)) {
			add(Buffer.from(filename));
			const entry = lstatSync(path, { throwIfNoEntry: false });
			if (!entry) {
				if (!changed.has(filename)) return undefined;
				add(Buffer.from("deleted"));
				continue;
			}
			// A symlink counts by where it points, as Git records it.
			if (entry.isSymbolicLink())
				add(Buffer.from(`link:${readlinkSync(path)}`));
			else if (entry.isFile()) {
				add(Buffer.from(entry.mode & 0o111 ? "x" : "-"));
				add(readFileSync(path));
			} else {
				// A submodule, or an untracked repository inside this one.
				const nested = entry.isDirectory() && fingerprint(path, "");
				if (!nested) return undefined;
				add(Buffer.from(nested));
			}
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

export type SuiteResult = TestResult & {
	repoResults?: ReadonlyMap<string, TestResult>;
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

// One budget for the repos or packages a Stop runs one after another, so
// together they stay within the configured timeout instead of N times it.
function sharedTimeout(timeout: number) {
	const end = Date.now() + timeout * 1_000;
	return (command: string, cwd: string): Promise<TestResult> => {
		const left = Math.ceil((end - Date.now()) / 1_000);
		return left > 0
			? runTest(command, cwd, left)
			: Promise.resolve({
					output: "",
					problem: `could not verify (timed out after ${timeout}s)`,
				});
	};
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
			clearTimeout(drain);
			resolve(result);
		};
		let drain: ReturnType<typeof setTimeout> | undefined;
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
		// Keep the latest output: runners report failures at the end.
		const collect = (data: Buffer) => {
			chunks.push(data);
			size += data.length;
			while (
				chunks.length > 1 &&
				size - (chunks[0]?.length ?? 0) >= maxCapturedOutput
			)
				size -= chunks.shift()?.length ?? 0;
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
		const complete = (status: number | null) => {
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
		};
		child.on("close", complete);
		// A background process the command left behind can hold the pipes open.
		// The command itself is done: read what is left, then stop listening.
		child.on("exit", (status) => {
			if (settled) return;
			clearTimeout(timer);
			drain = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				complete(status);
			}, 1_000);
		});
	});
}
