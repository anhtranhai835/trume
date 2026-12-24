export const convertedMarker = "<!-- Converted from ";

export function convertedSourceName(markdown: string): string | undefined {
	return /^<!-- Converted from (.+?\.(?:pdf|docx)) by trume docs read --markdown\./i.exec(
		markdown,
	)?.[1];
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
