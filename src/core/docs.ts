// `trume docs read --markdown`: Markdown copies of the Spec-docs sources, so the
// Baseline step can cite pages (pdf) and headings (docx). Loaded only by the
// `docs` command, because these libraries are far larger than the hooks.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import mammoth from "mammoth";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { extractText, getDocumentProxy } from "unpdf";
import { baselineSources, inputsDirectory } from "./layout.ts";
import { writeAtomic } from "./state.ts";

type Conversion = {
	markdown: string;
	summary: string;
	warnings: string[];
};

type DocxElement = {
	type: string;
	children?: DocxElement[];
	isHeader?: boolean;
};

function withTableHeaders(element: DocxElement): DocxElement {
	// GFM needs exactly one heading row, even when Word marks zero or several.
	if (element.type === "table") {
		element.children?.forEach((row, index) => {
			if (row.type === "tableRow") row.isHeader = index === 0;
		});
	}
	element.children?.forEach(withTableHeaders);
	return element;
}

async function convertDocx(path: string): Promise<Conversion> {
	const { value, messages } = await mammoth.convertToHtml(
		{ path },
		{
			convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
			transformDocument: withTableHeaders,
		},
	);
	const turndown = new TurndownService({
		headingStyle: "atx",
		bulletListMarker: "-",
	});
	turndown.use(gfm);
	// GFM has no merged or nested cells; keep those tables as HTML.
	turndown.addRule("complexDocxTable", {
		filter: (node) =>
			node.nodeName === "TABLE" &&
			Boolean(node.querySelector("[colspan], [rowspan], table table")),
		replacement: (_, node) =>
			`\n\n${node.outerHTML.replace(/<img\b[^>]*>/gi, "[image]")}\n\n`,
	});
	turndown.addRule("docxTableCell", {
		filter: ["td", "th"],
		replacement: (content, node) => {
			// Word wraps cell text in paragraphs, but GFM needs one line per row.
			const text = content
				.trim()
				.replace(/[ \t]*\n\s*/g, "<br>")
				.replaceAll("|", "\\|");
			return `${node.previousSibling ? " " : "| "}${text} |`;
		},
	});
	turndown.addRule("imagePlaceholder", {
		filter: "img",
		replacement: () => "[image]",
	});
	return {
		markdown: turndown.turndown(value),
		summary: `${value.match(/<h[1-6][\s>]/g)?.length ?? 0} headings`,
		warnings: messages
			.filter(({ type }) => type === "warning")
			.slice(0, 5)
			.map(({ message }) => message),
	};
}

async function convertPdf(path: string): Promise<Conversion> {
	const pdf = await getDocumentProxy(new Uint8Array(readFileSync(path)), {
		verbosity: 0,
	});
	try {
		const { text, totalPages } = await extractText(pdf, { mergePages: false });
		const pages = text.map((page) => page.trim());
		return {
			markdown: pages
				.map(
					(page, index) =>
						`## Page ${index + 1}\n\n${page || "_(no text on this page)_"}`,
				)
				.join("\n\n"),
			summary: `${totalPages} pages`,
			warnings: pages.some(Boolean)
				? []
				: ["no text layer (scanned PDF?); OCR is not supported"],
		};
	} finally {
		await pdf.loadingTask.destroy();
	}
}

function format(path: string): ".docx" | ".pdf" | undefined {
	const ext = extname(path).toLowerCase();
	if (ext === ".docx" || ext === ".pdf") return ext;
}

function stem(path: string): string {
	return basename(path, extname(path));
}

// a.docx next to a.pdf → a.docx.md and a.pdf.md, so neither copy overwrites the other.
function copyPath(source: string): string {
	const folder = dirname(source);
	const name = basename(source);
	const key = stem(name).toLowerCase();
	// spec.pdf.docx would land on spec.pdf.md, which spec.pdf may use. A case
	// sensitive checkout may hold both guide.pdf and guide.PDF.
	const clash = readdirSync(folder).some((other) => {
		const theirs = other.toLowerCase();
		return (
			other !== name &&
			Boolean(format(other)) &&
			(stem(theirs) === key || theirs === key)
		);
	});
	return join(folder, `${clash ? name : stem(name)}.md`);
}

