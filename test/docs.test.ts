import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { runCommand } from "../src/cli/user-commands.ts";
import { plainHeading } from "../src/core/doc-source.ts";
import { runDocs } from "../src/core/docs.ts";
import { unmappedHeadings } from "../src/core/inputs.ts";
import { runCli } from "./fixtures/cli.ts";

const sourcesPath = "trume/00-baseline/sources";
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const relationship =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function docxFixture(merged = false, appendix = false): Promise<Buffer> {
	const zip = new JSZip();
	const paragraph = (text: string, properties = "") =>
		`<w:p>${properties}<w:r><w:t>${text}</w:t></w:r></w:p>`;
	const row = (...cells: string[]) =>
		`<w:tr>${cells.map((text) => `<w:tc>${paragraph(text)}</w:tc>`).join("")}</w:tr>`;
	const table = merged
		? row("Item", "Unit", "Value") +
			`<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${paragraph("Width")}</w:tc><w:tc>${paragraph("42")}</w:tc></w:tr>`
		: row("Item", "Value") + row("Width", "42");
	zip.file(
		"[Content_Types].xml",
		`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
			<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
			<Default Extension="png" ContentType="image/png"/>
			<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
			<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
		</Types>`,
	);
	const rels = (...targets: [type: string, target: string][]) =>
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			${targets.map(([type, target], index) => `<Relationship Id="rId${index + 1}" Type="${relationship}/${type}" Target="${target}"/>`).join("")}
		</Relationships>`;
	zip.file("_rels/.rels", rels(["officeDocument", "word/document.xml"]));
	zip.file(
		"word/_rels/document.xml.rels",
		rels(["numbering", "numbering.xml"], ["image", "media/diagram.png"]),
	);
	if (appendix)
		zip.file(
			"word/media/diagram.png",
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=",
				"base64",
			),
		);
	zip.file(
		"word/numbering.xml",
		`<w:numbering xmlns:w="${word}">
			<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0">
				<w:numFmt w:val="bullet"/><w:lvlText w:val="•"/>
			</w:lvl></w:abstractNum>
			<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
		</w:numbering>`,
	);
	zip.file(
		"word/document.xml",
		`<w:document xmlns:w="${word}" xmlns:r="${relationship}" xmlns:v="urn:schemas-microsoft-com:vml"><w:body>
			${paragraph("2.3 Requirements", '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')}
			${paragraph("Source paragraph.")}
			${appendix ? '<w:p><w:r><w:pict><v:imagedata r:id="rId2"/></w:pict></w:r></w:p>' : ""}
			<w:tbl>${table}</w:tbl>
			${paragraph("First item", '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>')}
			${appendix ? paragraph("Appendix", '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>') : ""}
		</w:body></w:document>`,
	);
	return zip.generateAsync({ type: "nodebuffer" });
}

function pdfFixture(pages: string[]): Buffer {
	const pageIds = pages.map((_, index) => `${4 + 2 * index} 0 R`);
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${pageIds.join(" ")}] /Count ${pages.length} >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		...pages.flatMap((text, index) => {
			const stream = text ? `BT /F1 12 Tf 20 100 Td (${text}) Tj ET\n` : "";
			return [
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * index} 0 R >>`,
				`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
			];
		}),
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = Buffer.byteLength(pdf);
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

let root: string;
const source = (name: string) => join(root, sourcesPath, name);
const read = (name: string) => readFileSync(source(name), "utf8");

async function convert(args: string[] = [], cwd = root) {
	const { code, stdout } = await runCli(cwd, [
		"docs",
		"read",
		"--markdown",
		...args,
	]);
	return { code, output: stdout.replace(/\n$/, "") };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-docs-"));
	mkdirSync(source(""), { recursive: true });
	writeFileSync(join(root, "trume", "project.yaml"), "mode: docs\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("docs read --markdown writes citable Markdown, skips fresh copies and honors --force", async () => {
	const docx = await docxFixture();
	const pdf = pdfFixture(["First page text", "Second page text"]);
	writeFileSync(source("requirements.docx"), docx);
	writeFileSync(source("specification.pdf"), pdf);
	const digests = join(root, "trume/00-baseline/inputs");
	mkdirSync(digests);
	writeFileSync(
		join(digests, "specification.pdf.md"),
		"## Source Headings\n- Page 1\n- Page 2\n",
	);
	expect(unmappedHeadings(root, true)).toEqual([
		"requirements.docx (convert to Markdown or add Source Headings in its digest)",
		"specification.pdf Page 1",
		"specification.pdf Page 2",
	]);
	const mtime = new Date(Date.now() - 10_000);
	for (const path of ["requirements.docx", "specification.pdf"]) {
		utimesSync(source(path), mtime, mtime);
	}

	const first = await convert();
	expect(first.code).toBe(0);
	expect(first.output).toContain(
		`✓ ${sourcesPath}/requirements.docx → ${sourcesPath}/requirements.md (1 headings)`,
	);
	expect(first.output).toContain(
		`✓ ${sourcesPath}/specification.pdf → ${sourcesPath}/specification.md (2 pages)`,
	);
	const docxMarkdown = read("requirements.md");
	expect(docxMarkdown.split("\n")[0]).toBe(
		"<!-- Converted from requirements.docx by trume docs read --markdown. Do not edit; rerun the command after changing the source. -->",
	);
	expect(docxMarkdown).toContain("# 2.3 Requirements");
	expect(docxMarkdown).toContain("Source paragraph.");
	expect(docxMarkdown).toContain(
		"| Item | Value |\n| --- | --- |\n| Width | 42 |",
	);
	expect(docxMarkdown).toMatch(/^- +First item$/m);
	const pdfMarkdown = read("specification.md");
	expect(pdfMarkdown).toContain("## Page 1\n\nFirst page text");
	expect(pdfMarkdown).toContain("## Page 2\n\nSecond page text");

	const rerun = await convert();
	expect(rerun.code).toBe(0);
	expect(rerun.output).toContain(
		`– skipped ${sourcesPath}/requirements.docx (up to date)`,
	);
	expect(rerun.output).toContain(
		`– skipped ${sourcesPath}/specification.pdf (up to date)`,
	);

	writeFileSync(source("requirements.md"), "modified copy");
	writeFileSync(source("specification.md"), "modified copy");
	const forced = await convert(["--force"]);
	expect(forced).toEqual(first);
	expect(read("requirements.md")).toBe(docxMarkdown);
	expect(read("specification.md")).toBe(pdfMarkdown);
	expect(readFileSync(source("requirements.docx")).equals(docx)).toBe(true);
	expect(readFileSync(source("specification.pdf")).equals(pdf)).toBe(true);

	writeFileSync(source("specification.pdf"), pdfFixture(["Replacement text"]));
	utimesSync(source("specification.pdf"), mtime, mtime);
	expect((await convert()).code).toBe(0);
	expect(read("specification.md")).toContain("Replacement text");
});

test("reads selected input pages and headings without writing Markdown copies", async () => {
	const inputs = "trume/00-inputs";
	mkdirSync(join(root, inputs));
	const pdf = `${inputs}/brief.pdf`;
	const docx = `${inputs}/requirements.docx`;
	writeFileSync(
		join(root, pdf),
		pdfFixture(["First page text", "Second page text"]),
	);
	writeFileSync(join(root, docx), await docxFixture(false, true));
	const page = await runDocs(root, root, ["read", pdf, "--page", "2"]);
	expect(page).toEqual({ code: 0, lines: ["## Page 2\n\nSecond page text"] });
	const heading = await runDocs(root, root, [
		"read",
		docx,
		"--heading",
		"2.3 Requirements",
	]);
	expect(heading.code).toBe(0);
	expect(heading.lines[0]).toContain("Source paragraph.");
	expect(heading.lines[0]).toContain("[image]");
	expect(heading.lines[0]).not.toContain("Appendix");
	expect((await convert([pdf], root)).code).toBe(1);
	expect(existsSync(join(root, inputs, "brief.md"))).toBe(false);
	expect(existsSync(join(root, inputs, "requirements.md"))).toBe(false);
});

test("docs read --markdown keeps hand-written Markdown and reads a whole page", async () => {
	writeFileSync(source("brief.md"), "# My notes\n");
	writeFileSync(
		source("brief.pdf"),
		pdfFixture(["## Checklist", "Second page text"]),
	);
	const skipped = await convert();
	expect(skipped.output).toContain("was not converted by trume");
	expect(read("brief.md")).toBe("# My notes\n");
	// A heading inside a page does not end the page.
	const page = await runDocs(root, root, [
		"read",
		join(sourcesPath, "brief.pdf"),
		"--page",
		"1",
	]);
	expect(page.lines[0]).toContain("Checklist");
	expect(page.lines[0]).not.toContain("Second page text");
});

test("docs read --markdown continues after a corrupt PDF and exits 1", async () => {
	writeFileSync(source("broken.pdf"), "not a PDF");
	writeFileSync(source("good.docx"), await docxFixture());
	const result = await convert(
		["broken.pdf", "good.docx", "invalid\0.pdf"],
		source(""),
	);
	expect(result.output).toContain("null bytes");
	expect(result.code).toBe(1);
	expect(result.output).toMatch(
		/✗ trume\/00-baseline\/sources\/broken\.pdf: .+/,
	);
	expect(result.output).toContain(`✓ ${sourcesPath}/good.docx`);
	expect(existsSync(source("broken.md"))).toBe(false);
	expect(read("good.md")).toContain("# 2.3 Requirements");
});

test("docs read --markdown resolves explicit paths and separates same-name sources", async () => {
	const folder = join(root, "input");
	mkdirSync(join(folder, "nested"), { recursive: true });
	writeFileSync(join(folder, "brief.docx"), await docxFixture());
	writeFileSync(join(folder, "brief.PDF"), pdfFixture(["", ""]));
	writeFileSync(join(folder, "ignored.txt"), "ignored");
	writeFileSync(join(folder, "nested", "nested.pdf"), pdfFixture(["Nested"]));

	const single = await convert(["brief.docx"], folder);
	expect(single.code).toBe(0);
	expect(single.output).toContain("✓ input/brief.docx → input/brief.docx.md");
	expect(existsSync(join(folder, "brief.PDF.md"))).toBe(false);
	const directory = await convert(["../../input"], source(".."));
	expect(directory.code).toBe(0);
	expect(directory.output).toContain(
		"✓ input/brief.PDF → input/brief.PDF.md (2 pages)",
	);
	expect(directory.output).toContain(
		"  ! no text layer (scanned PDF?); OCR is not supported",
	);
	expect(directory.output).not.toContain("ignored.txt");
	expect(existsSync(join(folder, "brief.md"))).toBe(false);
	expect(existsSync(join(folder, "nested", "nested.md"))).toBe(false);
	expect(readFileSync(join(folder, "brief.PDF.md"), "utf8")).toContain(
		"## Page 1\n\n_(no text on this page)_\n\n## Page 2\n\n_(no text on this page)_",
	);
	expect(readFileSync(join(folder, "brief.docx.md"), "utf8")).toContain(
		"# 2.3 Requirements",
	);
});

test("docs read --markdown keeps sources that differ only in case apart", async () => {
	const folder = join(root, "cases");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "guide.pdf"), pdfFixture(["Lower"]));
	// A case-insensitive file system cannot hold both names.
	if (existsSync(join(folder, "GUIDE.PDF"))) return;
	writeFileSync(join(folder, "guide.PDF"), pdfFixture(["Upper"]));
	expect((await convert(["../../cases"], source(".."))).code).toBe(0);
	expect(readFileSync(join(folder, "guide.pdf.md"), "utf8")).toContain("Lower");
	expect(readFileSync(join(folder, "guide.PDF.md"), "utf8")).toContain("Upper");
});

test("docs read --markdown gives a nested extension its own Markdown copy", async () => {
	const folder = join(root, "specs");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "spec.pdf"), pdfFixture(["PDF"]));
	writeFileSync(join(folder, "spec.docx"), await docxFixture());
	writeFileSync(join(folder, "spec.pdf.docx"), await docxFixture());
	expect((await convert(["../../specs"], source(".."))).code).toBe(0);
	for (const name of ["spec.pdf.md", "spec.docx.md", "spec.pdf.docx.md"])
		expect(existsSync(join(folder, name))).toBe(true);
});

test("docs read --markdown redoes a copy made from a replaced source of the same name", async () => {
	writeFileSync(source("spec.docx"), await docxFixture());
	expect((await convert()).code).toBe(0);
	rmSync(source("spec.docx"));
	writeFileSync(source("spec.pdf"), pdfFixture(["From the PDF"]));
	const old = new Date(Date.now() - 60_000);
	utimesSync(source("spec.pdf"), old, old);
	const rerun = await convert();
	expect(rerun.output).toContain(
		`✓ ${sourcesPath}/spec.pdf → ${sourcesPath}/spec.md`,
	);
	expect(read("spec.md")).toContain("From the PDF");
});

test("heading lookup keeps underscores inside names", () => {
	expect(plainHeading("user_id")).not.toBe(plainHeading("userid"));
	expect(plainHeading("__Requirements__")).toBe("requirements");
	expect(plainHeading("user\\_id")).toBe("user_id");
});

test("docs read --markdown reports an empty sources folder", async () => {
	expect(await convert()).toEqual({
		code: 0,
		output: `– no .docx or .pdf files in ${sourcesPath}`,
	});
});

test("docs read --markdown preserves merged DOCX table cells", async () => {
	writeFileSync(source("merged.docx"), await docxFixture(true));
	expect((await convert()).code).toBe(0);
	expect(read("merged.md")).toContain(
		'<td colspan="2"><p>Width</p></td><td><p>42</p></td>',
	);
});

test("docs read --markdown refuses unknown flags and files it cannot convert", async () => {
	expect((await convert(["--dry-run"])).code).toBe(2);
	expect(
		(await runCli(root, ["docs", "read", "file.pdf", "--heading", "Scope"]))
			.code,
	).toBe(2);
	expect(await runCli(root, ["docs", "read", "missing.pdf"])).toMatchObject({
		code: 1,
		stdout: expect.stringContaining("missing.pdf"),
	});
	expect((await convert(["missing.docx"])).output).toContain(
		"no such file or folder",
	);
	writeFileSync(join(root, "spec.doc"), "old Word file");
	const result = await convert(["spec.doc"]);
	expect(result.code).toBe(1);
	expect(result.output).toContain("spec.doc: not a .docx or .pdf file");
});

test("REQ-1 docs read leaves the process running until a pipe took the whole document", async () => {
	writeFileSync(source("requirements.docx"), await docxFixture());
	const { exitCode } = process;
	const directory = process.cwd();
	const log = spyOn(console, "log").mockImplementation(() => {});
	const exit = spyOn(process, "exit").mockImplementation(() => {
		throw new Error("exit");
	});
	try {
		process.chdir(root);
		await runCommand("docs", ["read", source("requirements.docx")]);
		expect(log.mock.calls.join()).toContain("Source paragraph.");
	} finally {
		process.chdir(directory);
		process.exitCode = exitCode ?? 0;
		log.mockRestore();
		exit.mockRestore();
	}
});
