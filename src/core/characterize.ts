import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitOutput } from "./git.ts";
import { matchesAnyGlob, plannedFile } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { isInstallAsset } from "./install-paths.ts";
import type { ProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { projectRepos, type Repo, repoOf } from "./repos.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	type TaskState,
	updateState,
} from "./state.ts";
import { snapshotTestFiles } from "./test-lock.ts";
import type { StopDecision } from "./workflow.ts";

export const inventoryFile = ".trume/inherited-files.json";
type Proofs = NonNullable<RuntimeState["characterized"]>;

export function isInheritedSource(
	file: string,
	config: ProjectConfig,
): boolean {
	return (
		!file.startsWith("trume/") &&
		!file.startsWith(".trume/") &&
		!file.startsWith(".claude/") &&
		!file.startsWith(".codex/") &&
		!file.startsWith(".cursor/") &&
		!file.startsWith(".agents/") &&
		!isInstallAsset(file) &&
		![".gitignore", "CLAUDE.md", "AGENTS.md", "DESIGN.md"].includes(file) &&
		!matchesAnyGlob(file, config.paths.tests) &&
		!matchesAnyGlob(file, config.paths.ignore) &&
		matchesAnyGlob(file, config.paths.source ?? ["**"])
	);
}

function fileContents(root: string, file: string): Buffer | undefined {
	const path = join(root, file);
	if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
	return readFileSync(path);
}

function fingerprint(root: string, file: string): string | undefined {
	const bytes = fileContents(root, file);
	return bytes && sha256(bytes);
}

function withLf(bytes: Buffer): string {
	return bytes.toString("latin1").replaceAll("\r\n", "\n");
}

function sameCheckout(
	owner: string | undefined,
	file: string,
	hash: string,
	target: Buffer,
): boolean {
	const source = owner && fileContents(owner, file);
	return Boolean(
		source && sha256(source) === hash && withLf(source) === withLf(target),
	);
}

// The Git blob as a checkout writes it: `./` resolves the path from
// `dir` (not the repo top), and --filters applies the same end-of-line and
// smudge conversion, so a restored CRLF checkout hashes the same.
// ponytail: an LF file on disk (written, never checked out, under autocrlf)
// keeps LF, judged by the edited file's own line endings; a file that mixes
// endings may still hash differently.
function gitFileFingerprint(
	dir: string,
	file: string,
	version: "HEAD" | "",
): string | undefined {
	let blob = gitOutput(dir, ["cat-file", "--filters", `${version}:./${file}`]);
	const current = blob && fileContents(dir, file);
	if (blob && current && !current.includes("\r\n"))
		blob = Buffer.from(withLf(blob), "latin1");
	return blob && sha256(blob);
}

// The inherited files and their hashes. A rerun (the user's `trume init`)
// takes files that are clean at HEAD as the new baseline, e.g. after a pull;
// a file with uncommitted edits keeps its old hash so the edit still counts.
export function renderInheritInventory(
	root: string,
	config: ProjectConfig,
): string {
	const checkouts = projectRepos(root, config).map((repo) => {
		const location = config.repos ? ` for repo ${repo.key}` : "";
		const checkoutError = () =>
			new Error(
				`Inherit requires an accessible Git checkout${location}. Initialize Git and track the existing source, then rerun trume init --mode inherit.`,
			);
		const tracked = gitOutput(repo.dir, ["ls-files", "-z", "--", "."]);
		// In a workspace, a folder inside another checkout is not itself a repo.
		if (
			!tracked ||
			(config.repos &&
				gitOutput(repo.dir, [
					"rev-parse",
					"--is-inside-work-tree",
					"--show-prefix",
				])
					?.toString("utf8")
					.trim() !== "true")
		)
			throw checkoutError();
		const diff = gitOutput(repo.dir, [
			"diff",
			"HEAD",
			// ls-files above lists paths relative to this folder; so must diff.
			"--relative",
			"--name-only",
			"--no-renames",
			"-z",
		]);
		// A staged-only checkout has no HEAD. Other diff failures must leave the inventory intact.
		if (!diff) {
			const status = gitOutput(repo.dir, [
				"status",
				"--porcelain=v2",
				"--branch",
				"--untracked-files=no",
			]);
			if (
				!/^# branch\.oid \(initial\)\r?\n/.test(status?.toString("utf8") ?? "")
			)
				throw checkoutError();
		}
		return {
			repo,
			tracked,
			unborn: !diff,
			dirty: new Set(diff?.toString("utf8").split("\0")),
		};
	});
	const previous = readInventory(root);
	const entries = new Map<string, string>();
	for (const { repo, tracked, dirty, unborn } of checkouts) {
		// A deletion that is only staged still leaves the file in HEAD: it stays
		// inherited until the deletion is committed.
		const listed = new Set(tracked.toString("utf8").split("\0"));
		for (const relative of new Set([...listed, ...dirty])) {
			if (!relative) continue;
			const file = `${repo.prefix}${relative}`;
			if (!isInheritedSource(file, config)) continue;
			// An edited file keeps its earlier baseline. A new staged file has
			// no version in HEAD, but the index still has its original bytes.
			const hash =
				unborn || dirty.has(relative)
					? (previous?.get(file) ??
						(unborn
							? undefined
							: gitFileFingerprint(repo.dir, relative, "HEAD")) ??
						(listed.has(relative)
							? gitFileFingerprint(repo.dir, relative, "")
							: undefined))
					: fingerprint(root, file);
			if (hash) entries.set(file, hash);
		}
	}
	if (!entries.size)
		throw new Error(
			"Git tracks no existing source files. Run git add on the existing source (paths.source), then rerun trume init --mode inherit.",
		);
	return `${JSON.stringify(Object.fromEntries(entries))}\n`;
}

