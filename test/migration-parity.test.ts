import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	ensureParityDocuments,
	legacyEvidence,
	parityEvidence,
} from "../src/core/migration-parity.ts";

const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = fs;

let root: string;
const feature = { dir: "trume/06-implementation/F001", id: "F001" };
const units = ["SCR_A", "scr_a"];
const testFile = "test/orders.test.js";
const log = "trume/00-baseline/deviation-log.md";
const proof = () => parityEvidence(root, feature, units);
const legacy = () => legacyEvidence(root, feature, units);
const read = (file: string) => readFileSync(join(root, file), "utf8");
function write(file: string, body: string) {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-parity-"));
	write("trume/project.yaml", "mode: migration\n");
	write(
		testFile,
		"import assert from 'node:assert/strict';\nassert.equal(7, 7);\n",
	);
	ensureParityDocuments(root, feature, units);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function fillLegacy() {
	const files = proof().targets;
	for (const file of files) {
		write(
			file,
			read(file)
				.replace("| Legacy | | | |", "| Legacy | reader | demo | en |")
				.replace("## Steps\n", "## Steps\n\nRequest order 7.\n")
				.replace(
					"## Legacy Result\n",
					"## Legacy Result\n\nOrder 7 returned.\n",
				)
				.replace(
					"- Legacy run:",
					"- Legacy run: GET /orders/7 returned 200 in run 52.",
				),
		);
	}
	return files;
}

function fillTarget(files: string[]) {
	for (const file of files) {
		write(
			file,
			read(file)
				.replace("| New | | | |", "| New | reader | demo | en |")
				.replace(
					"## Target Result\n",
					"## Target Result\n\nOrder 7 returned with status 200.\n",
				)
				.replace("- Automated test:", `- Automated test: ${testFile}`)
				.replace(
					"## Verdict\n",
					"## Verdict\n\nBoth return the same order and status.\n",
				)
				.replace(
					"## Cutover Grill\n",
					"## Cutover Grill\n\nWhen? The owner chose the morning release.\n",
				)
				.replace(
					"## Rollback\n",
					"## Rollback\n\nSwitch the order route back on errors.\n",
				)
				.replace("status: draft", "status: done")
				.replace("verdict: pending", "verdict: matches-legacy"),
		);
	}
}

test("requires legacy observations for every mapped unit before implementation", () => {
	expect(legacy().problems.join(" ")).toContain("legacy run");
	const files = fillLegacy();
	expect(files.length).toBe(2);
	expect(files[0]?.toLowerCase()).not.toBe(files[1]?.toLowerCase());
	expect(legacy().problems).toEqual([]);
	const before = legacy().version;
	ensureParityDocuments(root, feature, units);
	expect(legacy().version).toBe(before);
	expect(proof().problems.join(" ")).toContain("Target Result");
	fillTarget(files);
	expect(proof().problems).toEqual([]);
	expect(proof().legacyVersion).toBe(before);
	const file = files[0] as string;
	write(file, read(file).replace("Request order 7.", "Request order 8."));
	expect(proof().legacyVersion).not.toBe(before);
	rmSync(join(root, file));
	expect(legacy().problems).toContain(`missing ${file}`);
	expect(proof().problems).toContain(`missing ${file}`);
	const readEvidence = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("Cannot read evidence"), { code: "EACCES" });
	});
	try {
		expect(legacy).toThrow("Cannot read evidence");
	} finally {
		readEvidence.mockRestore();
	}
});

test("REQ-1 legacy observations survive a line-ending checkout but not an edit", () => {
	const [file] = fillLegacy() as [string];
	const text = read(file).replace("order 7.\n", "order 7.\nRead the total.\n");
	const crlf = text.replaceAll("\n", "\r\n");
	for (const [recorded, checkout] of [
		[text, crlf],
		[crlf, text],
	] as const) {
		write(file, recorded);
		const { version } = legacy();
		write(file, checkout);
		expect(proof().legacyVersions).toContain(version);
		write(file, checkout.replace("Read the total", "Read the tax"));
		expect(proof().legacyVersions).not.toContain(version);
	}
});

