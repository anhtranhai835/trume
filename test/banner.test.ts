import { expect, test } from "bun:test";
import { renderBanner, useColor } from "../src/core/banner.ts";

test("renders a compact plain banner with aligned art and a tagline", () => {
	const banner = renderBanner(false);
	const lines = banner.split("\n");
	expect(banner).not.toContain("\x1b[");
	expect(lines.every((line) => line.length <= 80)).toBe(true);
	expect(new Set(lines.slice(0, -1).map((line) => line.length)).size).toBe(1);
	expect(banner).toContain(
		"hook-enforced spec + TDD for Claude Code and Codex",
	);
});

test("colors the banner on supported terminals", () => {
	const color = useColor(true, {});
	expect(color).toBe(true);
	const banner = renderBanner(color);
	expect(banner.split("\x1b[38;5;")).toHaveLength(7);
	expect(banner).toContain("\x1b[2m");
	expect(useColor(true, { NO_COLOR: "" })).toBe(false);
	expect(useColor(true, { TERM: "dumb" })).toBe(false);
	expect(useColor(false, {})).toBe(false);
});
