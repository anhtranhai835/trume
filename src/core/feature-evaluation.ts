import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requireBaseline } from "./baseline.ts";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import { gitOutput } from "./git.ts";
import { sha256 } from "./hash.ts";
import {
	baselineDocument,
	inputBacklog,
	inputSources,
	markBacklogClosed,
	markBacklogOpen,
	markBaselineBacklogOpen,
} from "./inputs.ts";
import { installPathspecs } from "./install-paths.ts";
import { stagePath } from "./layout.ts";
import { migrationUnits } from "./migration-baseline.ts";
import { parityEvidence } from "./migration-parity.ts";
import { decisionRows, sectionBodies, specReqs, tableCells } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos } from "./repos.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	type TaskState,
	writeAtomic,
} from "./state.ts";
import {
	featureTestReqs,
	snapshotTestFiles,
	testReqCounts,
	testRequirements,
	unknownTestRequirements,
	verifyLockedTestHashes,
} from "./test-lock.ts";
import { stableFullRun, testLabel } from "./test-runner.ts";

export function markBacklog(
	root: string,
	featureId: string,
	open = false,
): boolean {
	const mark = (path: string, update: typeof markBacklogOpen) => {
		const file = join(root, path);
		if (!existsSync(file)) return false;
		const before = readFileSync(file, "utf8");
		const after = update(before, featureId);
		if (after === before) return false;
		writeAtomic(file, after);
		return true;
	};
	mark(inputBacklog, open ? markBacklogOpen : markBacklogClosed);
	return open && mark(baselineDocument, markBaselineBacklogOpen);
}

export function cutoverEvidence(root: string, feature: Feature) {
	const units = feature.migrationUnits ?? [];
	const proof = parityEvidence(root, feature, units);
	if (proof.legacyVersion !== feature.legacyVersion)
		proof.problems.push(
			"restore the legacy observations recorded before implementation and put target results in the target fields",
		);
	try {
		requireBaseline(root, feature.id);
		if (
			JSON.stringify([...units].sort()) !==
			JSON.stringify(migrationUnits(root, feature.id).sort())
		)
			proof.problems.push(
				"the current unit map differs from the units assigned to this feature",
			);
	} catch (error) {
		proof.problems.push(error instanceof Error ? error.message : String(error));
	}
	return {
		...proof,
		version: sha256(
			JSON.stringify([
				feature.id,
				proof.version,
				readDoc(root, feature, "spec"),
				readState(stateFilePath(root)).baselineApproval,
				targetSource(root),
			]),
		),
	};
}

export type Evaluation = {
	problems: string[];
	test: string | undefined;
	exitCode: number | undefined;
	requirements: Map<string, string[]>;
};

export function featureMentionedReqs(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
	active?: TaskState,
) {
	const scoped = featureTestReqs(
		feature,
		active?.phase === "done" ? active : undefined,
		...(feature.tasks ?? []).map((task) => task.blockedTask),
	);
	const files = Object.keys(
		scoped ??
			snapshotTestFiles(projectRoot, config.paths.tests, config.paths.ignore),
	);
	const mentioned = testRequirements(
		Object.entries(testReqCounts(projectRoot, files)).map(([file, counts]) => [
			file,
			scoped
				? (scoped[file] ?? []).filter((id) => Object.hasOwn(counts, id))
				: Object.keys(counts),
		]),
	);
	return { scoped, mentioned };
}

// Run the full suite, then check both directions of traceability within the feature.
export async function evaluationProblems(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
): Promise<Evaluation> {
	const problems: string[] = [];
	let exitCode: number | undefined;
	const test = testLabel(projectRoot, config);
	if (test === undefined) {
		problems.push("trume/project.yaml has no commands.test");
	} else {
		const result = await stableFullRun(projectRoot, config);
		exitCode = result.exitCode;
		if (!result.passed) problems.push(`test command fails (${test})`);
		else if (!result.stable)
			problems.push(
				"files kept changing while the tests ran (or the code is not in a git checkout), so no green run covers the current code",
			);
	}
	const spec = readDoc(projectRoot, feature, "spec");
	if (feature.approvals?.spec && !specStillApproved(projectRoot, feature, spec))
		problems.push(
			`${stagePath(feature, "spec")} or its supporting documents have changed since approval. Restore the approved versions or have the independent reviewer review the current versions, then run trume approve spec after a pass`,
		);
	const reqs = specReqs(spec);
	const { scoped, mentioned } = featureMentionedReqs(
		projectRoot,
		feature,
		config,
		readState(stateFilePath(projectRoot)).task,
	);
	const scope = scoped ? "this feature's tests" : "any test";
	const requirements = new Map<string, string[]>();
	for (const id of reqs) {
		const tests = mentioned.get(id) ?? [];
		requirements.set(id, tests);
		if (!tests.length) problems.push(`${id} is not mentioned by ${scope}`);
	}
	if (scoped) problems.push(...unknownTestRequirements(mentioned, reqs));
	for (const task of feature.tasks ?? []) {
		if (!task.blockedTask) continue;
		const changed = verifyLockedTestHashes(
			projectRoot,
			task.blockedTask.lockedTests,
		);
		if (changed.length)
			problems.push(`Locked tests changed: ${changed.join(", ")}`);
	}
	return { problems, test, exitCode, requirements };
}

