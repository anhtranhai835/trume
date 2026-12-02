import { expect, test } from "bun:test";
import { changesSince } from "../src/core/changelog.ts";

const changelog = [
	"# Changelog",
	"",
	"Intro.",
	"",
	"## 0.6.0",
	"",
	"- three",
	"",
	"## 0.5.1",
	"",
	"- two",
	"",
	"## 0.5.0",
	"",
	"- one",
].join("\n");

test("lists the sections newer than the installed version, newest first", () => {
	expect(changesSince("0.5.0", changelog)).toBe(
		"## 0.6.0\n\n- three\n\n## 0.5.1\n\n- two",
	);
	expect(changesSince("0.6.0", changelog)).toBe("");
	expect(changesSince("0.4.0", changelog)).toContain("- one");
});
