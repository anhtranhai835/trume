import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./hash.ts";
import { stageDirectory } from "./layout.ts";
import { sectionBodies } from "./plan.ts";
import { projectTemplate } from "./template-assets.ts";

const directory = stageDirectory("baseline");
export const baselineFile = `${directory}/baseline.md`;
const unitMap = `${directory}/unit-map.md`;
const semantics = `${directory}/legacy-semantics.md`;
export const deviationLog = `${directory}/deviation-log.md`;
const unitColumns = [
	"Unit",
	"Kind",
	"Description",
	"Legacy path",
	"Feature",
	"Status",
];
const backlogColumns = ["ID", "Feature", "Units", "Has screens?", "Depends on"];
const backlogStatusColumns = [...backlogColumns, "Status"];
const ruleColumns = [
	"ID",
	"What the legacy system does",
	"Common misreading",
	"Correct reading",
	"Found in",
];
export const deviationColumns = [
	"ID",
	"Unit",
	"Legacy",
	"New",
	"Reason",
	"Approved by",
	"Date",
	"Status",
];

export function migrationTemplates(
	root: string,
	name: string,
	date: string,
	readTemplate = projectTemplate,
) {
	const templates = [
		[baselineFile, "baseline/migration"],
		[unitMap, "migration/unit-map"],
		[semantics, "migration/legacy-semantics"],
		[deviationLog, "migration/deviation-log"],
	] as const;
	return templates.map(
		([path, id]) =>
			[
				path,
				() =>
					readTemplate(root, id)
						.replace("{project name}", () => name)
						.replace("{YYYY-MM-DD}", date),
			] as const,
	);
}

export function readBaselineDocument(root: string, path: string): string {
	try {
		return readFileSync(join(root, path), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

// Parse the generated Markdown tables strictly so a malformed row cannot silently drop a unit.
export function migrationTable(
	body: string,
	columns: readonly string[],
): string[][] | undefined {
	const rows = body
		.trim()
		.split(/\r?\n/)
		.filter((line) => line.trim())
		.map((line) =>
			line
				.trim()
				.replace(/^\||\|$/g, "")
				.split(/(?<!\\)\|/)
				.map((cell) => cell.trim().replaceAll("\\|", "|")),
		);
	const [header, separator, ...data] = rows;
	if (
		rows.some((row) => row.length !== columns.length) ||
		!header ||
		!columns.every((name, i) => header[i] === name) ||
		!separator?.every((cell) => /^:?-{3,}:?$/.test(cell))
	)
		return undefined;
	return data;
}

function filled(value: string): boolean {
	return (
		/[\p{L}\p{N}]/u.test(value) &&
		!/^(?:\{[^}]+\}|todo|tbd|placeholder)$/i.test(value.trim())
	);
}

function readUnits(content: string) {
	return migrationTable(sectionBodies(content).get("Units") ?? "", unitColumns);
}

export function migrationUnits(root: string, featureId: string): string[] {
	return (readUnits(readBaselineDocument(root, unitMap)) ?? [])
		.filter((row) => row[4] === featureId)
		.map((row) => row[0] as string);
}

function inventoryProblems(backlog: string, map: string): string[] {
	const problems: string[] = [];
	const features =
		migrationTable(backlog, backlogColumns) ??
		migrationTable(backlog, backlogStatusColumns);
	const units = readUnits(map);
	if (!features?.length)
		problems.push("fill the Feature Backlog table in baseline.md");
	if (!units?.length) problems.push("fill the Units table in unit-map.md");
	const declared = new Map<string, Set<string>>();
	const numbers = new Set<number>();
	for (const [id = "", name = "", list = ""] of features ?? []) {
		const number = Number(id.slice(1));
		if (!/^F\d{3,}$/.test(id) || !filled(name) || numbers.has(number)) {
			problems.push(
				`give each backlog feature a unique F-number and name (${id})`,
			);
		}
		numbers.add(number);
		const ids = list.split(",").map((unit) => unit.trim());
		if (ids.some((unit) => !unit) || new Set(ids).size !== ids.length)
			problems.push(`list distinct units for ${id}`);
		declared.set(id, new Set(ids));
	}
	const seen = new Set<string>();
	for (const row of units ?? []) {
		const [unit = "", , , , feature = ""] = row;
		if (!row.every(filled) || !/^[a-z0-9][a-z0-9_.-]*$/i.test(unit))
			problems.push(
				`complete the unit-map row for ${unit || "(unnamed unit)"}`,
			);
		if (seen.has(unit))
			problems.push(`list ${unit} exactly once in unit-map.md`);
		seen.add(unit);
		if (!declared.get(feature)?.delete(unit))
			problems.push(
				`assign ${unit} to exactly one matching backlog feature (${feature})`,
			);
	}
	for (const [id, missing] of declared) {
		if (missing.size)
			problems.push(
				`map every unit listed under ${id} in unit-map.md: ${[...missing].join(", ")}`,
			);
	}
	return problems;
}

// A checkout can rewrite the line endings of every document, so they do not
// count. Up to 1.0.2 they did: legacyVersions keeps those approvals valid.
export const baselineVersion = (documents: unknown) =>
	sha256(JSON.stringify(documents).replaceAll("\\r\\n", "\\n"));

export function migrationEvidence(root: string) {
	const content = readBaselineDocument(root, baselineFile);
	const map = readBaselineDocument(root, unitMap);
	const rules = readBaselineDocument(root, semantics);
	const deviations = readBaselineDocument(root, deviationLog);
	const sections = sectionBodies(content);
	const problems = [
		"Legacy System",
		"Target System",
		"Migration Strategy",
		"Parity Rules",
	]
		.filter((name) => !filled(sections.get(name) ?? ""))
		.map((name) => `fill ## ${name}`);
	problems.push(
		...inventoryProblems(sections.get("Feature Backlog") ?? "", map),
	);
	const questions = sections.get("Open Questions");
	if (
		questions === undefined ||
		!/^(?:[-*]\s*)?(?:none\.?|n\/a\.?)?$/i.test(questions)
	)
		problems.push("resolve all Open Questions");
	const body = sectionBodies(rules).get("Rules") ?? "";
	const observations = migrationTable(body, ruleColumns);
	if (
		!(observations?.length && observations.every((row) => row.every(filled))) &&
		!(
			/^None found in\s+/i.test(body) &&
			filled(body.replace(/^None found in\s+/i, ""))
		)
	) {
		problems.push(
			'record observed Rules in legacy-semantics.md, or write "None found in ..." with the inspected source',
		);
	}
	if (
		!migrationTable(
			sectionBodies(deviations).get("Deviations") ?? "",
			deviationColumns,
		)
	)
		problems.push("restore the Deviations table in deviation-log.md");
	// Approved deviations are recorded during implementation. They have a separate cutover review.
	const versionFor = (text: string) => baselineVersion([text, map, rules]);
	return {
		problems,
		targets: [baselineFile, unitMap, semantics, deviationLog],
		content,
		version: versionFor(content),
		versionFor,
		legacyVersions: [sha256(JSON.stringify([content, map, rules]))],
	};
}
