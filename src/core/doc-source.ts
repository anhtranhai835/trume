export const convertedMarker = "<!-- Converted from ";

export function convertedSourceName(markdown: string): string | undefined {
	return /^<!-- Converted from (.+?\.(?:pdf|docx)) by trume docs read --markdown\./i.exec(
		markdown,
	)?.[1];
}
