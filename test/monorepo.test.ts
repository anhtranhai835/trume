import {
	afterEach,
	beforeEach,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseProjectConfig, readProjectConfig } from "../src/core/project.ts";
import { stopSuite } from "../src/core/test-runner.ts";
import { recordSessionBaseline, verifyStop } from "../src/core/verify.ts";
import { runCli } from "./fixtures/cli.ts";

// Each test spawns git and node several times.
setDefaultTimeout(30_000);

let root: string;
const project = "trume/project.yaml";
const packages =
	"packages:\n  web:\n    path: packages/web\n    commands:\n      test: node record.cjs\n  api:\n    path: packages/api\n    commands:\n      test: node record.cjs\n";
const rootTest = "commands:\n  test: node record.cjs\n";
const write = (path: string, content: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
};
const git = (...args: string[]) =>
	execFileSync(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
		{ cwd: root, stdio: "pipe" },
	);
const configTest = (path: string) =>
	runCli(root, ["config", "test", "--package", path, "node record.cjs"]);
const event = { cli: "claude", sessionId: "s1", cwd: "" } as const;
const stop = () =>
	verifyStop(
		{ ...event, cwd: root, kind: "stop", stopHookActive: false },
		root,
	);
const baseline = (source = "startup") =>
	recordSessionBaseline(
		{ ...event, cwd: root, kind: "session-start", source },
		root,
	);
const runs = () =>
	readFileSync(join(root, "runs.log"), "utf8").trim().split("\n").sort();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-monorepo-"));
	write(project, rootTest);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("config test registers a package without changing the full suite", async () => {
	expect((await configTest("packages/web")).code).toBe(0);
	expect(readProjectConfig(root)).toMatchObject({
		commands: { test: "node record.cjs" },
		packages: {
			"packages-web": {
				path: "packages/web",
				commands: { test: "node record.cjs" },
			},
		},
	});
	expect((await configTest("packages/web")).stderr).toContain("user's answer");
	const overlapping = await configTest("packages/web/client");
	expect(overlapping.code).not.toBe(0);
	expect(overlapping.stderr).toContain("overlap");
	const outside = await configTest("../outside");
	expect(outside.code).not.toBe(0);
	expect(outside.stderr).toContain("inside the project");
});

test("the config cannot declare both packages and repos", () => {
	expect(() =>
		parseProjectConfig(`${packages}repos:\n  api:\n    path: api\n`),
	).toThrow(/packages.*repos/);
});

test("accepts a package named __proto__ as an ordinary map entry", () => {
	const config = parseProjectConfig(
		"packages:\n  __proto__:\n    path: __proto__\n    commands:\n      test: npm test\n",
	);
	expect(Object.entries(config.packages ?? {})).toEqual([
		["__proto__", { path: "__proto__", commands: { test: "npm test" } }],
	]);
});

function seed() {
	write(project, rootTest + packages);
	write(".gitignore", "/runs.log\n/.trume/\n");
	write("shared.js", "// shared\n");
	for (const [folder, label] of [
		["", "root"],
		["packages/api/", "api"],
		["packages/web/", "web"],
	]) {
		write(
			`${folder}record.cjs`,
			`require("node:fs").appendFileSync("${folder ? "../../" : ""}runs.log", "${label}\\n");\n`,
		);
	}
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "seed");
}

test.each([
	[["packages/web/app.js"], ["web"]],
	[["shared.js", "packages/web/app.js"], ["root"]],
	[
		["packages/web/app.js", "packages/api/app.js"],
		["api", "web"],
	],
])("Stop selects the right tests for %j", async (files, expected) => {
	seed();
	baseline();
	for (const file of files) write(file, "// changed\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(expected);
});

test("reports the failed package and still runs other changed packages", async () => {
	seed();
	baseline();
	write("packages/web/app.js", "// changed\n");
	write(
		"packages/api/record.cjs",
		'require("node:fs").appendFileSync("../../runs.log", "api\\n"); console.error("package failed"); process.exit(1);',
	);
	expect(await stop()).toMatchObject({
		reason: expect.stringMatching(/api[\s\S]*package failed/),
	});
	expect(runs()).toEqual(["api", "web"]);
});

test("Stop includes commits made this session and ignores untouched preexisting edits", async () => {
	seed();
	write("shared.js", "// preexisting edit\n");
	baseline();
	write("packages/web/app.js", "// changed\n");
	git("add", "packages/web/app.js");
	git("commit", "-qm", "package edit");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["web"]);
});

