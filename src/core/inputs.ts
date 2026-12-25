import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convertedSourceName, plainHeading } from "./doc-source.ts";
import { matchesHash, sha256 } from "./hash.ts";
import { trumeCommand } from "./install-paths.ts";
import {
	baselineSources,
	inputIndex,
	inputsDirectory,
	stageDirectory,
} from "./layout.ts";
import {
	markdownLines,
	sectionBodies,
	stripComments,
	tableCells,
} from "./plan.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import { type Feature, readState } from "./state.ts";
import { featureOrder } from "./workflow.ts";

export const emptyInputIndex = [
	"# Input index",
	"",
	"| File | SHA-256 (first 12) | Digest path | Digested |",
	"| --- | --- | --- | --- |",
	"",
].join("\n");

type InputFingerprint = { file: string; sha256: string };

// "trume inputs changed" prints paths from the project root, so a File cell
// may keep that prefix. A file from a Mac can spell an accented letter as two
// characters, so names are compared in one form.
const sameForm = (name: string) => name.normalize("NFC");
const inputName = (cell: string) =>
	sameForm(
		cell.startsWith(`${inputsDirectory}/`)
			? cell.slice(inputsDirectory.length + 1)
			: cell,
	);

export function changedInputs(
	index: string,
	files: readonly InputFingerprint[],
	folder?: string,
): InputFingerprint[] {
	const known = new Map<string, string>();
	for (const line of index.split(/\r?\n/)) {
		const row = /^\s*\|\s*((?:\\\||[^|])+?)\s*\|\s*([a-f0-9]{12})\s*\|/i.exec(
			line,
		);
		if (row?.[1] && row[2])
			known.set(
				inputName(row[1].trim().replaceAll("\\|", "|")),
				row[2].toLowerCase(),
			);
	}
	return files.filter(({ file, sha256 }) => {
		const digested = known.get(sameForm(file));
		if (!digested) return true;
		return folder
			? !matchesHash(readFileSync(join(folder, file)), digested)
			: digested !== sha256.slice(0, 12);
	});
}

// Files the system or an open Office document leaves in a folder.
const systemFile = /^(?:\.DS_Store|desktop\.ini|Thumbs\.db|~\$.*)$/i;

function fingerprints(folder: string, subfolder = ""): InputFingerprint[] {
	return readdirSync(join(folder, subfolder), { withFileTypes: true }).flatMap(
		(entry) => {
			const file = subfolder ? `${subfolder}/${entry.name}` : entry.name;
			if (file === "README.md" || file === "INDEX.md") return [];
			if (systemFile.test(entry.name)) return [];
			if (entry.isDirectory()) return fingerprints(folder, file);
			if (!entry.isFile()) return [];
			const digest = sha256(readFileSync(join(folder, file)));
			return [{ file, sha256: digest }];
		},
	);
}

