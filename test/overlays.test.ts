import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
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
import { join } from "node:path";
import {
	featureTemplateSource,
	renderFeatureDoc,
} from "../src/core/templates.ts";
import { overlayAsset } from "../src/overlays/overlay-assets.ts";
import { pendingOverlayReviews } from "../src/overlays/overlay-drafts.ts";
import {
	applyOverlay,
	effectiveOverlay,
	rollbackOverlay,
} from "../src/overlays/overlay-store.ts";

import { runCli as invoke } from "./fixtures/cli.ts";

let directory: string;
let root: string;
let other: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "trume-overlays-"));
	root = join(directory, "first");
	other = join(directory, "second");
	for (const project of [root, other]) {
		mkdirSync(join(project, "trume"), { recursive: true });
		writeFileSync(join(project, "trume", "project.yaml"), "mode: idea\n");
	}
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

const recordsDirectory = () => join(root, "trume", "overlays");

test("moves legacy overlays unchanged and locks them in runtime state", async () => {
	const legacyDir = join(root, ".trume", "overlays");
	mkdirSync(legacyDir, { recursive: true });
	const file = "skill--research.json";
	const legacy = join(legacyDir, file);
	const target = join(recordsDirectory(), file);
	const asset = overlayAsset("skill", "research");
	const record = JSON.stringify(
		{ base: asset.base, content: "Local\n" },
		null,
		2,
	);
	writeFileSync(legacy, record);
	const opens = spyOn(fs, "openSync");
	try {
		expect(effectiveOverlay(root, asset)).toBe("Local\n");
		expect(readFileSync(target, "utf8")).toBe(record);
		expect(existsSync(legacy)).toBe(false);
		expect(opens.mock.calls).toContainEqual([`${legacy}.lock`, "wx"]);
		expect(opens.mock.calls).not.toContainEqual([`${target}.lock`, "wx"]);
	} finally {
		opens.mockRestore();
	}

	writeFileSync(
		legacy,
		JSON.stringify({ base: asset.base, content: "Duplicate\n" }),
	);
	const doctor = await cli(root, "doctor");
	expect({
		content: effectiveOverlay(root, asset),
		legacyExists: existsSync(legacy),
		message: doctor.stdout,
	}).toEqual({
		content: "Local\n",
		legacyExists: true,
		message: expect.stringContaining(`delete ${legacy}`),
	});

	const template = "template--architecture.json";
	writeFileSync(join(legacyDir, template), record);
	const preview = await cli(root, "upgrade", "--dry-run");
	expect(preview.code).toBe(0);
	expect(preview.stdout).toContain(`trume/overlays/${template}`);
	expect(existsSync(join(legacyDir, template))).toBe(true);
	expect((await cli(root, "upgrade")).code).toBe(0);
	expect(readFileSync(join(recordsDirectory(), template), "utf8")).toBe(record);
	expect(existsSync(join(legacyDir, template))).toBe(false);
	rollbackOverlay(root, asset);
	expect(effectiveOverlay(root, asset)).toBe(asset.base);

	mkdirSync(legacy);
	expect(() => effectiveOverlay(root, asset)).toThrow(
		"An overlay must be a regular file.",
	);
});

test.each(["skill", "template"] as const)(
	"rebases a %s overlay over two successive bundled updates",
	(kind) => {
		const id = "research";
		const old = { kind, id, base: "Alpha\n\nBeta\n\nGamma\n" };
		applyOverlay(root, old, "Local alpha\n\nBeta\n\nGamma\n");
		const first = { ...old, base: "Alpha\n\nBeta\n\nNew gamma\n" };
		const merged = "Local alpha\n\nBeta\n\nNew gamma\n";
		expect(effectiveOverlay(root, first)).toBe(merged);
		const [record] = readdirSync(recordsDirectory());
		if (!record) throw new Error("Expected a saved overlay");
		expect(
			JSON.parse(readFileSync(join(recordsDirectory(), record), "utf8")),
		).toEqual({
			base: first.base,
			content: merged,
		});
		const second = { ...first, base: "Alpha\n\nBeta\n\nNewer gamma\n" };
		expect(effectiveOverlay(root, second)).toBe(
			"Local alpha\n\nBeta\n\nNewer gamma\n",
		);
		rollbackOverlay(root, second);
		expect(effectiveOverlay(root, second)).toBe(second.base);
	},
);