// A rerun took a new baseline for some files (a pull changed them) or no
// longer lists them (removed): their proofs ran on the old code, so they must
// run again before an edit, also for new code at the same path.
export function forgetRebaselinedProofs(root: string, next: string): void {
	if (!existsSync(stateFilePath(root))) return;
	const before = readInventory(root);
	if (!before) return;
	const after = JSON.parse(next) as Record<string, string>;
	const changed = [...before].flatMap(([file, hash]) =>
		after[file] !== hash ? [file] : [],
	);
	if (!changed.length) return;
	updateState(stateFilePath(root), (state) => {
		for (const file of changed) delete state.characterized?.[file];
	});
}

function readInventory(root: string): Map<string, string> | undefined {
	const path = join(root, inventoryFile);
	if (!existsSync(path)) return undefined;
	const entries = Object.entries(
		JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
	);
	const files = new Map<string, string>();
	for (const [file, hash] of entries) {
		if (
			typeof hash !== "string" ||
			!/^[a-f0-9]{64}$/.test(hash) ||
			!file ||
			file.startsWith("/") ||
			file.includes("\\") ||
			// A drive path, not a name like report:v2.ts that Linux allows.
			/^[a-z]:/i.test(file) ||
			file.split("/").includes("..")
		) {
			throw new Error("The Inherit file inventory is invalid.");
		}
		files.set(file, hash);
	}
	return files;
}