export const awaitingCutover = "Awaiting user approval";

export function writeEvaluation(
	projectRoot: string,
	feature: Feature,
	{ problems, test, exitCode, requirements }: Evaluation,
	cutoverStatus?: string,
) {
	const spec = readDoc(projectRoot, feature, "spec");
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	mkdirSync(dirname(file), { recursive: true });
	const previous = existsSync(file) ? readFileSync(file, "utf8") : "";
	const prior = sectionBodies(previous);
	const built =
		prior.get("What Was Built") ||
		sectionBodies(spec).get("Goal") ||
		feature.name;
	const delivery =
		prior.get("Delivery") ||
		"| Repository | Commit | Branch | PR | CI |\n| --- | --- | --- | --- | --- |";
	const assumptions = decisionRows(spec).filter((row) => row[5] === "assumed");
	const sources = inputSources(projectRoot, feature.id);
	const sourceLine = ([id, file, heading, target, why]: string[]) =>
		"- " +
		id +
		" " +
		file +
		" §" +
		heading +
		(target === feature.id ? "" : ` (${target}${why ? ` — ${why}` : ""})`);
	const report = [
		"---",
		"template: feature/evaluation",
		`feature: ${feature.id}`,
		`date: ${new Date().toISOString().slice(0, 10)}`,
		// A fresh clone treats "pass" as closed. Only closure publishes it.
		`verdict: ${problems.length ? "fail" : cutoverStatus === awaitingCutover ? "cutover pending" : "delivery pending"}`,
		"---",
		"",
		`# ${feature.id} — Evaluation`,
		"",
		"## What Was Built",
		built,
		"",
		"## Tests",
		`- Command: ${test ?? "(missing)"}`,
		`- Exit code: ${exitCode ?? "(unavailable)"}`,
		"",
		"## Assumptions To Check",
		...(assumptions.length
			? assumptions.map(
					(row) => `- ${row[0]} ${row[1]} — ${row[2]} (${row[4]})`,
				)
			: ["None."]),
		"",
		"## Input Sections Used",
		...(sources.used.length ? sources.used.map(sourceLine) : ["None."]),
		"",
		"## Input Sections Skipped",
		...(sources.skipped.length ? sources.skipped.map(sourceLine) : ["None."]),
		"",
		"## Delivery",
		delivery,
		"",
		"## Requirements",
		"",
		"| REQ | Tests |",
		"| --- | --- |",
		...[...requirements].map(([id, files]) => {
			const tests = files
				.map((file) => file.replaceAll("|", "\\|").replace(/[\r\n]/g, " "))
				.join(", ");
			return `| ${id} | ${tests || "—"} |`;
		}),
		"",
		"## Problems",
		...(problems.length ? problems.map((p) => `- ${p}`) : ["None."]),
		...(cutoverStatus
			? [
					"",
					"## Migration cutover",
					"",
					`Units: ${feature.migrationUnits?.join(", ")}`,
					`Decision: ${cutoverStatus}.`,
				]
			: []),
		"",
	].join("\n");
	if (report !== previous) writeAtomic(file, report);
	return report;
}

// Workspace repos the feature changed: uncommitted code, recorded with
// changes (no base), or whose feature branch moved past its starting commit.
export function shippedRepos(
	root: string,
	config: ProjectConfig,
	feature: Feature,
): string[] {
	return projectRepos(root, config)
		.filter((repo) => {
			// Uncommitted work still has to be committed and shipped.
			if (gitOutput(repo.dir, codeStatus)?.length) return true;
			const recorded = feature.repos?.[repo.key];
			if (!recorded) return false;
			return (
				!recorded.base ||
				gitOutput(repo.dir, ["rev-parse", recorded.branch])
					?.toString("utf8")
					.trim() !== recorded.base
			);
		})
		.map((repo) => repo.key);
}

