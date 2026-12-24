import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { sha256 } from "./hash.ts";
import {
	designDoc,
	designGrill,
	designOptionFile,
	designPath,
	type FeatureLocation,
	stagePath,
} from "./layout.ts";
import { markdownLines, sectionBodies, stripComments } from "./plan.ts";
import type { ProjectConfig } from "./project.ts";
import { type RuntimeState, writeAtomic } from "./state.ts";
import { projectTemplate } from "./template-assets.ts";

const options = ["A", "B", "C"] as const;
export type DesignOption = (typeof options)[number];
export function ensureDesignDocs(
	projectRoot: string,
	feature: FeatureLocation & { name: string },
) {
	const root = join(projectRoot, stagePath(feature, "design"));
	mkdirSync(root, { recursive: true });
	for (const [file, template] of [
		[designDoc, projectTemplate(projectRoot, "feature/design")],
		[designGrill, projectTemplate(projectRoot, "feature/grill-ui")],
	] as const) {
		const content = template
			.replaceAll("{F001}", feature.id)
			.replaceAll("{feature name}", () => feature.name)
			.replaceAll("{YYYY-MM-DD}", new Date().toISOString().slice(0, 10));
		try {
			writeFileSync(join(root, file), content, { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

function readDesignFile(root: string, file: string): string {
	try {
		return readFileSync(join(root, file), "utf8");
	} catch (error) {
		if (
			["ENOENT", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
		)
			return "";
		throw error;
	}
}

const digest = (text: string) => sha256(text);
const metadataPattern = /^---\r?\n[\s\S]*?^---\r?$/m;
const chosenPattern = /^chosen:[^\r\n]*/m;

function withChoice(content: string, choice: DesignOption | "pending"): string {
	const frontmatter = metadataPattern.exec(content);
	// Only the machine-written choice is excluded from the evidence digest.
	if (frontmatter?.index === 0) {
		const metadata = frontmatter[0];
		const line = `chosen: ${choice}`;
		const updated = chosenPattern.test(metadata)
			? metadata.replace(chosenPattern, line)
			: metadata.replace(/(\r?\n)---(\r?)$/, `$1${line}$1---$2`);
		return `${updated}${content.slice(metadata.length)}`;
	}
	return `---\nchosen: ${choice}\n---\n\n${content}`;
}

export function recordDesignChoice(
	root: string,
	content: string,
	choice: DesignOption,
) {
	if (readDesignFile(root, designDoc) !== content) return false;
	writeAtomic(join(root, designDoc), withChoice(content, choice));
	return true;
}

function updateSpecSection(
	spec: string,
	heading: string,
	update: (body: string) => string,
): string {
	// Keep offsets into the original, but ignore example headings in comments.
	const visible = stripComments(spec, true);
	// Example headings in fenced code are not sections either.
	const headings = markdownLines(visible).flatMap(({ line, start, fenced }) => {
		const title = fenced ? undefined : /^## +(.+?)\s*\r?$/.exec(line)?.[1];
		return title === undefined ? [] : [{ title: title.trim(), index: start }];
	});
	const index = headings.findIndex((match) => match.title === heading);
	const match = headings[index];
	if (!match) return spec;
	const newline = spec.indexOf("\n", match.index);
	const start = newline < 0 ? spec.length : newline + 1;
	const end = headings[index + 1]?.index ?? spec.length;
	return (
		spec.slice(0, start) + update(spec.slice(start, end)) + spec.slice(end)
	);
}

export function recordSpecDesign(
	spec: string,
	feature: FeatureLocation,
	choice: DesignOption,
	document: string,
): string {
	const relative = (file: string) =>
		posix.relative(
			posix.dirname(stagePath(feature, "spec")),
			designPath(feature, file),
		);
	const tradeoffs = sectionBodies(document).get("Options") ?? "";
	const note = (option: DesignOption) =>
		new RegExp(`^\\s*(?:[-*]\\s+)?(?:Option\\s+)?${option}:\\s*(.+)$`, "im")
			.exec(tradeoffs)?.[1]
			?.trim();
	const selection = [
		"<!-- trume design choice -->",
		`- Chosen option: [Option ${choice}](${relative(designOptionFile(choice))}).`,
		...options
			.filter((option) => option !== choice)
			.map(
				(option) =>
					`- Rejected option ${option}: ${note(option) ?? `See the option trade-offs in [the design record](${relative(designDoc)}).`}`,
			),
		"<!-- end trume design choice -->",
	].join("\n");
	const updated = updateSpecSection(spec, "Screens", (body) => {
		const prior =
			/<!-- trume design choice -->[\s\S]*?<!-- end trume design choice -->/;
		return prior.test(body)
			? body.replace(prior, () => selection)
			: `${body.trimEnd()}\n\n${selection}\n\n`;
	});
	if (updated === spec) return spec;
	return updateSpecSection(updated, "Changelog", (body) => {
		const row = `| ${new Date().toISOString().slice(0, 10)} | Record design option ${choice} | User approved the design |\n`;
		// A spec may end right after the table, without a final newline.
		const text = /\r?\n$/.test(body) ? body : `${body}\n`;
		// The spec check trims each row, so an indented table is a table too.
		return text.replace(
			/(^([ \t]*)\|[^\r\n]*\r?\n)(?![ \t]*\|)/m,
			(_, last: string, indent: string) => `${last}${indent}${row}`,
		);
	});
}

export function designEvidence(
	root: string,
	rejectedOptions: readonly string[] = [],
) {
	const designs = readDesignFile(root, designDoc);
	const grill = readDesignFile(root, designGrill);
	const documents = [
		{ file: designGrill, content: grill, sections: ["Answers", "Directions"] },
		{
			file: designDoc,
			content: designs,
			sections: ["Options", "UI States", "UI Review"],
		},
	];
	const problems = documents.flatMap(({ file, content, sections }) => {
		const bodies = sectionBodies(content);
		return sections
			.filter((section) => !bodies.get(section))
			.map((section) => `${file} needs ## ${section}`);
	});
	const fingerprints = options.map((option) => {
		const file = designOptionFile(option);
		const html = readDesignFile(root, file);
		// Line endings do not change a mockup. Older rejections hashed the raw
		// text, so a raw match still counts as rejected.
		const fingerprint = digest(html.replace(/\r\n/g, "\n"));
		if (!html.trim()) problems.push(`${file} is missing or empty`);
		else if (
			rejectedOptions.includes(fingerprint) ||
			rejectedOptions.includes(digest(html))
		)
			problems.push(`${file} still matches a rejected option`);
		return fingerprint;
	});
	if (new Set(fingerprints).size !== options.length && !problems.length) {
		problems.push("the three HTML options must be different");
	}
	const metadata = metadataPattern.exec(designs);
	return {
		version: digest(
			JSON.stringify([
				grill.replace(/\r\n/g, "\n"),
				withChoice(designs, "pending").replace(/\r\n/g, "\n"),
				fingerprints,
			]),
		),
		// Up to 1.0.2 the line endings of the two documents counted.
		legacyVersion: digest(
			JSON.stringify([grill, withChoice(designs, "pending"), fingerprints]),
		),
		// Retain the exact text so a decision only records the reviewed content.
		document: designs,
		chosen:
			metadata?.index === 0
				? /^chosen: ([ABC])\r?$/m.exec(metadata[0])?.[1]
				: undefined,
		fingerprints,
		problems,
	};
}

export function designChoice(
	value: string | undefined,
): DesignOption | "reject" | undefined {
	if (value?.toLowerCase() === "reject") return "reject";
	return options.find((option) => option === value?.toUpperCase());
}

const presentation: Record<ProjectConfig["ui"]["mockups"], string> = {
	ask: "Ask the user how they want to see the options (ASCII, browser, or artifact), then use that format.",
	ascii:
		"Show a compact ASCII layout for each option alongside its HTML file path.",
	browser:
		"Show links to the three local HTML files so the user can open them in a browser.",
	artifact:
		"Show the three HTML files as artifacts when the host supports it, or share the local HTML links otherwise.",
};

export function designPresentation(mode: ProjectConfig["ui"]["mockups"]) {
	return presentation[mode];
}

export function designReference(feature: RuntimeState["feature"]): string {
	const choice = feature?.design?.selected;
	return choice &&
		feature?.dir &&
		(feature.phase === "plan" || feature.phase === "implement")
		? ` For UI changes, use ${designPath(feature, designOptionFile(choice))} and the UI States in ${designPath(feature, designDoc)}.`
		: "";
}
