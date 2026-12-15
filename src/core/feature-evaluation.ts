import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requireBaseline } from "./baseline.ts";
import { deliveryRepository, pullRequestProof } from "./delivery.ts";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import { gitOutput, parseRemoteUrl } from "./git.ts";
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
import {
	decisionRows,
	planTestCases,
	sectionBodies,
	specReqs,
	tableCells,
} from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos, repoOf } from "./repos.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	type TaskState,
	writeAtomic,
} from "./state.ts";
import {
	featureTestEvidence,
	rootTestProblem,
	snapshotTestFiles,
	testCaseCounts,
	testReqCounts,
	testRequirements,
	testRunnerProblem,
	unknownTestRequirements,
	verifyLockedTestHashes,
} from "./test-lock.ts";
import { stableFullRun, testConfiguration, testLabel } from "./test-runner.ts";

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
	const config = readProjectConfig(root);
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
				targetSource(root, config),
				testConfiguration(config),
			]),
		),
	};
}

export function cutoverApprovalVersion(
	version: string,
	report: string,
): string {
	return sha256(
		JSON.stringify([version, sectionBodies(report).get("Delivery")]),
	);
}

export type Evaluation = {
	problems: string[];
	test: string | undefined;
	exitCode: number | undefined;
	requirements: Map<string, string[]>;
	fingerprint?: string;
};

export function featureMentionedReqs(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
	active?: TaskState,
	requirements?: readonly string[],
) {
	const { testReqs: scoped, testCases } = featureTestEvidence(
		projectRoot,
		feature,
		active?.phase === "done" ? active : undefined,
		...(feature.tasks ?? []).map((task) => task.blockedTask),
	);
	const files = Object.keys(
		snapshotTestFiles(projectRoot, config.paths.tests, config.paths.ignore),
	).filter((file) => {
		if (!scoped) return true;
		if (Object.hasOwn(scoped, file)) return scoped[file]?.length;
		return (
			feature.layeredPlan &&
			feature.phase === "evaluate" &&
			feature.testPathsRecorded
		);
	});
	const reqs = testReqCounts(projectRoot, files);
	const evidence = feature.layeredPlan
		? testCaseEvidence(projectRoot, feature, files, reqs, testCases)
		: undefined;
	const byFile = new Map<string, string[]>();
	const runnerProblems: string[] = [];
	const relevant = scoped
		? undefined
		: new Set(requirements ?? specReqs(readDoc(projectRoot, feature, "spec")));
	for (const file of files) {
		const ids = new Set(Object.keys(reqs[file] ?? {}));
		for (const req of evidence?.byFile.get(file) ?? []) ids.add(req);
		const owned =
			scoped && Object.hasOwn(scoped, file) ? scoped[file] : undefined;
		const covered = owned ? owned.filter((id) => ids.has(id)) : [...ids];
		const problem =
			covered.length && testRunnerProblem(projectRoot, config, file);
		if (problem) {
			if (!relevant || covered.some((id) => relevant.has(id)))
				runnerProblems.push(problem);
			continue;
		}
		byFile.set(file, covered);
	}
	return {
		scoped,
		mentioned: testRequirements(byFile),
		evidence,
		runnerProblems,
	};
}

export function testCaseEvidence(
	projectRoot: string,
	feature: Feature,
	files: string[],
	explicit: ReturnType<typeof testReqCounts>,
	recorded: Feature["testCases"],
	scope?: { task: TaskState; tests: string[] },
) {
	const taskIds = scope?.tests;
	const approvedIds = new Set(
		taskIds ?? feature.tasks?.flatMap(({ tests }) => tests ?? []),
	);
	const cases = planTestCases(readDoc(projectRoot, feature, "plan")).filter(
		({ id }) => !taskIds || approvedIds.has(id),
	);
	const owners = new Map(cases.map(({ id, req }) => [id, req]));
	const casesByFile = testCaseCounts(projectRoot, files);
	const byFile = new Map<string, string[]>();
	for (const [file, counts] of Object.entries(casesByFile)) {
		// TEST can claim only an increase over its baseline or a case already
		// owned here. EVALUATE also accepts repair files and legacy records.
		const owned = recorded?.[file];
		// Older tasks recorded only file hashes. For them, only a new file
		// can prove a new marker.
		const baseline = scope?.task.baseTestCases;
		const unknown =
			scope && !baseline && Object.hasOwn(scope.task.baseTestSnapshots, file);
		for (const [id, count] of Object.entries(counts)) {
			const eligible = taskIds
				? approvedIds.has(id) &&
					(owned?.includes(id) ||
						(!unknown && count > (baseline?.[file]?.[id] ?? 0)))
				: !owned || owned.includes(id);
			if (!eligible) delete counts[id];
		}
		// Infer ownership only for files without explicit REQ markers.
		if (Object.hasOwn(explicit, file)) continue;
		const reqs = new Set<string>();
		for (const id of Object.keys(counts)) {
			const req = owners.get(id);
			if (req) reqs.add(req);
		}
		if (reqs.size) byFile.set(file, [...reqs]);
	}
	return { cases, casesByFile, byFile, approvedIds, owners };
}