const markerPattern =
	/^\s*(?:\/\/|#|--|;)\s*trume-characterizes:\s*(.+?)\s*$/gm;

const pathKey = (path: string) =>
	process.platform === "win32" ? path.toLowerCase() : path;

function inventoryPaths(files: Map<string, string>) {
	return new Map([...files.keys()].map((path) => [pathKey(path), path]));
}

function characterizedFiles(content: string): Set<string> {
	const files = new Set<string>();
	for (const [, file] of content.matchAll(markerPattern)) {
		if (!file) continue;
		const path = file
			.replace(/^`|`$/g, "")
			.replaceAll("\\", "/")
			.replace(/^\.\//, "");
		files.add(pathKey(path));
	}
	return files;
}

// A proof holds while each linked test is the verified version, or the
// version the current task locked: a requirement test added to the same file
// in TEST must not undo the characterization (it fails until CODE, so the
// file could never be verified again).
function proofStillValid(
	root: string,
	proofs: Proofs,
	file: string,
	task?: TaskState,
): boolean {
	return (
		Object.hasOwn(proofs, file) &&
		Object.entries(proofs[file] ?? {}).every(([test, hash]) => {
			const now = fingerprint(root, test);
			if (now === hash) return true;
			if (!now || !task) return false;
			const fromTest =
				task.phase === "test" &&
				(task.baseTestSnapshots[test] === hash ||
					task.characterizationSnapshots?.[test] === hash);
			return (
				(fromTest || task.lockedTests[test] === now) &&
				characterizedFiles(readFileSync(join(root, test), "utf8")).has(
					pathKey(file),
				)
			);
		})
	);
}

function currentProofs(state: RuntimeState): Proofs {
	return {
		...(state.parent &&
			readState(stateFilePath(state.parent.root)).characterized),
		...state.characterized,
	};
}

function advanceValidProofs(
	root: string,
	state: RuntimeState,
	task: TaskState | undefined,
	nextHashes: Record<string, string>,
): Proofs {
	const refreshed: Proofs = {};
	for (const [file, linked] of Object.entries(currentProofs(state))) {
		if (!proofStillValid(root, { [file]: linked }, file, task)) continue;
		const updated = Object.entries(linked).map(
			([test, hash]) => [test, nextHashes[test] ?? hash] as const,
		);
		if (updated.some(([test, hash]) => linked[test] !== hash))
			refreshed[file] = Object.fromEntries(updated);
	}
	return refreshed;
}

// Advance an existing proof only after the full suite passed with the locked
// requirement tests. A new task can then use the updated test without locks.
export function refreshCharacterizationProofs(
	root: string,
	state: RuntimeState,
	task: TaskState,
): void {
	const refreshed = advanceValidProofs(root, state, task, task.lockedTests);
	if (!Object.keys(refreshed).length) return;
	state.characterized = { ...state.characterized, ...refreshed };
	task.characterizationSnapshots = {
		...task.characterizationSnapshots,
		...Object.assign({}, ...Object.values(refreshed)),
	};
}

export function carryCharacterizationProofs(
	root: string,
	state: RuntimeState,
	proofs: RuntimeState["characterized"],
	sourceRoot?: string,
): void {
	for (const [file, linked] of Object.entries(proofs ?? {})) {
		const carried = new Map<string, string>();
		const valid = Object.entries(linked).every(([test, hash]) => {
			const target = fileContents(root, test);
			if (!target) return false;
			const targetHash = sha256(target);
			if (targetHash !== hash && !sameCheckout(sourceRoot, test, hash, target))
				return false;
			carried.set(test, targetHash);
			return true;
		});
		state.characterized ??= {};
		if (!valid) {
			// Two tasks added to one test file. The old proof opens nothing, but it
			// lets Stop rerun the test on the committed source.
			state.characterized[file] ??= linked;
			continue;
		}
		state.characterized[file] = Object.fromEntries(carried);
	}
}

export function characterizationGuard(
	root: string,
	config: ProjectConfig,
	state: RuntimeState,
): (file: string) => boolean {
	const owner = state.parent?.root ?? root;
	let paths: Map<string, string> | undefined;
	let proofs: Proofs | undefined;
	return (file) => {
		if (file.startsWith("trume/") || file.startsWith(".trume/")) return false;
		if (!proofs) {
			const files = readInventory(owner);
			paths = files && inventoryPaths(files);
			proofs = currentProofs(state);
		}
		if (!paths) return isInheritedSource(file, config);
		const target = pathKey(file);
		const exact = paths.get(target);
		if (exact)
			return (
				isInheritedSource(exact, config) &&
				!proofStillValid(root, proofs, exact, state.task)
			);
		for (const [legacy, path] of paths) {
			if (
				legacy.startsWith(`${target}/`) &&
				isInheritedSource(path, config) &&
				!proofStillValid(root, proofs, path, state.task)
			)
				return true;
		}
		return false;
	};
}

type RunResult = { passed?: boolean; problem?: string; output: string };
type TestRunner = (
	command: string,
	root: string,
	timeout: number,
	env: Record<string, string>,
) => Promise<RunResult>;

export async function characterizationStop(
	root: string,
	config: ProjectConfig,
	run: TestRunner,
): Promise<StopDecision | undefined> {
	const state = readState(stateFilePath(root));
	if (
		state.feature?.route === "feature" &&
		!["implement", "evaluate", "closed"].includes(state.feature.phase)
	)
		return undefined;
	const owner = state.parent?.root ?? root;
	const files = readInventory(owner);
	if (!files) return undefined;
	const proofs = currentProofs(state);
	const uncovered = new Map(
		[...files].filter(
			([file]) =>
				isInheritedSource(file, config) &&
				!proofStillValid(root, proofs, file, state.task),
		),
	);
	if (!uncovered.size) return undefined;
	const current = new Map<string, string | undefined>();
	for (const [file, original] of uncovered) {
		const bytes = fileContents(root, file);
		const hash = bytes && sha256(bytes);
		current.set(file, hash);
		// Keep the child's exact bytes for the post-run stability check.
		if (
			owner !== root &&
			bytes &&
			hash &&
			hash !== original &&
			sameCheckout(owner, file, original, bytes)
		)
			uncovered.set(file, hash);
	}
	// A file with historical proof may have legitimately evolved. Recheck an
	// edited test against the committed version before another source edit.
	const evolved = new Map<string, { repo: Repo; paths: string[] }>();
	for (const [file, original] of uncovered) {
		if (!Object.hasOwn(proofs, file) || current.get(file) === original)
			continue;
		const { repo, path } = repoOf(root, config, file);
		if (!repo) continue;
		const group = evolved.get(repo.key) ?? { repo, paths: [] };
		group.paths.push(path);
		evolved.set(repo.key, group);
	}
	for (const { repo, paths } of evolved.values()) {
		const diff = gitOutput(repo.dir, [
			"--literal-pathspecs",
			"diff",
			"HEAD",
			"--relative",
			"--name-only",
			"--no-renames",
			"-z",
			"--",
			...paths,
		]);
		if (!diff) continue;
		const dirty = new Set(diff.toString("utf8").split("\0"));
		for (const path of paths) {
			const file = `${repo.prefix}${path}`;
			const hash = current.get(file);
			if (hash && !dirty.has(path)) uncovered.set(file, hash);
		}
	}
	const changed = [...uncovered.keys()].filter(
		(file) => current.get(file) !== uncovered.get(file),
	);
	const taskFiles = state.task?.files ?? [];
	const required =
		state.task?.phase === "test"
			? [...uncovered.keys()].filter((file) => plannedFile(file, taskFiles))
			: [];
	// A file first touched in CODE can still be characterized there.
	const canRun =
		!state.task ||
		state.task.phase === "test" ||
		state.task.phase === "code" ||
		state.task.phase === "done";
	const tests = canRun
		? snapshotTestFiles(root, config.paths.tests, config.paths.ignore)
		: {};
	const candidates = new Map<string, Record<string, string>>();
	const paths = inventoryPaths(uncovered);
	for (const [test, hash] of Object.entries(tests)) {
		const content = readFileSync(join(root, test), "utf8");
		for (const marker of characterizedFiles(content)) {
			const file = paths.get(marker);
			if (!file || current.get(file) !== uncovered.get(file)) continue;
			const linked = candidates.get(file) ?? {};
			Object.defineProperty(linked, test, {
				value: hash,
				enumerable: true,
				configurable: true,
			});
			candidates.set(file, linked);
		}
	}
	if (!candidates.size && !required.length && !changed.length) return undefined;
	const runs = [
		...new Set(
			[...candidates.values()].flatMap((linked) => Object.keys(linked)),
		),
	].map((test) => {
		const { repo, path } = repoOf(root, config, test);
		if (repo?.commands.characterize)
			return { test, command: repo.commands.characterize, dir: repo.dir, path };
		return {
			test,
			command: config.commands.characterize,
			dir: root,
			path: test,
		};
	});
	const hasRunnable = runs.some(({ command }) => command !== undefined);
	const version = sha256(
		JSON.stringify([
			runs,
			[...candidates],
			required,
			changed.map((file) => [file, current.get(file)]),
		]),
	);
	// The message shows once per version, but linked tests run again on every
	// stop: a failed run may have been the environment, not the test.
	const asked = state.characterizationAsked === version;
	const quiet = required.length ? ({ type: "allow" } as const) : undefined;
	if (asked && !hasRunnable) return quiet;
	const report = (reason: string): StopDecision | undefined => {
		if (asked) return quiet;
		updateState(stateFilePath(root), (latest) => {
			latest.characterizationAsked = version;
		});
		return { type: "continue", reason };
	};
	const proven = changed.filter((file) => Object.hasOwn(proofs, file));
	const unproven = changed.filter((file) => !Object.hasOwn(proofs, file));
	const warning = [
		changed.length &&
			` Inherited files changed without valid characterization evidence (${changed.join(", ")}). Ask the user to review those changes.`,
		proven.length &&
			` To edit ${proven.join(", ")} again, commit the change and stop to rerun its test.`,
		unproven.length &&
			` Tests of ${unproven.join(", ")} do not count until the change is accepted: restore the file, or commit it and run trume init --mode inherit in the turn the user accepts it, then stop.`,
	]
		.filter(Boolean)
		.join("");
	if (!candidates.size) {
		const reason = required.length
			? `trume: TEST — the inherited files in this task's Files need a passing characterization test (${required.join(", ")}).${warning}\nNext: Add a trume-characterizes comment in each test and run it on the existing behavior before the red requirement tests.`
			: `trume: CHARACTERIZE — inherited files changed without valid evidence.\nNext:${warning}`;
		return report(reason);
	}
	const missingCommand =
		"trume: CHARACTERIZE — no command can run the linked tests.\nNext: Ask the user to set commands.characterize in trume/project.yaml to a command with a {test} argument, for example node --test {test}, then stop again.";
	if (!hasRunnable) return report(`${missingCommand}${warning}`);
	const guidance = runs.some(({ command }) => command === undefined)
		? `\n${missingCommand}`
		: "";
	const argument =
		process.platform === "win32"
			? '"%TRUME_CHARACTERIZATION_TEST%"'
			: '"$TRUME_CHARACTERIZATION_TEST"';
	const passed = new Set<string>();
	const failures: string[] = [];
	// A partial pass belongs to one invocation and its covered source versions.
	const earlier = state.characterizationPasses ?? {};
	let remaining = 0;
	let progressed = false;
	const deadline = Date.now() + config.commands.timeout * 1000;
	for (const entry of runs) {
		const { test, command, dir, path } = entry;
		if (command === undefined) continue;
		const key = sha256(
			JSON.stringify([
				entry,
				tests[test],
				[...candidates]
					.filter(([, linked]) => Object.hasOwn(linked, test))
					.map(([file]) => [file, current.get(file)]),
			]),
		);
		// Passed on an earlier stop: the shared timeout moves on to the rest.
		if (earlier[test] === key) {
			passed.add(test);
			continue;
		}
		// Tenths of a second: 900 ms left still runs the next test.
		const budget = Math.ceil((deadline - Date.now()) / 100) / 10;
		if (budget <= 0) {
			remaining++;
			continue;
		}
		const invocation = command.replace(
			/(^|\s)\{test\}(?=\s|$)/g,
			`$1${argument}`,
		);
		const result = await run(invocation, dir, budget, {
			TRUME_CHARACTERIZATION_TEST: path,
		});
		if (result.passed) {
			progressed = true;
			passed.add(test);
			updateState(stateFilePath(root), (latest) => {
				latest.characterizationPasses = {
					...latest.characterizationPasses,
					[test]: key,
				};
			});
		} else
			failures.push(
				`${test}: ${result.problem ?? result.output.split(/\r?\n/).slice(-4).join("\n")}`,
			);
	}
	const verified = [...candidates].filter(
		([file, linked]) =>
			fingerprint(root, file) === uncovered.get(file) &&
			Object.entries(linked).every(
				([test, hash]) => passed.has(test) && fingerprint(root, test) === hash,
			),
	);
	const pending = remaining
		? `The shared timeout ended with ${remaining} linked ${remaining === 1 ? "test" : "tests"} still to run.`
		: undefined;
	const failureDetails = failures.slice(0, 3).join("\n");
	const pendingAction = failures.length
		? "Fix the failed linked tests and stop again."
		: "Stop again to run the remaining tests.";
	const pendingDetails = failureDetails ? `\n${failureDetails}` : "";
	if (!verified.length && pending && (progressed || !failures.length))
		return {
			type: "continue",
			reason: `trume: CHARACTERIZE — ${pending}${warning}\nNext: ${pendingAction}${pendingDetails}${guidance}`,
		};
	if (!verified.length)
		return report(
			`trume: CHARACTERIZE — characterization tests must pass on unchanged inherited code.${warning}${pending ? ` ${pending}` : ""}\nNext: Fix the linked tests and stop again.\n${failureDetails}${guidance}`,
		);
	const verifiedTests: Record<string, string> = Object.assign(
		{},
		...verified.map(([, linked]) => linked),
	);
	updateState(stateFilePath(root), (latest) => {
		latest.characterized = {
			...latest.characterized,
			...advanceValidProofs(root, latest, latest.task, verifiedTests),
			...Object.fromEntries(verified),
		};
		if (
			(latest.task?.phase === "test" || latest.task?.phase === "code") &&
			latest.task.id === state.task?.id
		)
			latest.task.characterizationSnapshots = {
				...latest.task.characterizationSnapshots,
				...verifiedTests,
			};
	});
	appendTaskAudit(owner, {
		action: "characterize",
		taskId: state.task?.id ?? "-",
		reason: "linked tests passed on the inherited source",
		targets: verified.map(([file]) => file),
	});
	return {
		type: "continue",
		reason: `trume: CHARACTERIZE — characterization verified for ${verified.map(([file]) => file).join(", ")}.${warning}${pending ? ` ${pending}` : ""}\nNext: ${pending ? pendingAction : state.task?.phase === "test" ? "Finish any remaining characterization before proceeding with the task's red tests." : "You can edit those files now."}${pending ? pendingDetails : ""}${guidance}`,
	};
}