// Word headings may come out bold (**Requirements**) or escaped
// (1\. Scope): compare plain text. __Bold__ loses its markers; user_id
// keeps its underscore.
export const plainHeading = (text = "") =>
	text
		.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1")
		.replace(/[*`]/g, "")
		.replace(/(^|\W)_+|_+(?=\W|$)/g, "$1")
		.trim()
		.toLowerCase();

const convertedMarker = "<!-- Converted from ";

function within(directory: string, file: string) {
	const rel = relative(directory, file);
	return (
		rel === "" ||
		(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
	);
}

async function readDocument(cwd: string, args: readonly string[]) {
	const [name, flag, selection] = args;
	const path = name && resolve(cwd, name);
	const type = path && format(path);
	if (
		!path ||
		!type ||
		args.length > 3 ||
		(flag &&
			(!selection ||
				(type === ".pdf"
					? flag !== "--page" || !/^[1-9]\d*$/.test(selection)
					: flag !== "--heading")))
	)
		return {
			code: 2,
			lines: [
				"Usage: trume docs read <file.pdf> [--page N] | trume docs read <file.docx> [--heading text]",
			],
		};
	try {
		const converted =
			type === ".docx" ? await convertDocx(path) : await convertPdf(path);
		if (!selection)
			return { code: 0, lines: [converted.markdown, ...converted.warnings] };
		const target = flag === "--page" ? `Page ${selection}` : selection;
		const headings = [...converted.markdown.matchAll(/^(#{1,6}) +(.+?)\s*$/gm)];
		const index = headings.findIndex(
			(heading) => plainHeading(heading[2]) === plainHeading(target),
		);
		const match = headings[index];
		if (!match)
			return { code: 1, lines: [`No section named "${target}" in ${name}.`] };
		const level = match[1]?.length ?? 0;
		// A page ends at the next page, not at a heading inside the page.
		const next = headings
			.slice(index + 1)
			.find((heading) =>
				flag === "--page"
					? /^page \d+$/.test(plainHeading(heading[2]))
					: (heading[1]?.length ?? 0) <= level,
			);
		return {
			code: 0,
			lines: [
				converted.markdown.slice(match.index, next?.index).trim(),
				...converted.warnings,
			],
		};
	} catch (error) {
		return {
			code: 1,
			lines: [
				`✗ ${name}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}
}

export async function runDocs(
	root: string,
	cwd: string,
	args: readonly string[],
): Promise<{ code: number; lines: string[] }> {
	const [command, ...options] = args;
	const markdown = options[0] === "--markdown";
	if (command === "read" && !markdown) return readDocument(cwd, options);
	const convertOptions = options.slice(1);
	if (
		command !== "read" ||
		convertOptions.some((arg) => arg.startsWith("-") && arg !== "--force")
	) {
		return {
			code: 2,
			lines: [
				"Usage: trume docs read <file> [--page N | --heading text]",
				"       trume docs read --markdown [path ...] [--force]",
			],
		};
	}
	const force = convertOptions.includes("--force");
	const paths = convertOptions.filter((arg) => arg !== "--force");
	const targets = paths.length
		? paths.map((path) => resolve(cwd, path))
		: [join(root, baselineSources)];
	const lines: string[] = [];
	let code = 0;
	const display = (path: string) =>
		relative(root, path).split(sep).join("/") || ".";
	const fail = (path: string, error: unknown) => {
		lines.push(
			`✗ ${display(path)}: ${error instanceof Error ? error.message : String(error)}`,
		);
		code = 1;
	};

	const folders: string[] = [];
	const sources = new Set<string>();
	for (const path of targets) {
		try {
			const entry = statSync(path, { throwIfNoEntry: false });
			if (!entry) {
				// A missing default folder just means nothing was added yet.
				if (paths.length) fail(path, "no such file or folder");
				else folders.push(path);
			} else if (entry.isDirectory()) {
				folders.push(path);
				for (const file of readdirSync(path, { withFileTypes: true })) {
					if (file.isFile() && format(file.name))
						sources.add(join(path, file.name));
				}
			} else if (format(path)) {
				sources.add(path);
			} else {
				fail(path, "not a .docx or .pdf file");
			}
		} catch (error) {
			fail(path, error);
		}
	}

	for (const path of sources) {
		try {
			const output = copyPath(path);
			const inputs = join(root, inputsDirectory);
			const actualInputs =
				statSync(inputs, { throwIfNoEntry: false }) && realpathSync(inputs);
			if (
				within(inputs, output) ||
				(actualInputs && within(actualInputs, realpathSync(dirname(output))))
			) {
				fail(
					path,
					"input documents are read-only. Use trume docs read to view them.",
				);
				continue;
			}
			const copy = statSync(output, { throwIfNoEntry: false });
			const existing = copy ? readFileSync(output, "utf8") : "";
			// Up to date only when this very source made the copy: a .pdf that
			// replaced the .docx of the same name still needs converting.
			if (
				!force &&
				copy &&
				existing.startsWith(`${convertedMarker}${basename(path)} by `) &&
				copy.mtimeMs > statSync(path).mtimeMs
			) {
				lines.push(`– skipped ${display(path)} (up to date)`);
				continue;
			}
			// A Markdown file without the converter header was written by hand.
			if (!force && copy && !existing.startsWith(convertedMarker)) {
				lines.push(
					`– skipped ${display(path)} (${display(output)} was not converted by trume; use --force to replace it)`,
				);
				continue;
			}
			const converted =
				format(path) === ".docx"
					? await convertDocx(path)
					: await convertPdf(path);
			const header = `${convertedMarker}${basename(path)} by trume docs read --markdown. Do not edit; rerun the command after changing the source. -->`;
			writeAtomic(output, `${header}\n\n${converted.markdown}\n`);
			lines.push(
				`✓ ${display(path)} → ${display(output)} (${converted.summary})`,
				...converted.warnings.map((warning) => `  ! ${warning}`),
			);
		} catch (error) {
			fail(path, error);
		}
	}

	if (sources.size === 0 && code === 0) {
		for (const folder of folders) {
			lines.push(`– no .docx or .pdf files in ${display(folder)}`);
		}
	}
	return { code, lines };
}