export function runInputs(root: string, args: readonly string[]) {
	if (args.length !== 1 || args[0] !== "changed")
		return { code: 2, lines: ["Usage: trume inputs changed"] };
	try {
		const changed = pendingInputs(root);
		return {
			code: 0,
			lines: changed.length
				? changed.map(
						({ file, sha256 }) =>
							`${sha256.slice(0, 12)}  ${inputsDirectory}/${file}`,
					)
				: ["Input index is current."],
		};
	} catch (error) {
		return {
			code: 1,
			lines: [
				`trume inputs: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}
}

const digestDirectory = `${stageDirectory("baseline")}/inputs`;
export const inputBacklog = `${stageDirectory("baseline")}/backlog.md`;
export const sourceMap = `${stageDirectory("baseline")}/source-map.md`;
export const baselineDocument = `${stageDirectory("baseline")}/baseline.md`;
const backlogSection = "Feature Backlog";
const doneStatus =
	/^(?:closed|done|complete|completed|shipped|cancelled|canceled)$/i;

function readOptional(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

// A feature opened by name can have no backlog row to locate its snapshot.
export function unlistedPause(
	root: string,
	listed: Set<string>,
	matches?: (name: string) => boolean,
) {
	const dir = join(root, ".trume");
	// The most recently paused matching feature wins.
	let found: { id: string; name: string; time: number } | undefined;
	for (const entry of readdirSafe(dir)) {
		const id = /^paused-(F\d+)\.json$/.exec(entry.name)?.[1];
		if (!id || listed.has(id) || !entry.isFile()) continue;
		const path = join(dir, entry.name);
		const feature = readState(path).feature;
		const time = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
		if (
			feature?.id === id &&
			feature.route === "feature" &&
			feature.phase !== "closed" &&
			(!matches || matches(feature.name)) &&
			(!found || time > found.time)
		)
			found = { id, name: feature.name, time };
	}
	if (found) return { id: found.id, name: found.name, resume: true };
}

// A committed passing evaluation closes the feature on a fresh clone too.
// Maps the ID to the name of its documents.
export function passedEvaluations(root: string): Map<string, string> {
	const passed = new Map<string, string>();
	const evaluations = join(root, stageDirectory("evaluation"));
	for (const entry of readdirSafe(evaluations)) {
		const { name } = entry;
		const id = /^(F\d+)\b/i.exec(name)?.[1]?.toUpperCase();
		if (!id || !/\.md$/i.test(name) || !entry.isFile()) continue;
		// Only the front matter verdict counts, not an example in the body.
		const meta = /^---\r?\n([\s\S]*?)\r?\n---/.exec(
			readOptional(join(evaluations, name)),
		)?.[1];
		if (meta && /^verdict: pass\r?$/m.test(meta))
			passed.set(id, name.slice(0, -3));
	}
	return passed;
}

export function closedFeatures(root: string, closedId?: string): Set<string> {
	const closed = new Set<string>();
	for (const line of readOptional(join(root, ".trume/audit.jsonl")).split(
		/\r?\n/,
	)) {
		if (!line) continue;
		try {
			const row = JSON.parse(line);
			if (
				row?.action === "feature-close" &&
				/^F\d+$/i.test(row.taskId) &&
				Array.isArray(row.targets) &&
				row.targets.some(
					(path: unknown) =>
						typeof path === "string" &&
						path.startsWith(`${stageDirectory("evaluation")}/`),
				)
			)
				closed.add(row.taskId.toUpperCase());
			else if (row?.action === "feature-start" && /^F\d+$/i.test(row.taskId))
				closed.delete(row.taskId.toUpperCase());
		} catch {
			// An interrupted audit append can leave a partial line.
		}
	}
	if (closedId) closed.add(closedId.toUpperCase());
	for (const id of passedEvaluations(root).keys()) closed.add(id);
	return closed;
}

export function nextBacklogFeature(root: string, closedId?: string) {
	const closed = closedFeatures(root, closedId);
	const entries = backlogItems(root);
	const done = new Set(
		entries.filter((entry) => entry.done).map((entry) => entry.id),
	);
	const finished = (id: string) => done.has(id) || closed.has(id);
	const listed = new Set(entries.map((entry) => entry.id));
	const paused = unlistedPause(root, new Set([...listed, ...closed]));
	if (paused) return paused;
	const open = entries.filter((entry) => !finished(entry.id));
	// A feature waits for the listed features it depends on. If every open
	// one waits (a cycle), the first stays next so work never stalls.
	const next =
		open.find((entry) =>
			entry.depends.every((dep) => !listed.has(dep) || finished(dep)),
		) ?? open[0];
	return next && { id: next.id, name: next.name };
}

function readdirSafe(path: string) {
	try {
		return readdirSync(path, { withFileTypes: true });
	} catch {
		return [];
	}
}

// Digested inputs and the baseline can describe the same feature.
export function backlogItems(root: string) {
	const baseline = readOptional(join(root, baselineDocument));
	const sources = [
		readOptional(join(root, inputBacklog)),
		sectionBodies(baseline).get(backlogSection) ?? "",
	];
	const items = new Map<
		string,
		ReturnType<typeof backlogEntries>[number] & { aliases?: string[] }
	>();
	for (const item of sources.flatMap(backlogEntries)) {
		const first = items.get(item.id);
		if (first) {
			first.done ||= item.done;
			first.depends = [...new Set([...first.depends, ...item.depends])];
			if (item.name !== first.name && !first.aliases?.includes(item.name))
				first.aliases = [...(first.aliases ?? []), item.name];
		} else {
			items.set(item.id, item);
		}
	}
	return [...items.values()];
}

function backlogTableCells(line: string, isBullet: boolean): string[] {
	// GFM rows may leave out the edge pipes, as the Migration backlog may. A
	// bullet's own | belongs to its name, not to a table.
	return !isBullet && line.includes("|")
		? tableCells(`|${line.trim().replace(/^\||\|$/g, "")}|`)
		: [];
}

// Backlog features: a table row or a bullet that starts with its F-number.
// An F-number mentioned inside another feature's text is not an entry.
export function backlogEntries(content: string) {
	const entries: {
		id: string;
		name: string;
		done: boolean;
		depends: string[];
	}[] = [];
	let statusColumn = -1;
	let dependsColumn = -1;
	// An example (- F099: Example) in a fence or a comment is not an entry.
	for (const { line: raw, fenced } of markdownLines(stripComments(content))) {
		if (fenced) continue;
		const line = raw.replace(/\r$/, "");
		const bullet =
			/^\s*[-*]\s+(?:\[([ xX])\]\s+)?(F\d+)\s*(?:[:–—-]\s*|\s+)(.+)$/i.exec(
				line,
			);
		const cells = backlogTableCells(line, Boolean(bullet));
		if (/^id$/i.test(cells[0] ?? "")) {
			statusColumn = cells.findIndex((cell) => /^status$/i.test(cell));
			dependsColumn = cells.findIndex((cell) =>
				/^depends(?: on)?$/i.test(cell),
			);
			continue;
		}
		const id = (cells[0] ?? bullet?.[2])?.toUpperCase();
		const name = cells[1] ?? bullet?.[3]?.trim();
		const status = cells[statusColumn] ?? "";
		if (id && /^F\d+$/.test(id) && name)
			entries.push({
				id,
				name,
				depends: (
					(dependsColumn > 0 ? cells[dependsColumn] : "")?.match(
						/\bF\d+\b/gi,
					) ?? []
				).map((dep) => dep.toUpperCase()),
				done: /^[xX]$/.test(bullet?.[1] ?? "") || doneStatus.test(status),
			});
	}
	return entries;
}

function setBacklogStatus(
	content: string,
	id: string,
	status: "done" | "open",
	visible = content,
): string {
	let statusColumn = -1;
	const mark = (line: string) => {
		const bullet = /^(\s*[-*]\s+)(?:\[([ xX])\]\s+)?(F\d+)\b(.*)$/i.exec(line);
		if (bullet) {
			if (
				bullet[3]?.toUpperCase() !== id ||
				(status === "open" && !/^[xX]$/.test(bullet[2] ?? ""))
			)
				return line;
			return `${bullet[1]}[${status === "done" ? "x" : " "}] ${bullet[3]}${bullet[4]}`;
		}
		const cells = backlogTableCells(line, false);
		if (/^id$/i.test(cells[0] ?? "")) {
			statusColumn = cells.findIndex((cell) => /^status$/i.test(cell));
			return line;
		}
		if (cells[0]?.toUpperCase() === id) {
			if (statusColumn < 1 || statusColumn >= cells.length) return line;
			if (status === "open" && !doneStatus.test(cells[statusColumn] ?? ""))
				return line;
			cells[statusColumn] = status;
			const formatted = cells
				.map((cell) => cell.replaceAll("|", "\\|"))
				.join(" | ");
			const outerPipes = /^\s*\|/.test(line) && /\|\s*$/.test(line);
			return outerPipes ? `| ${formatted} |` : formatted;
		}
		return line;
	};
	// Keep Windows line endings: mark the line without its \r. A fenced
	// example is not an entry.
	return markdownLines(visible)
		.map(({ line, start, fenced }) => {
			const raw = content.slice(start, start + line.length);
			if (fenced || !line.trim()) return raw;
			return raw.endsWith("\r") ? `${mark(raw.slice(0, -1))}\r` : mark(raw);
		})
		.join("\n");
}

// Mark a closed feature in the committed backlog, so a fresh clone (no local
// audit) does not pick it again. A table without a Status column stays as is.
export function markBacklogClosed(content: string, id: string): string {
	return setBacklogStatus(content, id, "done");
}

export function markBacklogOpen(content: string, id: string): string {
	return setBacklogStatus(content, id, "open");
}

export function markBaselineBacklogOpen(content: string, id: string): string {
	const visible = stripComments(content, true);
	const headings = markdownLines(visible).filter(
		({ line, fenced }) => !fenced && line.startsWith("## "),
	);
	const section = headings.findLastIndex(
		({ line }) => line.slice(3).trim() === backlogSection,
	);
	const heading = headings[section];
	if (!heading) return content;
	const start = heading.start + heading.line.length + 1;
	const end = headings[section + 1]?.start ?? content.length;
	const body = setBacklogStatus(
		content.slice(start, end),
		id,
		"open",
		visible.slice(start, end),
	);
	return content.slice(0, start) + body + content.slice(end);
}

export function pendingInputs(root: string): InputFingerprint[] {
	try {
		const folder = join(root, inputsDirectory);
		return changedInputs(
			readOptional(join(root, inputIndex))
				.split(/\r?\n/)
				.filter((line) => validDigestDate(tableCells(line)[3]))
				.join("\n"),
			fingerprints(folder),
			folder,
		).sort((a, b) => a.file.localeCompare(b.file));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function inputChangeLine(root: string): string | undefined {
	const count = pendingInputs(root).length;
	if (!count) return undefined;
	return count === 1
		? "1 input file is new or changed since the last digest; ask the user whether to digest it."
		: count +
				" input files are new or changed since the last digest; ask the user whether to digest them.";
}

function indexedInputs(root: string) {
	return readOptional(join(root, inputIndex))
		.split(/\r?\n/)
		.map(tableCells)
		.filter((cells) => /^[a-f0-9]{12}$/i.test(cells[1] ?? ""))
		.map(([file = "", ...cells]) => [inputName(file), ...cells]);
}

function validDigestDate(value?: string): boolean {
	return /^digested:\s*\d{4}-\d{2}-\d{2}$/.test(value ?? "");
}

// With `current`, a file edited since its digest is not counted.
export function digestedFiles(root: string, current = false): Set<string> {
	const stale = new Set(
		current ? pendingInputs(root).map(({ file }) => sameForm(file)) : [],
	);
	return new Set(
		indexedInputs(root).flatMap(([file, , , date]) =>
			file && validDigestDate(date) && !stale.has(file) ? [file] : [],
		),
	);
}

export function initialInputsForPhase(feature: Feature | undefined): string[] {
	return feature && featureOrder.some((phase) => phase === feature.phase)
		? (feature.initialInputFiles ?? [])
		: [];
}

export function pendingInitialInputs(
	root: string,
	files: readonly string[],
): string[] {
	if (!files.length) return [];
	const digested = digestedFiles(root);
	return pendingInputs(root)
		.map(({ file }) => file)
		.filter((file) => files.includes(file) && !digested.has(sameForm(file)));
}

function sourceRows(root: string) {
	const features = new Set(backlogItems(root).map((entry) => entry.id));
	return markdownLines(stripComments(readOptional(join(root, sourceMap)), true))
		.flatMap(({ line, fenced }) => (fenced ? [] : [tableCells(line)]))
		.filter(([id, file, heading, target, reason]) =>
			Boolean(
				id &&
					/^SRC-\d+$/i.test(id) &&
					file &&
					heading &&
					target &&
					(/^F\d+$/i.test(target)
						? features.has(target.toUpperCase())
						: /^out[ -]of[ -]scope$/i.test(target) && reason),
			),
		)
		.map(([id = "", file = "", ...cells]) => [id, inputName(file), ...cells]);
}

export function inputSources(root: string, featureId: string) {
	const rows = sourceRows(root);
	return {
		used: rows.filter((row) => row[3]?.toUpperCase() === featureId),
		skipped: rows.filter((row) => row[3]?.toUpperCase() !== featureId),
	};
}

// One SRC id on two rows makes a citation ambiguous: name both rows.
export function duplicateSourceIds(root: string): string[] {
	const byId = new Map<string, string[][]>();
	for (const row of sourceRows(root)) {
		const id = row[0]?.toUpperCase() ?? "";
		byId.set(id, [...(byId.get(id) ?? []), row]);
	}
	return [...byId].flatMap(([id, rows]) =>
		rows.length > 1
			? [
					`${id} is used by more than one row (${rows.map(([, file, heading]) => `${file} ${heading}`).join("; ")})`,
				]
			: [],
	);
}

export function unmappedHeadings(root: string, docs = false): string[] {
	const rows = sourceRows(root);
	const missing = (file: string, headings: string[], copy = file) =>
		headings
			.filter(
				(heading) =>
					!rows.some(
						([, source, label]) =>
							(source === sameForm(file) || source === sameForm(copy)) &&
							plainHeading(label) === plainHeading(heading),
					),
			)
			.map((heading) => `${file} ${heading}`);
	const unmapped = indexedInputs(root).flatMap(([file, , path, date]) => {
		if (!file || !validDigestDate(date)) return [];
		if (
			!path ||
			sameForm(path) !== `${digestDirectory}/${file}.md` ||
			file.split("/").includes("..") ||
			file.includes("\\")
		)
			return [
				`${file} (its digest path must be ${digestDirectory}/${file}.md)`,
			];
		const digest = readOptional(join(root, path));
		const headings = digestHeadings(digest);
		if (!headings.length)
			return [`${file} (missing Source Headings in digest)`];
		return missing(file, headings);
	});
	return [
		...duplicateSourceIds(root),
		...unmapped,
		...(docs
			? docsSourceHeadings(root).flatMap(({ file, headings, copy }) =>
					headings.length
						? missing(file, headings, copy)
						: [
								`${file} (convert to Markdown or add Source Headings in its digest)`,
							],
				)
			: []),
	];
}

function digestHeadings(content: string): string[] {
	return markdownLines(
		sectionBodies(content).get("Source Headings") ?? "",
	).flatMap(({ line, fenced }) =>
		fenced
			? []
			: (/^\s*(?:[-*+]|\d+[.)])\s+(.+)\r?$/.exec(line)?.[1]?.trim() ?? []),
	);
}

function docsSourceHeadings(root: string) {
	const folder = join(root, baselineSources);
	// readdir order depends on the file system; report sources in name order.
	const files = readdirSafe(folder)
		.filter((entry) => entry.isFile())
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const markdown = files
		.filter(({ name }) => /\.md$/i.test(name))
		.map(({ name }) => {
			const content = readOptional(join(folder, name));
			const file = convertedSourceName(content) ?? name;
			const headingPattern = /\.pdf$/i.test(file)
				? /^## (Page \d+)\s*$/
				: /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*\r?$/;
			const headings = markdownLines(stripComments(content)).flatMap(
				({ line, fenced }, index, lines) => {
					if (fenced) return [];
					const heading = headingPattern.exec(line)?.[1]?.trim();
					// One line of text underlined with === or --- is a heading too.
					const underlined =
						/^ {0,3}(?:=+|-{2,})\s*$/.test(lines[index + 1]?.line ?? "") &&
						/^ {0,3}[^\s#>|=*+-]/.test(line) &&
						!lines[index - 1]?.line.trim() &&
						!/\.pdf$/i.test(file);
					return heading ?? (underlined ? line.trim() : []);
				},
			);
			return {
				file,
				copy: name,
				headings: headings.length ? headings : ["Whole document"],
			};
		});
	for (const { name } of files) {
		if (
			!/\.(?:pdf|docx)$/i.test(name) ||
			markdown.some(({ file }) => file === name)
		)
			continue;
		const digest = readOptional(join(root, digestDirectory, `${name}.md`));
		markdown.push({ file: name, copy: name, headings: digestHeadings(digest) });
	}
	return markdown;
}

export function inputResearchGuide(): string {
	return (
		"Read only the input digests under " +
		digestDirectory +
		"/ and the decided features in " +
		inputBacklog +
		". Cite the relevant rows in " +
		sourceMap +
		". Read original inputs only for the first digest or when the user explicitly asks for a refresh."
	);
}

export function initialDigestGuide(root: string, featureId: string): string {
	const key = sha256(featureId);
	const marker = join(ensureRuntimeDir(root), `digest-guide-${key}`);
	try {
		writeFileSync(marker, "", { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return "trume: Initial input digests are still pending. Follow the Research skill’s input digest guide.";
	}
	const trume = trumeCommand();
	return (
		"Digest the original inputs once at the start of the first feature. Run " +
		trume +
		" inputs changed to get the hash prefixes and use " +
		trume +
		" docs read for PDF or DOCX. For each input write " +
		digestDirectory +
		"/<file name with its extension>.md with requirements and rules, screens and data, open questions, page and heading citations, and a ## Source Headings bullet list (use a page or Whole document if unheaded). Write " +
		inputBacklog +
		" as a table ID | Feature | Status | Inputs with F-numbered features, Status open, and their inputs. In " +
		sourceMap +
		" use a table with ID | File | Heading | Target | Reason. Give each heading a SRC-n ID and map it to a backlog feature or out of scope with a reason. Update " +
		inputIndex +
		" last with File | SHA-256 (first 12) | Digest path | Digested and a digested: YYYY-MM-DD value in each row."
	);
}
