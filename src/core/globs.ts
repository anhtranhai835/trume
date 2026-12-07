const normalizeGlobPath = (value: string) =>
	value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

// Windows checkouts treat src/Auth and src/auth as the same folder.
const pathKey = (value: string) => {
	const path = normalizeGlobPath(value);
	return process.platform === "win32" ? path.toLowerCase() : path;
};

function globToRegExp(pattern: string): RegExp {
	const normalized = normalizeGlobPath(pattern);
	let source = "^";
	for (let i = 0; i < normalized.length; ) {
		if (normalized.startsWith("**/", i)) {
			source += "(?:.+/)?";
			i += 3;
		} else if (normalized.startsWith("/**/", i)) {
			source += "(?:/|/.+/)";
			i += 4;
		} else if (normalized.startsWith("/**", i) && i + 3 === normalized.length) {
			source += "/.*";
			i += 3;
		} else if (normalized.startsWith("**", i)) {
			source += ".*";
			i += 2;
		} else if (normalized[i] === "*") {
			source += "[^/]*";
			i++;
		} else if (normalized[i] === "?") {
			source += "[^/]";
			i++;
		} else {
			source += normalized.charAt(i).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			i++;
		}
	}
	source += "$";
	return new RegExp(source, process.platform === "win32" ? "i" : "");
}

export function matchesGlob(relativePath: string, pattern: string): boolean {
	return globToRegExp(pattern).test(normalizeGlobPath(relativePath));
}

export function matchesAnyGlob(
	relativePath: string,
	patterns: readonly string[],
): boolean {
	return patterns.some((pattern) => matchesGlob(relativePath, pattern));
}

// A plan task's Files entry is a file, a folder (`src/auth/`) or a glob.
export function plannedFile(path: string, files: readonly string[]): boolean {
	return (
		matchesAnyGlob(path, files) ||
		files.some(
			(entry) =>
				normalizeGlobPath(entry).endsWith("/") &&
				pathKey(path).startsWith(pathKey(entry)),
		)
	);
}

const openEntry = (entry: string) =>
	/[*?[{]/.test(entry) || entry.endsWith("/");

const fixedPrefix = (entry: string) => entry.split(/[*?[{]/)[0] ?? "";

// Two Files entries may name the same file. Two folders or globs overlap when
// one's fixed prefix contains the other's, which may over-report but never
// misses a shared file.
export function plannedFilesOverlap(rawA: string, rawB: string): boolean {
	// "./src/auth/**" and "src/auth/**" name the same files.
	const [a, b] = [pathKey(rawA), pathKey(rawB)];
	if (a === b) return true;
	if (!openEntry(a) || !openEntry(b)) {
		// The matcher does not expand braces or character classes. Use the
		// pattern's literal prefix to avoid scheduling conflicting writers.
		if (/[{[]/.test(a)) return b.startsWith(fixedPrefix(a));
		if (/[{[]/.test(b)) return a.startsWith(fixedPrefix(b));
		return plannedFile(a, [b]) || plannedFile(b, [a]);
	}
	const [pa, pb] = [fixedPrefix(a), fixedPrefix(b)];
	return pa.startsWith(pb) || pb.startsWith(pa);
}