export function testCaseProblems(
	{
		cases,
		casesByFile,
		approvedIds,
		owners,
	}: ReturnType<typeof testCaseEvidence>,
	requirements: ReadonlyMap<string, readonly string[]>,
): string[] {
	if (!cases.length) return ["The plan has no test cases to evaluate"];
	const missing = [...approvedIds]
		.filter((id) => !owners.has(id))
		.map((id) => `${id} is missing from Test Plan`);
	return [
		...missing,
		...cases.flatMap(({ id, req }) =>
			requirements
				.get(req)
				?.some((file) => Object.hasOwn(casesByFile[file] ?? {}, id))
				? []
				: [`${id} is not mentioned by this feature's locked tests for ${req}`],
		),
	];
}

// Run the full suite, then check both directions of traceability within the feature.
export async function evaluationProblems(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
): Promise<Evaluation> {
	const problems: string[] = [];
	let exitCode: number | undefined;
	let test = testLabel(projectRoot, config);
	let fingerprint: string | undefined;
	if (test === undefined) {
		problems.push("trume/project.yaml has no commands.test");
	} else {
		const result = await stableFullRun(
			projectRoot,
			stagePath(feature, "evaluation"),
		);
		test = result.label;
		exitCode = result.exitCode;
		fingerprint = result.fingerprint;
		config = readProjectConfig(projectRoot);
		if (!result.passed) problems.push(`test command fails (${test})`);
		else if (!result.stable)
			problems.push(
				"files kept changing while the tests ran (or the code is not in a git checkout), so no green run covers the current code",
			);
		else if (feature.migrationUnits) {
			const { parityTests } = parityEvidence(
				projectRoot,
				feature,
				feature.migrationUnits,
			);
			for (const file of parityTests) {
				const key = repoOf(projectRoot, config, file).repo?.key ?? "";
				if (result.repoResults && !key) {
					problems.push(rootTestProblem(file));
					continue;
				}
				const output = result.repoResults
					? (result.repoResults.get(key)?.output ?? "")
					: result.output;
				const marker = `TRUME_PARITY_PASS ${file}`;
				if (
					!output
						.split(/\r?\n/)
						.some((line) => line === marker || line === `# ${marker}`)
				)
					problems.push(`parity test did not run: ${file}`);
			}
		}
	}
	const spec = readDoc(projectRoot, feature, "spec");
	if (feature.approvals?.spec && !specStillApproved(projectRoot, feature, spec))
		problems.push(
			`${stagePath(feature, "spec")} or its supporting documents have changed since approval. Restore the approved versions or have the independent reviewer review the current versions, then run trume approve spec after a pass`,
		);
	const reqs = specReqs(spec);
	const { scoped, mentioned, evidence, runnerProblems } = featureMentionedReqs(
		projectRoot,
		feature,
		config,
		readState(stateFilePath(projectRoot)).task,
		reqs,
	);
	problems.push(...runnerProblems);
	const scope = scoped ? "this feature's tests" : "any test";
	const requirements = new Map<string, string[]>();
	for (const id of reqs) {
		const tests = mentioned.get(id) ?? [];
		requirements.set(id, tests);
		if (!tests.length) problems.push(`${id} is not mentioned by ${scope}`);
	}
	if (scoped) problems.push(...unknownTestRequirements(mentioned, reqs));
	if (evidence)
		problems.push(
			...testCaseProblems(evidence, scoped ? requirements : new Map()),
		);
	for (const task of feature.tasks ?? []) {
		if (!task.blockedTask) continue;
		const changed = verifyLockedTestHashes(
			projectRoot,
			task.blockedTask.lockedTests,
		);
		if (changed.length)
			problems.push(`Locked tests changed: ${changed.join(", ")}`);
	}
	return { problems, test, exitCode, requirements, fingerprint };
}

