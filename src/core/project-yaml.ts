import type { HookCli } from "../hooks/types.ts";
import { configPath } from "./project.ts";

type YamlLine = { number: number; indent: number; text: string };

function yamlError(line: number, message: string): never {
	throw new Error(`${configPath} line ${line}: ${message}`);
}

function splitUnquoted(text: string, separator: "#" | ","): string[] {
	const parts: string[] = [];
	let start = 0;
	let quote = "";
	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index);
		const previous = text.charAt(index - 1);
		if (quote) {
			if (
				(quote === '"' && char === "\\") ||
				(quote === "'" && char === "'" && text[index + 1] === "'")
			) {
				index++;
			} else if (char === quote) {
				quote = "";
			}
		} else if (
			(char === '"' || char === "'") &&
			(!previous || /[\s[,=:]/.test(previous))
		) {
			quote = char;
		} else if (char === separator) {
			if (separator === "#") {
				if (!previous || /\s/.test(previous)) return [text.slice(0, index)];
			} else {
				parts.push(text.slice(start, index));
				start = index + 1;
			}
		}
	}
	return [...parts, text.slice(start)];
}

const yamlEntry = /^([\w.-]+|"(?:[^"\\]|\\.)*"):(?:[ \t]+(.*)|$)/;

const yamlKey = (key: string) =>
	key.startsWith('"') ? (JSON.parse(key) as string) : key;

// Edit one scalar in a block map without reserializing the surrounding config.
export function withProjectSetting(
	text: string,
	keys: string[],
	value: string,
): string {
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	let start = 0;
	let end = lines.length;
	for (const [depth, key] of keys.entries()) {
		const indent = "  ".repeat(depth);
		const label = /^[\w.-]+$/.test(key) ? key : JSON.stringify(key);
		let index = start;
		for (; index < end; index++) {
			const line = (lines[index] ?? "").replace(/^\uFEFF/, "");
			const match = line.startsWith(indent)
				? yamlEntry.exec(line.slice(indent.length))
				: null;
			if (match?.[1] && yamlKey(match[1]) === key) break;
		}
		const leaf = depth === keys.length - 1;
		const entry = `${indent}${label}:${leaf ? ` ${JSON.stringify(value)}` : ""}`;
		if (index === end) {
			if (index === lines.length && lines.at(-1) === "") index--;
			lines.splice(index, 0, entry);
			end++;
		} else {
			const line = lines[index] ?? "";
			const [content = ""] = splitUnquoted(line, "#");
			lines[index] =
				`${line.startsWith("\uFEFF") ? "\uFEFF" : ""}${entry}${line.slice(content.trimEnd().length)}`;
		}
		start = index + 1;
		for (let next = start; next < end; next++) {
			const line = lines[next] ?? "";
			if (
				line.trim() &&
				!line.trimStart().startsWith("#") &&
				!line.startsWith(`${indent}  `)
			) {
				end = next;
				break;
			}
		}
	}
	return lines.join(newline);
}

