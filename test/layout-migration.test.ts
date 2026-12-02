import {
	afterEach,
	beforeEach,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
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
import { approveFeature, featureStop } from "../src/core/feature.ts";
import { initProject } from "../src/core/init.ts";
import { readState, stateFilePath } from "../src/core/state.ts";
import { runUpgradeCli } from "../src/core/upgrade.ts";

// The upgrade tests spawn git several times.
setDefaultTimeout(30_000);

let root: string;
const old = "trume/features/F001-login";
const design = "trume/04-design/F001-login";
const spec = "trume/03-specs/F001-login.md";
const options = {
	mode: "idea",
	language: "English",
	force: false,
	reuseConfig: true,
} as const;
const read = (path: string) => readFileSync(join(root, path), "utf8");
const state = () => readState(stateFilePath(root));
const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8" });

function write(path: string, text: string) {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
}

function legacyFeature() {
	const content =
		"## Goal\nLogin.\n\n## Requirements\n- REQ-1: Start a session.\n\n## Out of Scope\nNone.\n\n## Screens\nLogin form.\n";
	write(".gitignore", ".trume/\n");
	write(
		"trume/project.yaml",
		"schemaVersion: 1\ncommands:\n  test: node --test\n",
	);
	write("trume/architecture.md", "---\nstatus: done\n---\n# Architecture\n");
	write(`${old}/01-research.md`, "Cited findings.\n");
	write(`${old}/02-grill.md`, "User decisions.\n");
	write(`${old}/03-spec.md`, content);
	write(
		`${old}/04-design/grill-ui.md`,
		"## Answers\nMobile.\n## Directions\nThree layouts.\n",
	);
	write(
		`${old}/04-design/design.md`,
		"## Options\nThree options.\n## UI States\nShow errors.\n",
	);
	for (const option of ["a", "b", "c"])
		write(`${old}/04-design/option-${option}.html`, `<main>${option}</main>\n`);
	const hash = createHash("sha256").update(content).digest("hex");
	write(
		".trume/state.json",
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F001",
				name: "Login",
				route: "feature",
				phase: "design",
				dir: old,
				approvals: { spec: hash },
			},
		}),
	);
	// Capture the presented options before moving any files.
	expect(featureStop(root)).toMatchObject({
		reason: expect.stringContaining("three mockups"),
	});
	return hash;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-stage-layout-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("init creates and preserves the stage guides and input index", () => {
	initProject(root, options);
	for (const folder of [
		"00-inputs",
		"00-baseline",
		"01-research",
		"02-grill",
		"03-specs",
		"04-design",
		"05-plans",
		"06-implementation",
		"07-evaluation",
	]) {
		expect(read(`trume/${folder}/README.md`).trim().split("\n")).toHaveLength(
			4,
		);
	}
	const index = read("trume/00-inputs/INDEX.md");
	expect(index.split("\n").filter((line) => line.startsWith("|"))).toHaveLength(
		2,
	);
	expect(read("trume/architecture.md")).toContain("## Changelog");
	write("trume/00-inputs/brief.pdf", "user bytes");
	write(
		"trume/00-inputs/INDEX.md",
		`${index}| brief.pdf | abcdef012345 | Brief | p.1 |\n`,
	);
	initProject(root, { ...options, force: true });
	expect(read("trume/00-inputs/brief.pdf")).toBe("user bytes");
	expect(read("trume/00-inputs/INDEX.md")).toContain("abcdef012345");
});

test("init moves untracked files and resumes an existing Design choice", () => {
	const approved = legacyFeature();
	const before = read(".trume/state.json");
	const plan = initProject(root, { ...options, dryRun: true });
	expect(plan.moves).toContainEqual({
		from: `${old}/03-spec.md`,
		to: spec,
		tracked: false,
	});
	expect(read(".trume/state.json")).toBe(before);
	expect(existsSync(join(root, spec))).toBe(false);

	initProject(root, options);
	expect(existsSync(join(root, old))).toBe(false);
	expect(state().feature).toMatchObject({
		dir: "trume/06-implementation/F001-login",
		phase: "design",
		approvals: { spec: approved },
	});
	expect(read(`${design}/option-a.html`)).toContain("<main>a</main>");
	expect(approveFeature(root, ["F001", "design", "A"])).toContain(
		"picked design A",
	);
	featureStop(root);
	expect(state().feature?.phase).toBe("plan");
	expect(existsSync(join(root, "trume/05-plans/F001-login.md"))).toBe(true);
});

test("upgrade previews Git moves, refuses dirty tracked files and preserves history", () => {
	legacyFeature();
	git("init", "-q");
	git("config", "core.autocrlf", "false");
	git("add", ".");
	const commit = (...args: string[]) =>
		git(
			"-c",
			"user.name=trume test",
			"-c",
			"user.email=trume@example.test",
			"commit",
			"-qm",
			...args,
		);
	commit("legacy layout");
	const before = read(".trume/state.json");
	const folders = readdirSync(join(root, "trume"));
	expect(runUpgradeCli(["--dry-run"], root)).toBe(0);
	expect(git("status", "--porcelain")).toBe("");
	expect(read(".trume/state.json")).toBe(before);
	expect(readdirSync(join(root, "trume"))).toEqual(folders);

	const oldSpec = read(`${old}/03-spec.md`);
	write(`${old}/03-spec.md`, `${oldSpec}\nUser's outstanding change.\n`);
	expect(runUpgradeCli([], root)).toBe(1);
	expect(() => initProject(root, options)).toThrow(
		"uncommitted changes in tracked files",
	);
	expect(read(".trume/state.json")).toBe(before);
	expect(existsSync(join(root, spec))).toBe(false);
	git("restore", "--", `${old}/03-spec.md`);

	expect(runUpgradeCli([], root)).toBe(0);
	expect(git("diff", "--cached", "--name-status", "-M")).toContain(
		`R100\t${old}/03-spec.md\t${spec}`,
	);
	expect(read(spec)).toBe(oldSpec);
	commit("move features into stages");
	const history = git("log", "--follow", "--format=%s", "--", spec);
	expect(history).toContain("legacy layout");
	expect(runUpgradeCli(["--dry-run"], root)).toBe(0);
});

test("init moves a parked blocked task's review and escalation with it", () => {
	legacyFeature();
	const review = ".trume/reviews/F001-T01/review-1.md";
	write(review, "VERDICT: fail\n");
	write(".trume/escalation.md", "# stuck\n");
	const current = state();
	write(
		".trume/state.json",
		JSON.stringify({
			...current,
			feature: {
				...current.feature,
				phase: "implement",
				tasks: [
					{
						id: "T01",
						title: "Login",
						reqs: [],
						files: [],
						depends: [],
						done: false,
						blockedTask: {
							id: "F001-T01",
							phase: "blocked",
							blockedFrom: "code",
							reqs: [],
							baseTestSnapshots: {},
							lockedTests: {},
							lastReviewFile: review,
						},
					},
				],
			},
		}),
	);
	initProject(root, options);
	const parked = state().feature?.tasks?.[0]?.blockedTask;
	expect(parked?.lastReviewFile).not.toBe(review);
	expect(existsSync(join(root, parked?.lastReviewFile ?? review))).toBe(true);
	expect(existsSync(join(root, ".trume/escalation.md"))).toBe(false);
});