test("binds the tests, rollback and grill to approval and checks evidence and environment", () => {
	const files = fillLegacy();
	fillTarget(files);
	const review = proof();
	expect(review.problems).toEqual([]);
	expect(review.targets).toContain(testFile);
	write(testFile, `${read(testFile)}\n// new observations\n`);
	expect(proof().version).not.toBe(review.version);
	const previous = proof().version;
	const file = files[0] as string;
	const filled = read(file);
	write(file, filled.replace("on errors", "on the first error"));
	expect(proof().version).not.toBe(previous);
	for (const [original, replacement, expected] of [
		["| New | reader", "| New | admin", "same user"],
		["matches-legacy", "target-bug", "resolve target bugs"],
		["status: done", "status: draft", "status to done"],
		[
			"When? The owner chose the morning release.",
			"<!-- pending -->",
			"Cutover Grill",
		],
		["Switch the order route back on errors.", "TBD", "Rollback"],
		[testFile, "test/absent.test.js", "existing project parity test"],
		["feature: F001", "feature: F002", "this feature and unit"],
	] as const) {
		write(file, filled.replace(original, replacement));
		expect(proof().problems.join(" ")).toContain(expected);
	}
});

test("requires each cited deviation to identify a unique approved row for that unit and reviewer", () => {
	const files = fillLegacy();
	fillTarget(files);
	const file = files[0] as string;
	const body = read(file);
	const unit = /^unit: (.+)$/m.exec(body)?.[1];
	write(
		file,
		body
			.replace("verdict: matches-legacy", "verdict: approved-deviation")
			.replace(
				"Both return the same order and status.",
				"The target omits the old field per DEV-001.",
			),
	);
	const header =
		"## Deviations\n\n| ID | Unit | Legacy | New | Reason | Approved by | Date | Status |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n";
	const row = `| DEV-001 | ${unit} | extra | removed | retired field | Mei | 2026-11-26 | approved |\n`;
	write(log, header + row);
	const approved = proof();
	expect(approved.problems).toEqual([]);
	expect(approved.targets).toContain(log);
	write(log, header + row.replace("Mei", "Alex"));
	expect(proof().version).not.toBe(approved.version);
	for (const entry of [
		row + row,
		row.replace("approved", "revoked"),
		row.replace(`| ${unit} |`, "| SOME_OTHER |"),
		row.replace("Mei", "{name}"),
		row.replace("DEV-001", "DEV-002"),
	]) {
		write(log, header + entry);
		expect(proof().problems.join(" ")).toContain(
			"DEV-001 needs a unique approved row",
		);
	}
	// Filled cells that prove no approval are named column by column.
	write(
		log,
		header + row.replace("Mei", "N/A").replace("2026-11-26", "yesterday"),
	);
	const placeholders = proof().problems.join(" ");
	expect(placeholders).toContain("DEV-001 needs a real approver");
	expect(placeholders).toContain("DEV-001 needs a Date in YYYY-MM-DD format");
	write(log, header + row.replace("2026-11-26", "2026-02-30"));
	expect(proof().problems.join(" ")).toContain("YYYY-MM-DD");
	write(log, header + row);
	write(file, read(file).replace("per DEV-001", "per DEV-001 and DEV-002"));
	expect(proof().problems.join(" ")).toContain(
		"DEV-002 needs a unique approved row",
	);
});

test("REQ-1 evidence may talk about todo items but not be a TODO", () => {
	const [file] = fillLegacy() as [string];
	const text = read(file);
	const filled = legacy().problems;
	write(file, text.replace("Order 7 returned.", "Todo items are sorted."));
	expect(legacy().problems).toEqual(filled);
	write(file, text.replace("Order 7 returned.", "TODO write this"));
	expect(legacy().problems.length).toBeGreaterThan(filled.length);
});