export function withProjectClis(
	text: string,
	clis: readonly HookCli[],
): string {
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const setting = `clis: [${clis.join(", ")}]`;
	const lines = text.split(/\r?\n/);
	const index = lines.findIndex((line) =>
		/^\uFEFF?clis:(?:[ \t]|$)/.test(line),
	);
	const line = lines[index];
	if (line === undefined) {
		return `${text}${text && !text.endsWith("\n") ? newline : ""}${setting}${newline}`;
	}
	const [value = ""] = splitUnquoted(line, "#");
	lines[index] =
		`${line.startsWith("\uFEFF") ? "\uFEFF" : ""}${setting}${line.slice(value.trimEnd().length)}`;
	if (value.trimEnd().endsWith(":")) {
		for (let i = index + 1; i < lines.length; ) {
			const next = lines[i] ?? "";
			if (/^ {2}- /.test(next)) lines.splice(i, 1);
			else if (/^\s*(?:#|$)/.test(next)) i++;
			else break;
		}
	}
	return lines.join(newline);
}

function scalar(text: string, line: number): string | number | boolean | null {
	if (text.startsWith("'")) {
		if (/^'(?:[^']|'')*'$/.test(text)) {
			return text.slice(1, -1).replaceAll("''", "'");
		}
		return yamlError(line, "invalid single-quoted string");
	}
	if (text.startsWith('"')) {
		try {
			return JSON.parse(text) as string;
		} catch {
			return yamlError(line, "invalid double-quoted string");
		}
	}
	if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
		return Number(text);
	}
	if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
	if (!text || /^(null|~)$/i.test(text)) return null;
	if (/^[[\]{}|>&*!%@`]|:(?:\s|$)/.test(text)) {
		return yamlError(line, "unsupported YAML value");
	}
	return text;
}

function listItem(text: string, line: number): string {
	const value = scalar(text.trim(), line);
	if (typeof value !== "string")
		return yamlError(line, "list items must be strings");
	return value;
}

function parseValue(text: string, line: number): unknown {
	if (text === "{}") return {};
	if (!text.startsWith("[")) return scalar(text, line);
	if (!text.endsWith("]")) return yamlError(line, "list is missing ]");
	const items = splitUnquoted(text.slice(1, -1), ",");
	if (!items.at(-1)?.trim()) items.pop();
	return items.map((item) => {
		const value = item.trim();
		if (!/^['"]/.test(value) && /[[\]{}]/.test(value)) {
			return yamlError(line, "list item has an unquoted bracket");
		}
		return listItem(value, line);
	});
}

export function parseProjectYaml(input: string): Record<string, unknown> {
	const lines: YamlLine[] = [];
	for (const [index, raw] of input
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.entries()) {
		const [value = ""] = splitUnquoted(raw, "#");
		const content = value.trimEnd();
		const text = content.trimStart();
		if (!text) continue;
		const indent = content.length - text.length;
		if (/[^ ]/.test(content.slice(0, indent)) || indent % 2 !== 0) {
			yamlError(index + 1, "indent in steps of 2 spaces");
		}
		lines.push({ number: index + 1, indent, text });
	}

	let index = 0;
	function map(indent: number, packageNames = false): Record<string, unknown> {
		const entries = new Map<string, unknown>();
		const seen = new Set<string>();
		while (index < lines.length) {
			const line = lines[index];
			if (!line || line.indent < indent) break;
			if (line.indent !== indent) yamlError(line.number, "invalid indent");
			const [, label, value = ""] = yamlEntry.exec(line.text) ?? [];
			if (!label || (!packageNames && label.startsWith('"')))
				return yamlError(line.number, "expected key: value");
			const key = yamlKey(label);
			if (seen.has(key)) yamlError(line.number, `duplicate key ${key}`);
			seen.add(key);
			index++;
			const next = lines[index];
			if (value || !next || next.indent <= indent) {
				// `commands:` left with no lines under it means the same as no
				// `commands:` at all, so its defaults apply.
				if (value) entries.set(key, parseValue(value, line.number));
				continue;
			}
			if (next.indent !== indent + 2) yamlError(next.number, "invalid indent");
			if (!next.text.startsWith("- ")) {
				entries.set(key, map(indent + 2, indent === 0 && key === "packages"));
				continue;
			}
			// Block sequences: lists written one `- value` per line.
			const items: string[] = [];
			while (index < lines.length) {
				const item = lines[index];
				if (!item || item.indent <= indent) break;
				if (item.indent !== indent + 2 || !item.text.startsWith("- ")) {
					yamlError(item.number, "expected a list item: - value");
				}
				items.push(listItem(item.text.slice(2), item.number));
				index++;
			}
			entries.set(key, items);
		}
		return Object.fromEntries(entries);
	}

	return map(0);
}
