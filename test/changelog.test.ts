import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	changesSince,
	compareVersions,
	installedVersion,
	whatsNew,
} from "../src/install/changelog.ts";

const changelog = [
	"# Changelog",
	"",
	"Intro.",
	"",
	"## 0.6.0",
	"",
	"- three",
	"",
	"```md",
	"## 9.9.9",
	"```",
	"",
	"## 0.5.1",
	"",
	"- two",
	"",
	"## 0.5.0",
	"",
	"- one",
].join("\n");

test("lists the sections after the installed version up to the running one", () => {
	expect(changesSince("0.5.0", changelog, "0.6.0")).toBe(
		"## 0.6.0\n\n- three\n\n```md\n## 9.9.9\n```\n\n## 0.5.1\n\n- two",
	);
	expect(changesSince("0.5.0", changelog, "0.5.1")).toBe("## 0.5.1\n\n- two");
	expect(changesSince("0.6.0", changelog, "0.6.0")).toBe("");
	// A project newer than the running CLI gets nothing, not the old history.
	expect(changesSince("0.7.0", changelog, "0.6.0")).toBe("");
	expect(changesSince("0.4.0", changelog, "0.6.0")).toContain("- one");
	const withUnreleased = "## Unreleased\n\n- draft\n\n## 1.0.0\n\n- release\n";
	expect(changesSince("1.0.0-beta.1", withUnreleased, "1.0.0")).toBe(
		"## 1.0.0\n\n- release",
	);
});

test("a longer fence keeps an inner fence and its headings as text", () => {
	const text = [
		"## 0.6.0",
		"",
		"````md",
		"```",
		"## 9.9.9",
		"````",
		"",
		"## 0.5.1",
		"",
		"- two",
	].join("\n");
	expect(changesSince("0.5.1", text, "0.6.0")).toBe(
		"## 0.6.0\n\n````md\n```\n## 9.9.9\n````",
	);
});

test("orders versions by semver, prereleases first", () => {
	expect(compareVersions("0.5.0-beta.10", "0.5.0-beta.3")).toBe(1);
	expect(compareVersions("0.5.0-beta.3", "0.5.0")).toBe(-1);
	expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
	expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
	expect(compareVersions("0.5.0-rc-1", "0.5.0-rc-2")).toBe(-1);
	expect(compareVersions("0.5.1+build1", "0.5.0")).toBe(1);
	expect(compareVersions("0.5.1+build1", "0.5.1+build2")).toBe(0);
	expect(compareVersions("1.0.0-2", "1.0.0-1a")).toBe(-1);
	expect(compareVersions("1.0.0-beta.1", "1.0.0-beta")).toBe(1);
});

test("reads the applied version before falling back to installed assets", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-changelog-"));
	const write = (path: string, text: string) => {
		const target = join(root, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, text);
	};
	try {
		expect(installedVersion(root, ["codex"])).toBeUndefined();
		expect(whatsNew(undefined)).toContain(
			"previously applied version is unknown",
		);
		write(".agents/skills/trume-tdd/.trume-version", "0.2.0\n");
		write("trume/vendor/package.json", '{"version":"0.1.0"}');
		expect(installedVersion(root, ["codex"])).toBe("0.1.0");
		write("trume/vendor/package.json", "{invalid");
		expect(installedVersion(root, ["codex"])).toBe("0.2.0");
		write(".trume/version", "0.3.0\n");
		write("trume/version", "0.4.0\n");
		expect(installedVersion(root, ["codex"])).toBe("0.4.0");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