test("reports a conflict and keeps the saved overlay byte-for-byte", () => {
	const original = {
		kind: "template" as const,
		id: "feature/research",
		base: "Original guidance\n",
	};
	const content = "Project guidance\n";
	applyOverlay(root, original, content);
	const [file] = readdirSync(recordsDirectory());
	if (!file) throw new Error("Expected a saved overlay");
	const record = join(recordsDirectory(), file);
	const saved = readFileSync(record);
	const updated = { ...original, base: "Bundled guidance\n" };
	expect(() => effectiveOverlay(root, updated)).toThrow(
		"Overlay conflict for template feature/research",
	);
	expect(() =>
		effectiveOverlay(root, { ...updated, base: "Invalid\0text" }),
	).toThrow("Could not rebase template feature/research with git merge-file");
	expect(readFileSync(record)).toEqual(saved);
	expect(readdirSync(recordsDirectory())).toEqual([file]);
});

test("lets the user inspect and resolve a conflicting template before generating documents", async () => {
	const asset = overlayAsset("template", "feature/research");
	const args = [asset.kind, asset.id];
	const previous = asset.base.replace("## Context", "## Previous context");
	const saved = asset.base.replace("## Context", "## Project context");
	applyOverlay(root, { ...asset, base: previous }, saved);
	expect(await cli(root, "overlay", "show", ...args)).toMatchObject({
		code: 2,
		stdout: "",
		stderr: expect.stringContaining(
			"Overlay conflict for template feature/research",
		),
	});
	for (const [flag, stdout] of [
		["--saved", saved],
		["--base", asset.base],
		["--previous-base", previous],
	] as const) {
		expect(await cli(root, "overlay", "show", ...args, flag)).toMatchObject({
			code: 0,
			stdout,
		});
	}
	expect(await cli(root, "feature", "Check research")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("Overlay conflict"),
	});
	const featureDirectory = join(
		root,
		"trume",
		"01-research",
		"F001-check-research.md",
	);
	expect(existsSync(featureDirectory)).toBe(false);
	const resolved = join(root, "resolved.md");
	writeFileSync(resolved, `${asset.base}\n<!-- Cite local evidence. -->\n`);
	expect((await cli(root, "overlay", "apply", ...args, resolved)).code).toEqual(
		0,
	);
	expect((await cli(root, "feature", "Check research")).code).toEqual(0);
	expect(readFileSync(featureDirectory, "utf8")).toContain(
		"Cite local evidence.",
	);
});

async function cli(cwd: string, ...args: string[]) {
	return invoke(cwd, args);
}

test.each([
	["claude", "claude-code"],
	["codex", "codex"],
] as const)(
	"announces the active skill in %s workflow context",
	async (host, fixtureDir) => {
		writeFileSync(join(root, "trume", "project.yaml"), "gates:\n  tdd: soft\n");
		const args = ["skill", "research"];
		const base = await cli(root, "overlay", "show", ...args);
		const copy = join(root, "approved.md");
		writeFileSync(copy, `${base.stdout}\nPrefer local evidence.\n`);
		expect((await cli(root, "overlay", "apply", ...args, copy)).code).toBe(0);
		expect((await cli(root, "feature", "Check research")).code).toBe(0);
		const fixture = await Bun.file(
			join(
				import.meta.dir,
				"fixtures",
				fixtureDir,
				"SessionStart-startup.json",
			),
		).json();
		const payload = JSON.stringify({ ...fixture, cwd: root });
		const hook = () => invoke(root, ["hook", host], payload);
		expect(await hook()).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("overlay show skill research"),
		});
		expect((await hook()).stdout).toContain("Gates: tdd=soft");
		expect((await cli(root, "overlay", "rollback", ...args)).code).toBe(0);
		expect((await hook()).stdout).not.toContain("overlay show skill research");
	},
);

