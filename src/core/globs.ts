const normalizeGlobPath = (value: string) =>
	value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

// Git for Windows treats backslashes in glob pathspecs as path separators.
export const escapeGitGlob = (path: string) =>
	path.replaceAll("\\", "\\\\").replace(/[[*?]/g, "[$&]");

// Windows checkouts treat src/Auth and src/auth as the same folder.
const pathKey = (value: string) => {
	const path = normalizeGlobPath(value);
	return process.platform === "win32" ? path.toLowerCase() : path;
};

function findBraceGroup(
	pattern: string,
	start: number,
): { parts: string[]; end: number } | undefined {
	const parts: string[] = [];
	let depth = 0;
	let partStart = start + 1;
	for (let i = start + 1; i < pattern.length; i++) {
		const char = pattern[i];
		if (char === "{") depth++;
		else if (char === "}") {
			if (depth === 0) {
				parts.push(pattern.slice(partStart, i));
				return parts.length > 1 ? { parts, end: i } : undefined;
			}
			depth--;
		} else if (char === "," && depth === 0) {
			parts.push(pattern.slice(partStart, i));
			partStart = i + 1;
		}
	}
	return undefined;
}

export function expandGlobBraces(pattern: string): string[] {
	const normalized = normalizeGlobPath(pattern);
	for (
		let start = normalized.indexOf("{");
		start !== -1;
		start = normalized.indexOf("{", start + 1)
	) {
		const group = findBraceGroup(normalized, start);
		if (group)
			return group.parts.flatMap((part) =>
				expandGlobBraces(
					`${normalized.slice(0, start)}${part}${normalized.slice(group.end + 1)}`,
				),
			);
	}
	return [normalized];
}

function readCharClass(
	pattern: string,
	start: number,
): { source: string; end: number } | undefined {
	const negated = pattern[start + 1] === "!" || pattern[start + 1] === "^";
	const bodyStart = start + (negated ? 2 : 1);
	const end = pattern.indexOf("]", bodyStart);
	if (end <= bodyStart) return undefined;
	const body = pattern.slice(bodyStart, end).replaceAll("\\", "\\\\");
	const source = `(?!\\/)[${negated ? "^" : ""}${body}]`;
	try {
		new RegExp(source);
		return { source, end };
	} catch {
		return undefined;
	}
}

function globToSource(normalized: string, literalBrackets: boolean): string {
	let source = "";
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
		} else if (normalized[i] === "{") {
			const group = findBraceGroup(normalized, i);
			if (group) {
				source += `(?:${group.parts.map((part) => globToSource(part, literalBrackets)).join("|")})`;
				i = group.end + 1;
			} else {
				source += "\\{";
				i++;
			}
		} else if (normalized[i] === "[" && !literalBrackets) {
			const charClass = readCharClass(normalized, i);
			if (charClass) {
				source += charClass.source;
				i = charClass.end + 1;
			} else {
				source += "\\[";
				i++;
			}
		} else {
			source += normalized.charAt(i).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			i++;
		}
	}
	return source;
}

export function matchesGlob(relativePath: string, pattern: string): boolean {
	if (pathKey(relativePath) === pathKey(pattern)) return true;
	const path = normalizeGlobPath(relativePath);
	const normalized = normalizeGlobPath(pattern);
	const source = globToSource(normalized, false);
	const alternatives = normalized.includes("[")
		? `${source}|${globToSource(normalized, true)}`
		: source;
	return new RegExp(
		`^(?:${alternatives})$`,
		process.platform === "win32" ? "i" : "",
	).test(path);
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
		return plannedFile(a, [b]) || plannedFile(b, [a]);
	}
	const [pa, pb] = [fixedPrefix(a), fixedPrefix(b)];
	return pa.startsWith(pb) || pb.startsWith(pa);
}