// The code a Delivery row vouches for, without trume's own files (this
// report, the runtime folder, installed assets).
const codePaths = [
	"--",
	".",
	":(exclude)trume",
	":(exclude).trume",
	...installPathspecs,
];

const codeStatus = ["status", "--porcelain", ...codePaths];

// What the user approves at cutover is the target code as it stands: a later
// edit to it needs a new decision. Contents, not commits, so committing the
// same code does not void it. ponytail: reads every code file per check.
function targetSource(root: string): string {
	const repos = projectRepos(root, readProjectConfig(root));
	return sha256(
		JSON.stringify(
			repos.map((repo) => {
				const listed = gitOutput(repo.dir, [
					"ls-files",
					"-z",
					"--cached",
					"--others",
					"--exclude-standard",
					...codePaths,
				]);
				const files = listed?.toString("utf8").split("\0").filter(Boolean);
				return [
					repo.key,
					(files ?? []).sort().map((file) => {
						try {
							return [file, sha256(readFileSync(join(repo.dir, file)))];
						} catch {
							return [file, "unreadable"];
						}
					}),
				];
			}),
		),
	);
}

// Each row's commit must hold the code in the checkout now: CI on an older
// commit, or a checkout with later edits, does not cover what closes.
export function staleDeliveryRows(
	root: string,
	config: ProjectConfig,
	report: string,
): string[] {
	const repos = projectRepos(root, config);
	const rows = (sectionBodies(report).get("Delivery") ?? "")
		.split(/\r?\n/)
		.map(tableCells)
		.slice(2);
	return rows.flatMap(([name = "", commit = ""]) => {
		const key = name.replaceAll("`", "");
		const repo = config.repos
			? repos.find((candidate) => candidate.key === key)
			: repos[0];
		if (!repo || !/^[0-9a-f]{7,64}$/i.test(commit)) return [];
		if (!gitOutput(repo.dir, ["rev-parse", "--git-dir"])) return [];
		const same =
			gitOutput(repo.dir, ["diff", "--quiet", commit, ...codePaths]) &&
			!gitOutput(repo.dir, [
				"ls-files",
				"--others",
				"--exclude-standard",
				...codePaths,
			])?.length;
		return same
			? []
			: [
					`Delivery commit ${commit} for ${key} does not hold the current code; commit and push every change, then record the commit CI passed on`,
				];
	});
}

// Workspace only: rows must name its repos, and each repo the feature
// changed (shipped) needs its own row.
export function evaluationReportProblems(
	report: string,
	workspace?: { repos: readonly string[]; shipped: readonly string[] },
): string[] {
	const sections = sectionBodies(report);
	const required = [
		"What Was Built",
		"Tests",
		"Assumptions To Check",
		"Input Sections Used",
		"Input Sections Skipped",
		"Delivery",
	];
	const problems = required
		.filter((section) => !sections.get(section))
		.map((section) => `Fill ## ${section}`);
	const tests = sections.get("Tests") ?? "";
	if (
		!/^- Command: (?!\(missing\))\S/m.test(tests) ||
		!/^- Exit code: 0$/m.test(tests)
	)
		problems.push("Tests needs the actual passing command and exit code");
	const rows = (sections.get("Delivery") ?? "").split(/\r?\n/).map(tableCells);
	const [header, separator, ...entries] = rows;
	if (
		header?.join("|") !== "Repository|Commit|Branch|PR|CI" ||
		separator?.length !== 5 ||
		!separator.every((value) => /^:?-+:?$/.test(value)) ||
		!entries.length ||
		entries.some(
			([repo, commit, branch, pr, ci]) =>
				!repo ||
				!commit ||
				!/^[0-9a-f]{7,64}$/i.test(commit) ||
				!branch ||
				!pr ||
				!/^https:\/\/[^\s/]+\/.+\/pull\/\d+$/.test(pr) ||
				!ci ||
				!/^(?:pass|passed|green|success)(?:\s|$)/i.test(ci),
		)
	)
		problems.push(
			"Delivery needs a Repository | Commit | Branch | PR | CI table with a row for each shipped repository",
		);
	if (!workspace) return problems;
	const listed = entries.map(([repo]) => repo?.replaceAll("`", "") ?? "");
	const unknown = listed.filter((repo) => !workspace.repos.includes(repo));
	if (unknown.length)
		problems.push(
			`Delivery names ${unknown.join(", ")}, which is not a workspace repo (${workspace.repos.join(", ")})`,
		);
	const missing = workspace.shipped.filter((repo) => !listed.includes(repo));
	if (missing.length)
		problems.push(`Delivery has no row for ${missing.join(", ")}`);
	return problems;
}