test("gives a reviewer the review overlay text instead of a command", async () => {
	writeFileSync(join(root, "trume", "project.yaml"), "install: link\n");
	const args = ["skill", "review"];
	const base = await cli(root, "overlay", "show", ...args);
	const copy = join(root, "approved.md");
	writeFileSync(copy, `${base.stdout}\nCheck the locked tests first.\n`);
	expect((await cli(root, "overlay", "apply", ...args, copy)).code).toBe(0);
	const fixture = await Bun.file(
		join(import.meta.dir, "fixtures", "claude-code", "SubagentStart.json"),
	).json();
	const hook = () =>
		invoke(
			root,
			["hook", "claude", "--from", "project"],
			JSON.stringify({ ...fixture, cwd: root, agent_type: "reviewer" }),
		);
	const { stdout } = await hook();
	expect(stdout).toContain("Check the locked tests first.");
	expect(stdout).toContain("trume-security");
	expect(stdout).toContain(".claude/skills/trume-review");
	expect(stdout).not.toContain("overlay show skill review");

	expect((await cli(root, "overlay", "rollback", ...args)).code).toBe(0);
	const unoverlaid = await hook();
	expect(JSON.parse(unoverlaid.stdout)).toEqual({
		hookSpecificOutput: {
			hookEventName: "SubagentStart",
			additionalContext:
				"trume: use trume-review for the assigned reviewer work.",
		},
	});
});

test.each([
	["claude", "claude-code"],
	["codex", "codex"],
] as const)(
	"asks for help resolving the active skill conflict in %s",
	async (host, fixtureDir) => {
		expect((await cli(root, "feature", "Check research")).code).toBe(0);
		const asset = overlayAsset("skill", "research");
		const previous = asset.base.replace(
			"# Research (trume)",
			"# Previous research",
		);
		const saved = asset.base.replace(
			"# Research (trume)",
			"# Project research",
		);
		applyOverlay(root, { ...asset, base: previous }, saved);
		const fixture = await Bun.file(
			join(
				import.meta.dir,
				"fixtures",
				fixtureDir,
				"SessionStart-startup.json",
			),
		).json();
		const response = await invoke(
			root,
			["hook", host],
			JSON.stringify({ ...fixture, cwd: root }),
		);
		expect(response.code).toBe(0);
		expect(response.stdout).toContain("Ask the user to resolve the conflict");
		expect(response.stdout).toContain("Overlay conflict for skill research");
		expect(response.stderr).toBe("");
	},
);

test("applies a skill to one project and rollback restores the exact packaged content", async () => {
	const args = ["skill", "research"];
	expect(await cli(root, "overlay", "unknown", ...args)).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("Usage: trume overlay"),
	});
	expect(
		await cli(root, "overlay", "show", ...args, "--unknown"),
	).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("Usage: trume overlay"),
	});
	const base = readFileSync(
		join(import.meta.dir, "..", "plugin", "skills", "research", "SKILL.md"),
		"utf8",
	);
	expect(await cli(root, "overlay", "show", ...args)).toMatchObject({
		code: 0,
		stdout: base,
	});
	const replacement = `${base}\nPrefer research notes with local evidence.\n`;
	const source = join(root, "approved.md");
	writeFileSync(source, replacement);
	expect(await cli(root, "overlay", "apply", ...args, source)).toMatchObject({
		code: 0,
	});
	expect(await cli(root, "overlay", "show", ...args)).toMatchObject({
		code: 0,
		stdout: replacement,
	});
	expect(await cli(other, "overlay", "show", ...args)).toMatchObject({
		code: 0,
		stdout: base,
	});
	expect(await cli(root, "overlay", "rollback", ...args)).toMatchObject({
		code: 0,
	});
	expect(await cli(root, "overlay", "show", ...args)).toMatchObject({
		code: 0,
		stdout: base,
	});
});

