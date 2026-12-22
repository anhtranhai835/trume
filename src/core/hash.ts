import { createHash } from "node:crypto";

export function sha256(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

// Git can rewrite a text file's line endings on checkout (core.autocrlf), so
// the LF and CRLF forms of the same text both match. Binary content does not.
// `expected` may be only the start of a hash, as in the input index.
export function matchesHash(
	content: Buffer | string,
	expected: string,
): boolean {
	if (!expected) return false;
	if (sha256(content).startsWith(expected)) return true;
	const text = Buffer.from(content).toString("latin1");
	if (text.includes("\0")) return false;
	const lf = text.replaceAll("\r\n", "\n");
	return [lf, lf.replaceAll("\n", "\r\n")].some((form) =>
		sha256(Buffer.from(form, "latin1")).startsWith(expected),
	);
}