test("Stop runs the full suite when the session has no starting snapshot", async () => {
	seed();
	write("packages/web/app.js", "// changed\n");
	baseline("resume");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["root"]);

	const config = readProjectConfig(root);
	const head = git("rev-parse", "HEAD").toString().trim();
	write(project, "packages: invalid\n");
	const fallback = stopSuite(root, config, { head, files: {} });
	expect((await fallback.run()).passed).toBe(true);
	expect(runs()).toEqual(["root", "root"]);
});

test("Stop runs the full suite for a shared file changed in the Git index", async () => {
	seed();
	write("shared.js", "// preexisting edit\n");
	baseline();
	git("update-index", "--chmod=+x", "shared.js");
	write("packages/web/app.js", "// changed\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["root"]);
});

test("Stop runs the full suite when an ignored shared test input changes", async () => {
	seed();
	write(
		project,
		`${rootTest}${packages}paths:\n  tests: [fixtures/local.json]\n`,
	);
	write(".gitignore", "/runs.log\n/.trume/\n/fixtures/\n");
	git("add", project, ".gitignore");
	git("commit", "-qm", "declare shared test input");
	write("fixtures/local.json", "{}");
	baseline();
	write("packages/web/app.js", "// changed\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["web"]);
	write("fixtures/local.json", '{"changed":true}');
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["root", "web"]);
});

test("Stop remembers shared edits made before package tests were configured", async () => {
	seed();
	write(project, rootTest);
	git("add", project);
	git("commit", "-qm", "root test only");
	baseline();
	write("shared.js", "// session edit\n");
	git("add", "shared.js");
	git("commit", "-qm", "shared edit");
	write(project, rootTest + packages);
	git("add", project);
	git("commit", "-qm", "package tests configured");
	write("packages/web/app.js", "// package edit\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["root"]);
});

function recorder(folder: string, label: string) {
	const up = "../".repeat(folder.split("/").length);
	write(
		`${folder}/record.cjs`,
		`require("node:fs").appendFileSync("${up}runs.log", "${label}\\n");\n`,
	);
}

function commitSeed() {
	write(
		"record.cjs",
		'require("node:fs").appendFileSync("runs.log", "root\\n");\n',
	);
	write(".gitignore", "/runs.log\n/.trume/\n");
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "seed");
}

test("config test keeps packages whose folder names differ only by a slash", async () => {
	recorder("apps/web", "apps/web");
	recorder("apps-web", "apps-web");
	expect((await configTest("apps/web")).code).toBe(0);
	const second = await configTest("apps-web");
	expect(second.stderr).toBe("");
	expect(second.code).toBe(0);
	expect(readProjectConfig(root).packages).toEqual({
		"apps-web": { path: "apps/web", commands: { test: "node record.cjs" } },
		"apps-web-2": { path: "apps-web", commands: { test: "node record.cjs" } },
	});
	commitSeed();
	baseline();
	write("apps/web/app.js", "// changed\n");
	write("apps-web/app.js", "// changed\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["apps-web", "apps/web"]);
});

test("a package registered through a symlink runs for changes in its real folder", async () => {
	recorder("packages/web", "web");
	symlinkSync(join(root, "packages/web"), join(root, "web-link"), "junction");
	expect((await configTest("web-link")).code).toBe(0);
	expect(readProjectConfig(root).packages).toEqual({
		"packages-web": {
			path: "packages/web",
			commands: { test: "node record.cjs" },
		},
	});
	commitSeed();
	baseline();
	write("packages/web/src/app.ts", "// changed\n");
	expect(await stop()).toEqual({ type: "allow" });
	expect(runs()).toEqual(["web"]);
	symlinkSync(dirname(root), join(root, "outside-link"), "junction");
	expect((await configTest("outside-link")).stderr).toContain(
		"must be inside the project",
	);
});

test.skipIf(process.platform === "win32")(
	"config test keeps the permissions of project.yaml",
	async () => {
		chmodSync(join(root, project), 0o600);
		expect((await configTest("packages/web")).code).toBe(0);
		expect(statSync(join(root, project)).mode & 0o777).toBe(0o600);
	},
);