export const awaitingCutover = "Awaiting user approval";

export function readEvaluation(root: string, feature: Feature): string {
	const file = join(root, stagePath(feature, "evaluation"));
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function writeEvaluation(
	projectRoot: string,
	feature: Feature,
	{ problems, test, exitCode, requirements }: Evaluation,
	cutoverStatus?: string,
) {
	const spec = readDoc(projectRoot, feature, "spec");
	const file = join(projectRoot, stagePath(feature, "evaluation"));
	mkdirSync(dirname(file), { recursive: true });
	const previous = readEvaluation(projectRoot, feature);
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
function targetSource(root: string, config: ProjectConfig): string {
	const repos = projectRepos(root, config);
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
				const index = gitOutput(repo.dir, [
					"ls-files",
					"--stage",
					"-z",
					...codePaths,
				]);
				const modes = new Map(
					index
						?.toString("utf8")
						.split("\0")
						.filter(Boolean)
						.map((entry) => [
							entry.slice(entry.indexOf("\t") + 1),
							entry.slice(0, 6),
						]),
				);
				return [
					repo.key,
					(files ?? []).sort().map((file) => {
						try {
							const path = join(repo.dir, file);
							return [
								file,
								modes.get(file),
								lstatSync(path).mode & 0o111,
								sha256(readFileSync(path)),
							];
						} catch {
							return [file, "unreadable"];
						}
					}),
				];
			}),
		),
	);
}

function deliveryRows(section = "") {
	return section.replaceAll("`", "").split(/\r?\n/).map(tableCells);
}

// Each row's commit must hold the code in the checkout now: CI on an older
// commit, or a checkout with later edits, does not cover what closes.
export function staleDeliveryRows(
	root: string,
	config: ProjectConfig,
	report: string,
): string[] {
	const repos = projectRepos(root, config);
	const rows = deliveryRows(sectionBodies(report).get("Delivery")).slice(2);
	return rows.flatMap(([key = "", commit = "", branch, pr]) => {
		const repo = config.repos
			? repos.find((candidate) => candidate.key === key)
			: repos[0];
		if (!repo || !/^[0-9a-f]{7,64}$/i.test(commit)) return [];
		if (!gitOutput(repo.dir, ["rev-parse", "--git-dir"])) return [];
		const resolved = gitOutput(repo.dir, [
			"rev-parse",
			"--verify",
			`${commit}^{commit}`,
		]);
		const same =
			resolved &&
			gitOutput(repo.dir, ["diff", "--quiet", commit, ...codePaths]) &&
			!gitOutput(repo.dir, [
				"ls-files",
				"--others",
				"--exclude-standard",
				...codePaths,
			])?.length;
		if (!same)
			return [
				`Delivery commit ${commit} for ${key} does not hold the current code; commit and push every change, then record the commit CI passed on`,
			];
		if (!branch || !pr) return [];
		const url = parseRemoteUrl(pr);
		if (url?.protocol !== "https:") return [];
		const pull = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/|$)/.exec(
			url.pathname,
		);
		if (!pull) return [];
		const prRepo = `${url.host}/${pull[1]}`;
		if (
			prRepo.toLowerCase() !==
			deliveryRepository(repo.dir, config.repos?.[key]?.remote)
		)
			return [
				`Delivery pull request for ${key} must belong to its GitHub repository`,
			];
		const proof = pullRequestProof(
			repo.dir,
			`https://${prRepo}/pull/${pull[2]}`,
		);
		if (proof === undefined)
			return [
				`gh could not verify the pull request for ${key}. Install gh if needed, authenticate with gh auth login, and retry when GitHub is reachable`,
			];
		const expected = `${resolved.toString("utf8").trim()}\t${branch}\ttrue`;
		return proof === expected
			? []
			: [
					`Delivery pull request for ${key} does not have verified green CI for commit ${commit} on ${branch}`,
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
	const rows = deliveryRows(sections.get("Delivery"));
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
				!/^https?:\/\/[^\s/]+\/\S+$/.test(pr) ||
				!ci ||
				!/^(?:pass|passed|green|success)(?:\s|$)/i.test(ci),
		)
	)
		problems.push(
			"Delivery needs a Repository | Commit | Branch | PR | CI table with a row for each shipped repository",
		);
	if (!workspace) return problems;
	const listed = entries.map(([repo]) => repo ?? "");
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