test("uses the effective template for a new feature and keeps existing documents at rollback", async () => {
	writeFileSync(join(root, "trume", "project.yaml"), "mode: docs\n");
	const args = ["template", "feature/research"];
	expect(
		await cli(root, "overlay", "show", "template", "architecture"),
	).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("## Stack"),
	});
	expect(
		await cli(root, "overlay", "show", "template", "unknown"),
	).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("Unknown template overlay asset"),
	});
	const base = await cli(root, "overlay", "show", ...args);
	expect(base.code).toBe(0);
	expect(base.stdout).toContain("## Context");
	const replacement = `${base.stdout}\n<!-- Cite links to local evidence. -->\n`;
	const source = join(root, "approved.md");
	writeFileSync(source, replacement);
	expect((await cli(root, "overlay", "apply", ...args, source)).code).toBe(0);
	expect((await cli(root, "feature", "Check research")).code).toBe(0);
	const path = join(root, "trume", "01-research", "F001-check-research.md");
	const generated = readFileSync(path, "utf8");
	expect(generated).toContain("<!-- Cite links to local evidence. -->");
	expect(generated).toContain("feature: F001");
	expect((await cli(root, "overlay", "rollback", ...args)).code).toBe(0);
	expect((await cli(root, "overlay", "show", ...args)).stdout).toBe(
		base.stdout,
	);
	expect(readFileSync(path, "utf8")).toBe(generated);
	expect(() =>
		applyOverlay(root, { kind: "template", id: "../bad", base: "" }, "draft"),
	).toThrow("Invalid overlay asset ID");
	const store = recordsDirectory();
	rmSync(store, { recursive: true });
	writeFileSync(store, "not a directory");
	expect(() =>
		effectiveOverlay(root, overlayAsset("template", "feature/research")),
	).toThrow("overlay store must be a local directory");
	writeFileSync(
		join(root, ".trume", "overlays", "template--feature_research.json"),
		"{}",
	);
	expect((await cli(root, "doctor")).stdout).toContain(
		"overlay store must be a local directory",
	);
});

test("REQ-1 a feature opened before layered plans uses its own plan template instead of the overlay", () => {
	const asset = overlayAsset("template", "feature/plan");
	applyOverlay(root, asset, `${asset.base}\nHouse rules.\n`);
	const feature = { id: "F001", name: "Pickup" };
	expect(renderFeatureDoc("plan", feature, root)).toEndWith(
		featureTemplateSource("plan", false),
	);
	expect(
		renderFeatureDoc("plan", { ...feature, layeredPlan: true }, root),
	).toContain("House rules.");
});

test("a pending proposal whose draft is a folder does not stop other reviews", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-overlay-pending-"));
	try {
		mkdirSync(join(root, ".trume", "overlays", "pending"), { recursive: true });
		writeFileSync(
			join(root, ".trume", "overlays", "pending", "skill--tdd.json"),
			"{}\n",
		);
		mkdirSync(join(root, ".trume", "overlay-drafts", "skill--tdd.md"), {
			recursive: true,
		});
		expect(pendingOverlayReviews(root)).toEqual({});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("overlay evidence lists the skill's lessons newest first", async () => {
	writeFileSync(
		join(root, "trume", "FEEDBACK.md"),
		[
			"# trume feedback",
			"",
			"- 2026-01-01T00:00:00.000Z skill:tdd feature:F001 | cue: old cue | lesson: b | evidence: c",
			"- 2026-01-02T00:00:00.000Z skill:review feature:F001 | cue: review cue | lesson: b | evidence: c",
			"- 2026-01-03T00:00:00.000Z skill:tdd | cue: new cue | lesson: b | evidence: c",
			"",
		].join("\n"),
	);
	const result = await cli(root, "overlay", "evidence", "skill", "tdd");
	expect(result.code).toBe(0);
	const evidence = result.stdout;
	const lines = evidence.split("\n");
	const heading = lines.indexOf("Lessons for skill tdd:");
	expect(heading).toBeGreaterThanOrEqual(0);
	expect(lines.slice(heading + 1, heading + 3)).toEqual([
		"2026-01-03T00:00:00.000Z no feature: cue: new cue | lesson: b | evidence: c",
		"2026-01-01T00:00:00.000Z F001: cue: old cue | lesson: b | evidence: c",
	]);
	expect(evidence).not.toContain("review cue");
	expect(evidence).not.toContain("No signals recorded");
});
