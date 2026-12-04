import { expect, test } from "bun:test";
import { changesSince, compareVersions } from "../src/install/changelog.ts";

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
});
