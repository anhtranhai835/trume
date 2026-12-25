// `dir` is where a previous cd left an inline script, relative to the hook cwd.
type WriteTarget = {
	target: string;
	via: string;
	dir?: string;
};
type Word = { value: string; raw: string };
// `substitutions` holds the bodies of $(...) and `...`: they run as commands
// of their own. `stdin` holds heredoc and `<<<` bodies: a shell or
// interpreter with no script argument runs them. `depth` counts the subshell
// parentheses around the command. `after` is the separator or brace before it.
type Command = {
	words: Word[];
	redirects: string[];
	inputs: string[];
	substitutions: string[];
	stdin: string[];
	depth: number;
	after: string;
};

// A shell delete: its targets get the same protected-path checks as writes.
// Whether deleting ordinary files is allowed is left to the CLI's own
// permission rules and sandbox.
// `names` are the -name patterns that every path a find deletes has to match.
export type DeleteAction = { via: string; targets: string[]; names?: string[] };

const singleQuoted = /'(?:''|[^'])*'/y;
// A lone `&` (bash background, PowerShell call operator) and subshell
// parentheses end a command too; `>&2` and `2>&1` stay redirects.
const operator =
	/(?<output>(?:\d+|[&*])?>>?(?:&(?:\d+|-)|\|)?)|(?<input><)|(?<separator>&&|\|\|?|&|[;()\r\n])/y;
const heredocOpener = /^<<(-)?[ \t]*(['"]?)(\\?[\w.+/-]+)\2(?=[\s;|&<>)]|$)/;
const escapable = /[;|&<>"'\s]/;

// Bash arithmetic: a `>` in it compares and writes no file.
const arithmetic = /^\((?=[^)]*[<>])[\w\s$#@{}[\]+*%<>=!&|;,?:^-]*\)/;

// PowerShell escapes `", `` and `n; elsewhere a backtick substitutes.
const powerShellEscape = /^\x60(?:["\x60]|[nrt0](?![a-z]))/;

type Heredoc = { delimiter: string; tabs: boolean };

// Index after the heredoc bodies that start at the line after `start`.
function skipHeredocs(command: string, start: number, heredocs: Heredoc[]) {
	let i = start;
	for (const heredoc of heredocs.splice(0))
		i = heredocBody(command, i, heredoc).end;
	return i;
}

// The heredoc body that starts at `start`, and the index after its delimiter.
function heredocBody(
	command: string,
	start: number,
	{ delimiter, tabs }: Heredoc,
): { body: string; end: number } {
	const lines: string[] = [];
	let i = start;
	while (i < command.length) {
		const newline = command.indexOf("\n", i);
		const end = newline === -1 ? command.length : newline;
		const line = command.slice(i, end).replace(/\r$/, "");
		i = newline === -1 ? end : end + 1;
		const text = tabs ? line.replace(/^\t+/, "") : line;
		if (text === delimiter) break;
		lines.push(text);
	}
	return { body: lines.join("\n"), end: i };
}

// End of the `...` substitution opened at `start`, or -1 without a closing one.
function backtickEnd(command: string, start: number): number {
	for (let i = start + 1; i < command.length; i++) {
		if (command[i] === "\\") i++;
		else if (command[i] === "\x60") return i + 1;
	}
	return -1;
}

// End of the double-quoted string opened at `start` (-1 when it never
// closes). The $(...) and `...` inside it still run: their bodies go to subs.
// With `backslash` false the string ends at the first `"`, as in PowerShell,
// where `"C:\dir\"` is a complete string.
function doubleQuotedEnd(
	command: string,
	start: number,
	subs: string[],
	backslash = true,
): number {
	for (let i = start + 1; i < command.length; i++) {
		const char = command[i];
		const next = command[i + 1];
		if (char === '"') return i + 1;
		if (char === "\\" && backslash) i++;
		else if (char === "\x60") {
			if (powerShellEscape.test(command.slice(i, i + 3))) i++;
			else {
				const end = backtickEnd(command, i);
				if (end !== -1) {
					subs.push(command.slice(i + 1, end - 1));
					i = end - 1;
				}
			}
		} else if (char === "$" && next === "(") {
			const end = substitutionEnd(command, i);
			const body = command.slice(i + 2, end - 1);
			if (!arithmetic.test(body)) subs.push(body);
			i = end - 1;
		}
	}
	return -1;
}

// End of the $(...) opened at `start`, skipping quotes and heredoc bodies.
function substitutionEnd(command: string, start: number): number {
	return closingEnd(command, start + 2, "(", ")");
}

// Index after the `close` that ends the body starting at `start`.
function closingEnd(
	command: string,
	start: number,
	open: string,
	close: string,
): number {
	let depth = 1;
	const heredocs: Heredoc[] = [];
	for (let i = start; i < command.length; i++) {
		const char = command[i];
		if (char === "<" && command[i + 1] === "<") {
			const opener = heredocOpener.exec(command.slice(i));
			if (opener?.[3]) {
				heredocs.push({
					delimiter: opener[3].replace(/^\\/, ""),
					tabs: Boolean(opener[1]),
				});
				i += opener[0].length - 1;
				continue;
			}
		}
		if (char === "\n" && heredocs.length) {
			i = skipHeredocs(command, i + 1, heredocs) - 1;
		} else if (char === "\\") {
			i++;
		} else if (char === "'") {
			singleQuoted.lastIndex = i;
			const literal = singleQuoted.exec(command)?.[0];
			i = literal ? i + literal.length - 1 : command.length;
		} else if (char === '"') {
			const end = doubleQuotedEnd(command, i, []);
			i = end === -1 ? command.length : end - 1;
		} else if (char === open) {
			depth++;
		} else if (char === close && --depth === 0) {
			return i + 1;
		}
	}
	return command.length;
}

// `{}` and brace expansions such as {a,b} and {1..3} are plain words.
const literalBraces = /^\{(?:|[^\s{}'"]*(?:,|\.\.)[^\s{}]*)\}/;
// PowerShell accepts a block brace attached to these words, as in try{...}.
const blockWord =
	/^(?:else|try|catch|finally|do|begin|process|end|%|\?|foreach(?:-object)?|where(?:-object)?)$/i;

function parseCommands(
	command: string,
	defaultBackslash: boolean,
): { commands: Command[]; complete: boolean } {
	const list: Command[] = [];
	let depth = 0;
	const fresh = (): Command => ({
		words: [],
		redirects: [],
		inputs: [],
		substitutions: [],
		stdin: [],
		depth,
		after: "",
	});
	let result = fresh();
	let redirect: "input" | "output" | "string" | undefined;
	let word: Word | undefined;
	// Open blocks at a command position, and open braces inside the word.
	let blocks = 0;
	let wordBraces = 0;
	// Heredoc bodies start on the next line, one after another; each is read
	// when its opener is seen, so it belongs to the command that opened it.
	let bodyStart: number | undefined;
	const append = (value: string, raw: string) => {
		word ??= { value: "", raw: "" };
		word.value += value;
		word.raw += raw;
	};
	const finishWord = () => {
		if (!word) return;
		if (redirect === "output" && word.value) result.redirects.push(word.value);
		if (redirect === "input" && word.value) result.inputs.push(word.value);
		if (redirect === "string") result.stdin.push(word.value);
		if (!redirect) result.words.push(word);
		word = redirect = undefined;
		wordBraces = 0;
	};
	const atCommandStart = () =>
		!redirect && commandStart(result.words).start === result.words.length;

	for (let i = 0; i < command.length; ) {
		const char = command.charAt(i);
		const next = command.charAt(i + 1);
		if (char === "@" && (next === "'" || next === '"')) {
			const opening = /^[ \t]*\r?\n/.exec(command.slice(i + 2));
			if (opening) {
				const body = i + 2 + opening[0].length;
				const close = new RegExp(`^${next}@`, "m").exec(command.slice(body));
				if (!close) return { commands: list, complete: false };
				const end = body + close.index + 2;
				append(
					command.slice(body, body + close.index).replace(/\r?\n$/, ""),
					command.slice(i, end),
				);
				i = end;
				continue;
			}
		}
		if (
			char === "<" &&
			next === "<" &&
			command[i + 2] !== "<" &&
			command[i - 1] !== "<"
		) {
			const opener = heredocOpener.exec(command.slice(i));
			if (opener?.[3]) {
				finishWord();
				if (bodyStart === undefined) {
					const newline = command.indexOf("\n", i);
					bodyStart = newline === -1 ? command.length : newline + 1;
				}
				const { body, end } = heredocBody(command, bodyStart, {
					delimiter: opener[3].replace(/^\\/, ""),
					tabs: Boolean(opener[1]),
				});
				result.stdin.push(body);
				bodyStart = end;
				i += opener[0].length;
				continue;
			}
		}
		if (char === "<" && next === "<" && command[i + 2] === "<") {
			finishWord();
			redirect = "string";
			i += 3;
			continue;
		}
		if (char === "$" && next === "'") {
			// Bash ANSI-C quoting: a backslash escapes the next character.
			let end = i + 2;
			while (end < command.length && command[end] !== "'")
				end += command[end] === "\\" ? 2 : 1;
			if (end >= command.length) return { commands: list, complete: false };
			append(command.slice(i + 2, end), command.slice(i, end + 1));
			i = end + 1;
			continue;
		}
		if (char === "'") {
			singleQuoted.lastIndex = i;
			const literal = singleQuoted.exec(command)?.[0];
			// An unclosed quote is a syntax error: the shell runs nothing.
			if (!literal) return { commands: list, complete: false };
			append(literal.slice(1, -1).replaceAll("''", "'"), literal);
			i += literal.length;
			continue;
		}
		if (char === '"') {
			const subs: string[] = [];
			const { start } = commandStart(result.words);
			const name = wrapperName(result.words[start]);
			const backslash =
				defaultBackslash &&
				!(
					contentCommands.test(name) ||
					windowsPathCommands.test(name) ||
					/^(?:get|set|remove|new|copy|move|rename|clear|add|test|push|resolve)-[a-z]+$/.test(
						name,
					)
				);
			const end = doubleQuotedEnd(command, i, subs, backslash);
			if (end === -1) return { commands: list, complete: false };
			result.substitutions.push(...subs);
			const literal = command.slice(i, end);
			append(
				literal.slice(1, -1).replace(backslash ? /[\\\x60]"/g : /\x60"/g, '"'),
				literal,
			);
			i = end;
			continue;
		}
		if (char === "$" && next === "(") {
			const end = substitutionEnd(command, i);
			const raw = command.slice(i, end);
			const body = raw.slice(2, -1);
			if (!arithmetic.test(body)) result.substitutions.push(body);
			append(raw, raw);
			i = end;
			continue;
		}
		if ((char === "\\" || char === "\x60") && escapable.test(next)) {
			if (next !== "\n") append(next, command.slice(i, i + 2));
			i += 2;
			continue;
		}
		if (char === "\x60") {
			const end = backtickEnd(command, i);
			if (end !== -1) {
				const raw = command.slice(i, end);
				result.substitutions.push(raw.slice(1, -1));
				append(raw, raw);
				i = end;
				continue;
			}
		}
		if (char === "#" && word === undefined) {
			const newline = command.indexOf("\n", i + 1);
			i = newline === -1 ? command.length : newline;
			continue;
		}

		if (char === "{") {
			const literal = literalBraces.exec(command.slice(i))?.[0];
			if (literal) {
				append(literal, literal);
				i += literal.length;
				continue;
			}
			if (word && blockWord.test(word.raw) && atCommandStart()) finishWord();
			if (!word && atCommandStart()) {
				list.push(result);
				result = { ...fresh(), after: "{" };
				blocks++;
				i++;
				continue;
			}
			if (!word) {
				// A script block argument: ForEach-Object { ... }.
				const end = closingEnd(command, i + 1, "{", "}");
				const raw = command.slice(i, end);
				result.substitutions.push(raw.slice(1, -1));
				append(raw, raw);
				i = end;
				continue;
			}
			wordBraces++;
		} else if (char === "}") {
			if (wordBraces) wordBraces--;
			else if (blocks) {
				finishWord();
				list.push(result);
				result = { ...fresh(), after: "}" };
				blocks--;
				i++;
				continue;
			}
		}

		// In (( $(wc -l < a) > 3 )), only the inner commands can write.
		if (char === "(" && next === "(" && !word) {
			const end = closingEnd(command, i + 2, "(", ")");
			const subs: string[] = [];
			let rest = command.slice(i + 1, end);
			for (let at = rest.indexOf("$("); at !== -1; at = rest.indexOf("$(")) {
				const close = substitutionEnd(rest, at);
				subs.push(rest.slice(at + 2, close - 1));
				rest = rest.slice(0, at) + rest.slice(close);
			}
			if (
				subs.length &&
				command[end] === ")" &&
				arithmetic.exec(rest)?.[0] === rest
			) {
				const raw = command.slice(i, end + 1);
				result.substitutions.push(
					...subs.filter((body) => !arithmetic.test(body)),
				);
				append(raw, raw);
				i = end + 1;
				continue;
			}
		}

		const compared =
			char === "(" && !word && arithmetic.exec(command.slice(i + 1))?.[0];
		if (compared && command[i + 1 + compared.length] === ")") {
			append(`(${compared})`, `(${compared})`);
			i += compared.length + 2;
			continue;
		}

		// Inside [[ … ]], < and > compare strings.
		const comparison =
			/[<>]/.test(char) &&
			result.words.some(({ raw }) => raw === "[[") &&
			!result.words.some(({ raw }) => raw === "]]");
		operator.lastIndex = i;
		const match =
			!comparison &&
			(word === undefined || /[><;()\r\n|&]/.test(char)) &&
			operator.exec(command);
		if (match) {
			finishWord();
			i += match[0].length;
			if (match.groups?.separator) {
				list.push(result);
				if (char === "(") depth++;
				else if (char === ")") depth = Math.max(0, depth - 1);
				// A pipe, && or || at the end of a line continues on the next one.
				const continued =
					/[\r\n]/.test(char) &&
					/^(?:\|\|?|&&)$/.test(result.after) &&
					!result.words.length;
				result = {
					...fresh(),
					after: continued ? result.after : match[0],
				};
				redirect = undefined;
				if (char === "\n" && bodyStart !== undefined) {
					i = Math.max(i, bodyStart);
					bodyStart = undefined;
				}
			} else if (!/&(?:\d+|-)$/.test(match[0])) {
				// `2>&1` duplicates a stream: no file follows it.
				redirect = match.groups?.output ? "output" : "input";
			}
		} else {
			if (/\s/.test(char)) finishWord();
			else append(char, char);
			i++;
		}
	}
	finishWord();
	list.push(result);
	return { commands: list, complete: true };
}

function commands(command: string): Command[] {
	const posix = parseCommands(command, true);
	if (posix.complete) return trace(posix.commands).commands;
	// Retry the whole command so an escaped Windows path separator cannot
	// consume the opening quote of the next operand.
	const windows = parseCommands(command, false);
	return trace((windows.complete ? windows : posix).commands).commands;
}

// Bash splits an unquoted variable into words; PowerShell keeps it whole.
type Variable = { values: string[]; splits: boolean };
type Variables = Map<string, Variable>;

// An assignment in a branch, a loop, a subshell or after && may not run, or
// may not outlast it. Inside, its value replaces the old one; after the
// branch ends, the variable can hold either.
function branchTracker(variables: Variables): (command: Command) => void {
	const open: { kind: string; saved: Variables }[] = [];
	const start = (kind: string) =>
		open.push({ kind, saved: new Map(variables) });
	const join = (saved: Variables) => {
		for (const [name, { values, splits }] of saved)
			variables.set(name, {
				values: [
					...new Set([...values, ...(variables.get(name)?.values ?? [])]),
				],
				splits,
			});
	};
	// Another branch starts: keep what this one could have set.
	const alternate = () => {
		const last = open.at(-1);
		if (!last) return;
		join(last.saved);
		last.saved = new Map(variables);
	};
	const end = (kind: string) => {
		const index = open.findLastIndex((entry) => entry.kind === kind);
		if (index === -1) return false;
		for (const { saved } of open.splice(index).reverse()) join(saved);
		return true;
	};
	return ({ after, words }) => {
		const inChain = open.at(-1)?.kind === "chain";
		if (after === "(" || after === "{") start(after);
		else if (after === "}") end("{");
		else if (after === ")") {
			// Without an opening one, it ends a case pattern.
			if (!end("(")) alternate();
		} else if (/^(?:\|\|?|&&)$/.test(after)) {
			if (!inChain) start("chain");
			if (after === "||") alternate();
		} else if (inChain) end("chain");
		for (const { raw } of words) {
			if (/^(?:if|while|until|for|foreach|select|case)$/i.test(raw))
				start("keyword");
			else if (/^(?:else|elif)$/i.test(raw)) alternate();
			else if (/^(?:fi|done|esac)$/.test(raw)) end("keyword");
			else if (!/^(?:then|do|!)$/.test(raw)) break;
		}
	};
}

// Follow values the command line itself shows: variables, loops, and the text
// a producer prints into a pipe for xargs or a PowerShell delete to read.
function trace(
	list: Command[],
	variables: Variables = new Map(),
): { commands: Command[]; printed: string | undefined } {
	let printed: string | undefined;
	const trackBranches = branchTracker(variables);
	const traced = list.flatMap((parsed, index) => {
		const words = dotNetWrite(parsed.words, list[index + 1]) ?? parsed.words;
		trackBranches(parsed);
		if (!words.length) return [expandCommand(parsed, words, variables)];
		const stdin = [...parsed.stdin];
		if (parsed.after === "|" && printed) stdin.push(printed);
		const target = assignedVariable(words);
		// The variable being set keeps its name; only its value expands.
		const expand = (values: Variables) => [
			...words.slice(0, target?.skip ?? 0),
			...words
				.slice(target?.skip ?? 0)
				.flatMap((word) => expandWord(word, values)),
		];
		const expanded = expand(variables);
		const { start } = commandStart(expanded);
		const name = wrapperName(expanded[start]);
		const input = stdin.join("\n");
		const scope = new Map(variables);
		if (/^(?:foreach-object|foreach|%|where-object|where|\?)$/.test(name))
			setVariable(scope, "_", input.split("\n"), false);
		const command = splitEnvString({ ...parsed, stdin, words: expanded });
		if (target) {
			const source = target.value ? [target.value] : words.slice(target.skip);
			setVariable(
				variables,
				target.name,
				assignedValues(source, parsed.depth, list.slice(index + 1), variables),
				false,
			);
		} else if (name === "for" && expanded[start + 2]?.value === "in") {
			setVariable(
				variables,
				expanded[start + 1]?.value ?? "",
				expanded.slice(start + 3).map(({ value }) => value),
				true,
			);
		} else if (name === "read") {
			const names = operands(
				expanded.slice(start + 1).map(({ value }) => value),
				/^-\w*[dinNptu]$/,
			);
			// `while read f; do ...; done <<< a` reads what follows the loop.
			const text =
				input ||
				(list
					.slice(index + 1)
					.find((next) => next.words[0]?.raw === "done")
					?.stdin.join("\n") ??
					"");
			for (const variable of names)
				setVariable(
					variables,
					variable,
					text.split(names.length > 1 ? /\s+/ : "\n"),
					true,
				);
		} else if (
			start === expanded.length ||
			/^(?:export|local|declare|typeset|readonly)$/.test(name)
		) {
			for (const { value, raw } of expanded) {
				const assignment = /^([A-Za-z_]\w*)=/.exec(value);
				if (!assignment?.[1]) continue;
				const { length } = assignment[0];
				// Quoted, because an assignment does not split its value.
				const text = raw.slice(length);
				const values = expandWord(
					{
						value: value.slice(length),
						raw: /^['"]/.test(text) ? text : `"${text}"`,
					},
					variables,
				);
				setVariable(
					variables,
					assignment[1],
					values.map((word) => word.value),
					true,
				);
			}
		}
		printed = target ? undefined : printedText(command.words, stdin);
		// One command per value; a cd moves only once.
		const runs = cdCommands.test(name)
			? [scope]
			: bindings(parsed, words, scope);
		return runs.flatMap((values) => {
			const run = values === scope ? expanded : expand(values);
			return withInputArguments(
				splitEnvString(expandCommand({ ...parsed, stdin }, run, values)),
			);
		});
	});
	return { commands: traced, printed };
}

// `[IO.File]::WriteAllText('a', $text)` writes its first argument.
const dotNetWriter =
	/^\[(?:System\.)?IO\.File\]::(?:Write|Append)All(?:Text|Lines|Bytes)$/i;

function dotNetWrite(words: Word[], next?: Command): Word[] | undefined {
	const first = next?.after === "(" ? next.words[0] : undefined;
	if (!first || !dotNetWriter.test(words.at(-1)?.value ?? "")) return undefined;
	return [
		{ value: "set-content", raw: "set-content" },
		...arrayItems(first).slice(0, 1),
	];
}

// The items of a PowerShell array such as 'a','b'.
function arrayItems(word: Word): Word[] {
	if (word.raw.startsWith("@") || !word.raw.includes(",")) return [word];
	const items = word.raw.match(/(?:'(?:''|[^'])*'|"[^"]*"|[^,'"])+/g) ?? [];
	return items.map((raw) => ({
		value: raw.replace(/^(['"])(.*)\1$/s, "$2").replaceAll("''", "'"),
		raw,
	}));
}

// The values `$f = ...` or `$f in ...` shows: strings, arrays and path
// listings. The output of any other command is unknown.
function assignedValues(
	source: Word[],
	depth: number,
	following: Command[],
	variables: Variables,
): string[] {
	let groups = [source];
	// `(Get-Item a)` and `@('a', 'b')` put the value in the next commands.
	if (/^@?$/.test(source.map(({ raw }) => raw).join(""))) {
		const end = following.findIndex((command) => command.depth <= depth);
		groups = following
			.slice(0, end === -1 ? undefined : end)
			.map(({ words }) => words)
			.filter((words) => words.length);
	}
	const expand = (words: Word[]) =>
		words.flatMap((word) => expandWord(word, variables));
	const items = expand(groups.flat().flatMap(arrayItems));
	if (items.every(({ raw }) => /^@?['"]/.test(raw)))
		return items.map(({ value }) => value);
	const [words = [], ...others] = groups;
	const text = others.length ? undefined : printedText(expand(words), []);
	return text?.split("\n") ?? [];
}

// Each combination of the values a command uses, since a loop runs it once
// for each of them.
function bindings(
	{ redirects, inputs, substitutions }: Command,
	words: Word[],
	variables: Variables,
): Variables[] {
	const texts = [
		...words.map(({ value }) => value),
		...redirects,
		...inputs,
		...substitutions,
	];
	let bound = [variables];
	for (const name of usedVariables(texts.join("\n"))) {
		const variable = variables.get(name);
		if (!variable || variable.values.length < 2) continue;
		const { values, splits } = variable;
		// ponytail: past 1000 combinations one command lists every value.
		if (bound.length * values.length > 1000) return [variables];
		bound = bound.flatMap((current) =>
			values.map((value) =>
				new Map(current).set(name, { values: [value], splits }),
			),
		);
	}
	return bound;
}

function setVariable(
	variables: Variables,
	name: string,
	values: string[],
	splits: boolean,
) {
	const known = values.map((value) => value.trim()).filter(Boolean);
	// The output of a command that only runs later is unknown.
	if (known.length && !known.some((value) => /^(?:\$\(|\x60)/.test(value)))
		variables.set(name, { values: known, splits });
	else variables.delete(name);
}

// PowerShell `$f = ...`, `$f=...` and the `$f in ...` of a foreach.
function assignedVariable(
	words: Word[],
): { name: string; skip: number; value?: Word } | undefined {
	const [first, second] = words;
	const attached = /^\$(\w+)(?:=|$)/.exec(first?.raw ?? "");
	if (!first || !attached?.[1]) return undefined;
	const name = attached[1];
	const { length } = attached[0];
	if (attached[0].endsWith("="))
		return {
			name,
			skip: 1,
			value: { value: first.value.slice(length), raw: first.raw.slice(length) },
		};
	return second && /^(?:=|in)$/i.test(second.raw)
		? { name, skip: 2 }
		: undefined;
}

// $f, ${f} and PowerShell's $f.FullName or $($f.FullName).
const variableUse =
	/\$\(\$(\w+)(?:\.(?:FullName|PSPath|Path|Name))?\)|\$\{(\w+)\}|\$(\w+)(?:\.(?:FullName|PSPath|Path|Name)\b)?/gi;
const variableName = (match: readonly (string | undefined)[]) => {
	const name = match[1] ?? match[2] ?? match[3] ?? "";
	return /^psitem$/i.test(name) ? "_" : name;
};
const usedVariables = (text: string) =>
	new Set([...text.matchAll(variableUse)].map(variableName));
const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

function expandText(text: string, variables: Variables): string[] {
	let texts = [text];
	for (const name of usedVariables(text)) {
		const values = variables.get(name)?.values;
		if (!values) continue;
		// ponytail: about 1000 combinations; raise it if real loops need more.
		texts = texts
			.slice(0, Math.ceil(1000 / values.length))
			.flatMap((current) =>
				values.map((value) =>
					current.replace(variableUse, (use, ...groups) =>
						variableName([use, ...groups.slice(0, 3)]) === name ? value : use,
					),
				),
			);
		// Repeated `f=$f$f` would otherwise double without end.
		if (texts.join("").length > 100_000) return [text];
	}
	return texts;
}

function expandWord(word: Word, variables: Variables): Word[] {
	const { value, raw } = word;
	// Single quotes keep a dollar sign literal, and assignments expand later.
	if (/^'[^']*'$/.test(raw) || /^[A-Za-z_]\w*=/.test(value)) return [word];
	const body = /^(?:\$\((.*)\)|\x60(.*)\x60)$/s.exec(value);
	const inner = body?.[1] ?? body?.[2];
	// "$($f.FullName)" reads a variable, not a command's output.
	const script = /^\$\w+(?:\.\w+)*$/.test(inner ?? "") ? undefined : inner;
	const output =
		script === undefined
			? undefined
			: trace(parseCommands(script, true).commands, new Map(variables)).printed;
	const texts = output ? [output.trim()] : expandText(value, variables);
	if (texts.length === 1 && texts[0] === value) return [word];
	const splits =
		!/["']/.test(raw[0] ?? "") &&
		(output ||
			[...usedVariables(value)].some((name) => variables.get(name)?.splits));
	return texts
		.flatMap((text) =>
			splits && !text.includes("$(") ? text.split(/\s+/) : [text],
		)
		.filter(Boolean)
		.map((text) => ({ value: text, raw: quote(text) }));
}

// A nested script starts by setting the variables it uses.
function expandCommand(
	command: Command,
	words: Word[],
	variables: Variables,
): Command {
	return {
		...command,
		words,
		redirects: command.redirects.flatMap((path) => expandText(path, variables)),
		inputs: command.inputs.flatMap((path) => expandText(path, variables)),
		substitutions: command.substitutions.map((script) => {
			const headers = [...usedVariables(script)].flatMap((name) => {
				const variable = variables.get(name);
				if (!variable) return [];
				const values = variable.values.map(quote);
				return variable.splits
					? [`for ${name} in ${values.join(" ")}\n`]
					: [`$${name} = ${values.join(",")}\n`];
			});
			return headers.join("") + script;
		}),
	};
}

const pipeFilters =
	/^(?:cat|tee|grep|egrep|fgrep|rg|sort|uniq|head|tail|where-object|where|\?|sort-object|select-object)$/;
const unescapeText = (text: string) =>
	text.replace(/\\([nrt0])/g, (_, code) => (code === "0" ? "\0" : "\n"));

// What a command prints, when its own words show it. Path listings count as
// the paths they were given, like the targets of `find -delete`.
function printedText(
	words: Word[],
	stdin: readonly string[],
): string | undefined {
	const { start } = commandStart(words);
	const name = wrapperName(words[start]);
	const args = words.slice(start + 1).map(({ value }) => value);
	const listed = (paths: string[]) =>
		paths.filter((path) => !/^\.[\\/]?$/.test(path)).join("\n");
	const lists = args.some((arg) =>
		/^(?:-[a-zA-Z]*l[a-zA-Z]*|--files(?:-with-matches)?)$/.test(arg),
	);
	// An exclusion can leave out any of the paths, so the list is unknown.
	if (/^(?:grep|rg)$/.test(name) && lists && !stdin.length) {
		if (args.some((arg) => /^(?:--exclude|(?:-g|--i?glob=)?!)/.test(arg)))
			return undefined;
		const found = searchArguments(name, words.slice(start + 1));
		return listed(found.map(({ target }) => target));
	}
	if (pipeFilters.test(name)) return stdin.join("\n");
	if (name === "echo" || name === "write-output") {
		const text = args.filter((arg) => !/^-[neE]+$/.test(arg)).join(" ");
		return args.some((arg) => /^-n?e/.test(arg)) ? unescapeText(text) : text;
	}
	if (name === "printf") {
		const [format = "", ...values] = args.filter((arg) => arg !== "--");
		const placeholder = /%[-\d.]*[a-z]/gi;
		let text = "";
		do
			text += unescapeText(format).replace(
				placeholder,
				() => values.shift() ?? "",
			);
		while (values.length && format.search(placeholder) !== -1);
		return text;
	}
	if (name === "find") {
		const paths = args.filter((arg) => !/^-[HLP]$/.test(arg));
		const end = paths.findIndex((arg) => /^[-(!]/.test(arg));
		return listed(end === -1 ? paths : paths.slice(0, end));
	}
	if (/^(?:ls|dir|gci|gi|get-childitem|get-item)$/.test(name)) {
		const { paths, positional } = powerShellArgs(args);
		return listed(paths ?? pathList(positional));
	}
	if (name === "git") {
		const parsed = gitSubcommand(args);
		if (parsed?.sub === "grep" && lists)
			return listed(
				operands(parsed.rest)
					.slice(1)
					.map((path) => within(parsed.dir, path)),
			);
		return parsed?.sub === "ls-files"
			? listed(operands(parsed.rest).map((path) => within(parsed.dir, path)))
			: undefined;
	}
	// PowerShell prints a bare string: 'a.txt','b.txt' | Remove-Item. A
	// here-string starts with @.
	return words.every(({ raw }) => /^@?['"]/.test(raw))
		? words
				.flatMap(arrayItems)
				.map(({ value }) => value)
				.join("\n")
		: undefined;
}

function withInputArguments(command: Command): Command[] {
	const { words, stdin } = command;
	const input = stdin.join("\n");
	if (!input) return [command];
	const { start } = commandStart(words);
	const toWords = (items: string[]) =>
		items
			.map((item) => item.trim().replace(/^(['"])(.*)\1$/, "$2"))
			.filter(Boolean)
			.map((value) => ({ value, raw: value }));
	const xargs = words.findIndex(
		(word, i) =>
			i < start &&
			wrapperName(word) === "xargs" &&
			commandStart(words.slice(0, i)).start === i,
	);
	if (xargs === -1)
		return command.after === "|" &&
			deleteCommands.test(wrapperName(words[start]))
			? [{ ...command, words: [...words, ...toWords(input.split("\n"))] }]
			: [command];
	const options = words.slice(xargs + 1, start).map(({ value }) => value);
	const option = (pattern: RegExp) => {
		const at = options.findIndex((arg) => pattern.test(arg));
		if (at === -1) return undefined;
		return options[at]?.replace(pattern, "") || options[at + 1];
	};
	const delimiter = option(/^(?:-d|--delimiter=?)/);
	const optional = options.find((arg) => /^(?:-i|--replace)/.test(arg));
	const replace =
		optional !== undefined
			? optional.replace(/^(?:-i|--replace=?)/, "") || "{}"
			: option(/^-I/);
	const whole =
		replace ||
		delimiter ||
		options.some((arg) => /^(?:-\w*0|--null$)/.test(arg));
	const items = toWords(
		(delimiter?.length === 1 ? input.replaceAll(delimiter, "\n") : input).split(
			whole ? /[\n\0]/ : /[\s\0]+/,
		),
	);
	if (!replace) return [{ ...command, words: [...words, ...items] }];
	// With -I the program runs once for each input line.
	return items.map(({ value: item }) => ({
		...command,
		words: words.map((word, i) =>
			i < start
				? word
				: {
						value: word.value.replaceAll(replace, () => item),
						raw: word.raw.replaceAll(replace, () => item),
					},
		),
	}));
}

// `env -S "trume done"` runs the words inside the string.
function splitEnvString(command: Command): Command {
	const { words } = command;
	for (const [i, { value }] of words.entries()) {
		const option = /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s.exec(value);
		const before = words.slice(0, i);
		if (
			!option ||
			!before.some((word) => wrapperName(word) === "env") ||
			commandStart(before).start !== i
		)
			continue;
		const attached = option[1];
		const text = attached || words[i + 1]?.value;
		if (!text) return command;
		return splitEnvString({
			...command,
			words: [
				...before,
				...parseCommands(text, true).commands.flatMap((part) => part.words),
				...words.slice(attached ? i + 1 : i + 2),
			],
		});
	}
	return command;
}

const jsInterpreter = /^(?:node|bun|deno)$/;
const pythonInterpreter = /^(?:python(?:3(?:\.\d+)?)?|py)$/;

export function isInlineInterpreter(via: string): boolean {
	return jsInterpreter.test(via) || pythonInterpreter.test(via);
}

function operands(args: string[], valueOption?: RegExp): string[] {
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--") return [...files, ...args.slice(i + 1)];
		if (valueOption?.test(arg)) i++;
		else if (!arg.startsWith("-") || arg === "-") files.push(arg);
	}
	return files;
}

// PowerShell separates paths with commas; bash braces hold theirs.
const pathList = (paths: string[]) =>
	paths
		.flatMap((path) => (path.includes("{") ? [path] : path.split(",")))
		.filter(Boolean);

const psPaths = /^-(?:path|literalpath|filepath|destination|name)$/;
const psValues =
	/^-(?:value|encoding|width|itemtype|filter|include|exclude|credential|outbuffer|newname|variable)$/;
const psCommon =
	/^-(?:(?:error|warning|information|progress)action|(?:error|warning|information|out|pipeline)variable|ea|wa|infa|ev|wv|iv|ov|pv|ob)$/;

function powerShellArgs(args: string[]) {
	const named = new Map<string, string>();
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (!arg.startsWith("-")) {
			const last = positional.at(-1);
			if (last !== undefined && (last.endsWith(",") || arg.startsWith(",")))
				positional.push(positional.pop() + arg);
			else positional.push(arg);
			continue;
		}
		const colon = arg.indexOf(":");
		const name = (colon === -1 ? arg : arg.slice(0, colon)).toLowerCase();
		if (psPaths.test(name) || psValues.test(name) || psCommon.test(name)) {
			let value = colon === -1 ? (args[++i] ?? "") : arg.slice(colon + 1);
			if (name === "-path" || name === "-literalpath") {
				while (
					i + 1 < args.length &&
					(value.endsWith(",") || args[i + 1]?.startsWith(","))
				)
					value += args[++i];
			}
			named.set(name, value);
		}
	}
	const path =
		named.get("-literalpath") ?? named.get("-path") ?? named.get("-filepath");
	return {
		named,
		positional,
		path,
		// -Path and -LiteralPath take an array: `-Path a.txt,b.txt`.
		paths: path?.split(",").filter(Boolean),
	};
}

const contentCommands =
	/^(?:set-content|add-content|clear-content|out-file|tee-object|rename-item|sc|ac|clc|ren|rni)$/;
const windowsPathCommands = /^(?:copy|cpi|move|mi|del|erase|rd|ri|md|ni)$/;
const pathCommands = /^(?:tee|touch|mkdir|md|new-item|ni)$/;
const transferCommands = /^(?:cp|cpi|copy|copy-item|mv|mi|move|move-item)$/;

function transferTargets(name: string, args: string[]): string[] {
	const copy = name.startsWith("c");
	const ps = powerShellArgs(args);
	const destination = ps.named.get("-destination");
	if (ps.named.size || name.endsWith("-item")) {
		const sources = ps.paths ?? pathList(ps.positional.slice(0, 1));
		const to = ps.positional[ps.paths ? 0 : 1];
		return [...(copy ? [] : sources), destination ?? to ?? ""];
	}

	const targetDirectory = /^(?:-t|--target-directory)$/;
	const files = operands(args, targetDirectory);
	const targetOption = args.findIndex((arg) => targetDirectory.test(arg));
	const directory =
		targetOption === -1
			? args
					.find((arg) => arg.startsWith("--target-directory="))
					?.slice("--target-directory=".length)
			: args[targetOption + 1];
	if (directory !== undefined)
		return copy ? [directory] : [...files, directory];
	if (files.length < 2) return [];
	const sources = files.slice(0, -1);
	const to = files.at(-1) ?? "";
	// "cp a.md docs/" writes docs/a.md, not the whole folder.
	const written = /[\\/]$/.test(to)
		? sources.map((file) => {
				const base = file.split(/[\\/]/).pop();
				return base && !/^\.\.?$/.test(base) ? to + base : to;
			})
		: [to];
	return copy ? written : [...sources, ...written];
}

function sedTargets(args: string[]): string[] {
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);
	if (!options.some((arg) => /^-[a-dg-hj-zA-Z]*i|^--in-place(?:=|$)/.test(arg)))
		return [];
	const inPlace = options.findIndex((arg) => /^-[a-dg-hj-zA-Z]*i$/.test(arg));
	const suffix = args[inPlace + 1];
	const scriptOption = /^-[a-dg-hj-zA-Z]*[ef]|^--(?:expression|file)(?:=|$)/;
	// BSD sed takes a separate backup suffix, including '' for no backup.
	const scriptArgs =
		inPlace !== -1 &&
		(suffix === "" ||
			(/^\.[\w.-]+$/.test(suffix ?? "") &&
				args[inPlace + 2] !== undefined &&
				!args.slice(0, inPlace).some((arg) => scriptOption.test(arg))))
			? args.filter((_, index) => index !== inPlace + 1)
			: args;
	const files = operands(
		scriptArgs,
		/^(?:-[a-dg-hj-zA-Z]*[ef]|--expression|--file)$/,
	);
	const hasScript = options.some((arg) => scriptOption.test(arg));
	return hasScript ? files : files.slice(1);
}

// Options of touch and mkdir that take a value, not a path.
const pathCommandValues: Record<string, RegExp> = {
	touch: /^(?:-[acm]*[dtr]|--date|--reference)$/,
	mkdir: /^(?:-[pv]*m|--mode)$/,
};

const findExec = /^-(?:exec|execdir|ok|okdir)$/;
// Start paths come before the first test, action or operator.
function findRoots(args: string[]): string[] {
	const first = args.findIndex((arg) => /^[-(!]/.test(arg));
	const roots = first === -1 ? args : args.slice(0, first);
	return roots.length ? roots : ["."];
}

function commandTargets(name: string, args: string[]): string[] {
	if (name === "find") {
		// The files that "find src -exec sed -i … {} +" edits are below its roots.
		const exec = args.findIndex((arg) => findExec.test(arg));
		const program = wrapperName({ value: args[exec + 1] ?? "", raw: "" });
		if (exec === -1 || program === "find" || deleteCommands.test(program))
			return [];
		const rest = args.slice(exec + 2);
		const end = rest.findIndex((arg) => /^[;+]$/.test(arg));
		return commandTargets(
			program,
			end === -1 ? rest : rest.slice(0, end),
		).flatMap((target) =>
			target.includes("{}")
				? findRoots(args).filter((root) => !/^\.[\\/]?$/.test(root))
				: [target],
		);
	}
	if (contentCommands.test(name)) {
		const { paths, positional } = powerShellArgs(args);
		return paths ?? pathList(positional.slice(0, 1));
	}
	if (deleteCommands.test(name)) return deleteTargets(name, args);
	if (pathCommands.test(name)) {
		const { named, paths: given, positional } = powerShellArgs(args);
		// `ni react` is also a package installer, so ni needs a path.
		if (
			name === "ni" &&
			!named.size &&
			!operands(args).every((arg) => /^[^@]*[\\/.]/.test(arg))
		)
			return [];
		const paths =
			given ??
			(named.size ? positional : operands(args, pathCommandValues[name]));
		const item = /^(?:new-item|ni)$/.test(name)
			? named.get("-name")
			: undefined;
		if (item === undefined) return paths;
		return paths.length ? paths.map((parent) => `${parent}/${item}`) : [item];
	}
	if (transferCommands.test(name)) return transferTargets(name, args);
	if (name === "sed") return sedTargets(args);
	if (name === "perl" && args.some((arg) => /^-[\dlnpaws]*i/.test(arg)))
		return operands(args, /^-[\w.]*[eE]$/);
	if (name === "dd")
		return args.flatMap((arg) => /^of=(.+)/.exec(arg)?.[1] ?? []);
	if (name === "ln") {
		const files = operands(args);
		return files.length > 1 ? files.slice(-1) : [];
	}
	if (name === "truncate")
		return operands(args, /^(?:-[co]*[sr]|--size|--reference)$/);
	return [];
}

// Git pathspec magic has its own interpretation and is outside this path parser.
const literalGitTarget = (target: string) => !target.startsWith(":");

function gitWorktreePaths(sub: string, args: string[]): string[] {
	if (sub === "mv") return operands(args);
	if (sub === "checkout") {
		const separator = args.indexOf("--");
		if (separator !== -1) return args.slice(separator + 1);
		// Branch creation has no path operands. Only skip a clear revision
		// before paths: an arbitrary first operand may itself be a file.
		if (args.some((arg) => /^(?:-[bB]|--orphan)$/.test(arg))) return [];
		const files = operands(args);
		if (files.length > 1)
			return /^(?:HEAD(?:[~^]\d*)*|main|master|origin\/.+|[\da-f]{7,40})$/.test(
				files[0] ?? "",
			)
				? files.slice(1)
				: files;
		// "feature/login" is a branch; a file has an extension or a leading dot.
		return files.filter((file) => /^\.|\.[A-Za-z]\w*$|[\\/]$|\\/.test(file));
	}
	if (sub === "restore") {
		const paths = args;
		const separator = paths.indexOf("--");
		const flags = separator === -1 ? paths : paths.slice(0, separator);
		if (
			flags.some((arg) => arg === "--staged" || arg === "-S") &&
			!flags.some((arg) => arg === "--worktree" || arg === "-W")
		)
			return [];
		return operands(paths, /^(?:-s|--source|--pathspec-from-file)$/);
	}
	if (sub === "clean" && !gitCleanDryRun(args)) {
		const separator = args.indexOf("--");
		const flags = separator === -1 ? args : args.slice(0, separator);
		const ignored = flags.some((arg) => /^-[a-z]*x/i.test(arg));
		const paths = operands(args, /^(?:-e|--exclude)$/);
		if (!paths.length) return ignored ? [".", ".trume"] : ["."];
		if (!ignored) return paths;
		const stateTargets: string[] = [];
		for (const target of paths) {
			const clean = target.replace(/[\\/]+$/, "");
			const state = /^\.(?:[\\/]\.)*$/.test(clean)
				? ".trume"
				: /^\.\.(?:[\\/]|$)/.test(clean)
					? `${clean}/.trume`
					: undefined;
			if (state && !paths.includes(state) && !stateTargets.includes(state))
				stateTargets.push(state);
		}
		return [...paths, ...stateTargets];
	}
	if (sub === "stash") {
		const [action, ...paths] = operands(args, /^(?:-m|--message)$/);
		if (
			action === "push" &&
			paths.length &&
			!args.some((arg) => arg.startsWith("--pathspec-from-file"))
		)
			return paths;
		return !action || /^(?:push|save|pop|apply|branch)$/.test(action)
			? ["."]
			: [];
	}
	if (sub === "apply") {
		const separator = args.indexOf("--");
		const flags = separator === -1 ? args : args.slice(0, separator);
		const reportOnly =
			!flags.includes("--apply") &&
			flags.some((arg) => /^--(?:check|stat|numstat|summary)$/.test(arg));
		return reportOnly || flags.includes("--cached") ? [] : ["."];
	}
	if (sub === "reset" && args.includes("--hard")) return ["."];
	// It only commits what is resolved already, like git commit.
	if (sub === "merge" && args.includes("--continue")) return [];
	if (/^(?:cherry-pick|revert|merge|rebase|am)$/.test(sub))
		return args.some((arg) => /^--(?:abort|quit)$/.test(arg)) ? [] : ["."];
	return [];
}

function gitCleanDryRun(args: string[]): boolean {
	const separator = args.indexOf("--");
	const flags = separator === -1 ? args : args.slice(0, separator);
	return flags.some((arg) => /^-[a-z]*n/i.test(arg));
}

// Index of the option that takes the script, or -1. Options in `values`
// take the next word as their value (`bash -o pipefail -c ...`).
function scriptFlag(
	args: Word[],
	flags: RegExp,
	prefix = /^-/,
	values?: RegExp,
): number {
	for (let index = 0; index < args.length; index++) {
		const value = args[index]?.value ?? "";
		if (flags.test(value)) return index;
		if (values?.test(value)) {
			index++;
			continue;
		}
		if (!prefix.test(value) || /^(?:--|-f|-file)$/i.test(value)) break;
	}
	return -1;
}

const posixShells = /^(?:sh|bash|zsh|dash|ksh)$/;
const shellValueOptions = /^[-+][oO]$/;
const powerShellValueOptions =
	/^-(?:executionpolicy|ep|windowstyle|w|version|v|inputformat|outputformat|configurationname|workingdirectory|wd|settingsfile|custompipename)$/i;

// The script a shell runs: its -c argument, or the heredoc/`<<<` body when
// it gets no script file.
function shellScript(
	name: string,
	args: Word[],
	stdin: readonly string[] = [],
): string | undefined {
	if (posixShells.test(name)) {
		const shellOptions = /^[-+]/;
		const flag = scriptFlag(
			args,
			/^-[a-zA-Z]*c[a-zA-Z]*$/,
			shellOptions,
			shellValueOptions,
		);
		if (flag !== -1) return args[flag + 1]?.value;
		const reads = scriptFlag(
			args,
			/^(?![-+])/,
			shellOptions,
			shellValueOptions,
		);
		const stdinScript =
			reads === -1 ||
			args[reads]?.value === "-" ||
			args[reads - 1]?.value === "-s";
		return stdinScript && stdin.length ? stdin.join("\n") : undefined;
	}
	const cmd = name === "cmd";
	if (!cmd && name !== "powershell" && name !== "pwsh") return;
	const flag = scriptFlag(
		args,
		cmd ? /^\/c$/i : /^-(?:c|command)$/i,
		cmd ? /^\// : /^-/,
		cmd ? undefined : powerShellValueOptions,
	);
	if (flag === -1) return;
	const body = args.slice(flag + 1);
	return body.length === 1
		? body[0]?.value
		: body.map(({ raw }) => raw).join(" ");
}

const jsValueOptions =
	/^(?:--input-type|-r|--require|--import|--loader|--experimental-loader|--conditions|-C)$/;
const pythonValueOptions = /^(?:-W|-X|--check-hash-based-pycs)$/;

function inlineScript(
	name: string,
	args: Word[],
	stdin: readonly string[] = [],
): string | undefined {
	const js = jsInterpreter.test(name);
	if (!js && !pythonInterpreter.test(name)) return;
	if (name === "deno" && args[0]?.value === "eval") return args[1]?.value;
	const values = js ? jsValueOptions : pythonValueOptions;
	const flag = scriptFlag(
		args,
		js ? /^(?:-e|-pe?|--(?:eval|print)(?:=.*)?)$/s : /^-[bBdEiIOPqRsSuvx]*c$/,
		/^-/,
		values,
	);
	if (flag === -1) {
		// `python3 <<'EOF'` or `node - <<EOF` runs the body as the script.
		const [file] = operands(
			args.map(({ value }) => value),
			values,
		);
		return (file === undefined || file === "-") && stdin.length
			? stdin.join("\n")
			: undefined;
	}
	const option = args[flag]?.value ?? "";
	const equals = option.indexOf("=");
	return equals === -1 ? args[flag + 1]?.value : option.slice(equals + 1);
}

const deleteCommands = /^(?:rm|rmdir|del|erase|rd|remove-item|ri|unlink)$/;
const cmdSlashFlagCommands = /^(?:del|erase|rd|rmdir)$/;
const helpFlag = /^(?:-h|--help|-V|--version|\/\?)$/i;

function deleteTargets(name: string, args: string[]): string[] {
	if (args.length === 0 || args.every((arg) => helpFlag.test(arg))) return [];
	const filtered = cmdSlashFlagCommands.test(name)
		? args.filter((arg) => !/^\/[a-z](?::[a-z-]+)?$/i.test(arg))
		: args;
	const { named, paths, positional } = powerShellArgs(filtered);
	const targets = paths ?? (named.size ? positional : operands(filtered));
	return pathList(targets);
}

const gitGlobalValueOption =
	/^(?:-[Cc]|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)$/;

function gitSubcommand(args: string[]) {
	let dir: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (gitGlobalValueOption.test(arg)) {
			if (arg === "-C" && args[i + 1]) dir = within(dir, args[i + 1] ?? ".");
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return { sub: arg, rest: args.slice(i + 1), dir };
	}
	return null;
}

const wrapperName = (word: Word | undefined) =>
	(word?.value.split(/[\\/]/).pop() ?? "")
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
// Wrapper options that take the next word as their value.
const wrapperValues: Record<string, RegExp> = {
	env: /^-(?:u|-unset)$/,
	exec: /^-a$/,
	nice: /^-(?:n|-adjustment)$/,
	timeout: /^-(?:s|-signal|k|-kill-after)$/,
	npx: /^-(?:p|-package)$/,
	bunx: /^-(?:p|-package)$/,
	pnpx: /^-(?:p|-package)$/,
	sudo: /^-[ugCDhpRrTt]$/,
	doas: /^-[uC]$/,
	xargs:
		/^-(?:[adEIJLnPRs]|-(?:arg-file|delimiter|max-args|max-chars|max-procs))$/,
};

// Index of the program a command really runs: past VAR=value prefixes, block
// keywords, PowerShell's `&` / `.` call operators and `$x =`, and wrappers such
// as env, nohup, timeout or npx. Wrapping must not hide `trume override` or
// `rm`.
function commandStart(words: readonly Word[], dir?: string) {
	let i = 0;
	for (let word = words[i]; word; word = words[i]) {
		if (
			/^[A-Za-z_]\w*=/.test(word.value) ||
			/^[&.]$/.test(word.value) ||
			/^(?:if|then|elif|else|while|until|do|try|catch|finally|!)$/i.test(
				word.raw,
			)
		) {
			i++;
			continue;
		}
		if (
			/^\$[\w:]+$/.test(word.raw) &&
			words[i + 1]?.raw === "=" &&
			!/^['"@]/.test(words[i + 2]?.raw ?? "")
		) {
			i += 2;
			continue;
		}
		const name = wrapperName(word);
		const next = wrapperName(words[i + 1]);
		let skip: number;
		if (
			/^(?:env|command|builtin|exec|nohup|nice|time|timeout|npx|bunx|pnpx|sudo|doas|xargs)$/.test(
				name,
			)
		)
			skip = 1;
		else if (/^(?:pnpm|yarn)$/.test(name) && next === "trume") skip = 1;
		else if (
			((name === "npm" || name === "pnpm" || name === "yarn") &&
				(next === "exec" || next === "dlx")) ||
			(name === "bun" && next === "x") ||
			(name === "bundle" && next === "exec") ||
			((name === "poetry" || name === "uv") && next === "run")
		)
			skip = 2;
		else break;
		i += skip;
		// Options, env assignments and timeout's duration before the program.
		for (let option = words[i]; option; option = words[i]) {
			const arg = option.value;
			if (arg === "--") {
				i++;
				break;
			}
			if (name === "env" && /^(?:-C|--chdir(?:=|$))/.test(arg)) {
				const path = arg.replace(/^(?:-C|--chdir=?)/, "");
				dir = within(dir, path || words[++i]?.value || ".");
				i++;
			} else if (wrapperValues[name]?.test(arg)) i += 2;
			else if (
				(arg.startsWith("-") && arg !== "-") ||
				(name === "env" && /^[A-Za-z_]\w*=/.test(arg)) ||
				(name === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(arg))
			)
				i++;
			else break;
		}
	}
	return { start: i, dir };
}

// Delete targets are relative to the directory a previous cd moved to.
function relocate(action: DeleteAction, dir?: string): DeleteAction {
	return dir !== undefined
		? { ...action, targets: action.targets.map((t) => within(dir, t)) }
		: action;
}

export function shellDeleteActions(command: string): DeleteAction[] {
	const actions: DeleteAction[] = [];
	for (const entry of located(command)) {
		const { words, substitutions, stdin, dir, start } = entry;
		for (const body of substitutions)
			for (const action of shellDeleteActions(body))
				actions.push(relocate(action, entry.shellDir));
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		if (script) {
			for (const action of shellDeleteActions(script))
				actions.push(relocate(action, dir));
			continue;
		}
		const action = deleteAction(
			name,
			args.map(({ value }) => value),
		);
		if (action) actions.push(relocate(action, dir));
	}
	return actions;
}

function deleteAction(
	name: string,
	argValues: string[],
): DeleteAction | undefined {
	if (deleteCommands.test(name)) {
		const targets = deleteTargets(name, argValues);
		return targets.length ? { via: name, targets } : undefined;
	}
	if (name === "git") {
		const parsed = gitSubcommand(argValues);
		if (parsed?.sub !== "rm" || parsed.rest.includes("--cached")) return;
		const targets = operands(parsed.rest)
			.filter(literalGitTarget)
			.map((target) => within(parsed.dir, target));
		return targets.length ? { via: "git rm", targets } : undefined;
	}
	if (name === "find") {
		const exec = argValues.findIndex((arg) => findExec.test(arg));
		const execProgram = (argValues[exec + 1] ?? "")
			.split(/[\\/]/)
			.pop()
			?.toLowerCase();
		if (
			argValues.includes("-delete") ||
			(exec !== -1 && deleteCommands.test(execProgram ?? ""))
		)
			return {
				via: "find",
				targets: findRoots(argValues),
				// Alternatives and negations can reach paths without the name, and
				// the value of a variable is unknown.
				...(!argValues.some((arg) =>
					/^(?:!|-not|-o|-or|,)$|[$`]/.test(arg),
				) && {
					names: argValues.filter((_, index) =>
						/^-i?name$/.test(argValues[index - 1] ?? ""),
					),
				}),
			};
	}
}

const cdCommands = /^(?:cd|chdir|pushd|popd|(?:set|push|pop)-location|sl)$/;
const unprefixed = /^(?:[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$)|\$null$|nul$|&\d$)/i;

const workingFolder = /^\$(?:PWD|\{PWD\}|\(pwd\))(?=[\\/])/i;

// Joins a path onto the directory a previous cd moved to; absolute and null
// targets stay as they are.
export function within(dir: string | undefined, path: string): string {
	const target = path.replace(workingFolder, ".");
	return dir === undefined || unprefixed.test(target)
		? target
		: `${dir}/${target}`;
}

// Commands with the directory a previous cd left them in, relative to the
// hook cwd. A cd inside subshell parentheses ends with them.
function* located(command: string) {
	type Location = {
		dir: string | undefined;
		previous: string | undefined;
		stack: (string | undefined)[];
	};
	let location: Location = { dir: undefined, previous: undefined, stack: [] };
	const outer: Location[] = [];
	for (const entry of commands(command)) {
		while (outer.length > entry.depth) location = outer.pop() ?? location;
		while (outer.length < entry.depth) outer.push(location);
		const { dir, previous, stack } = location;
		const programLocation = commandStart(entry.words, dir);
		const { start } = programLocation;
		// env -C affects the program, not shell redirects or substitutions.
		yield { ...entry, shellDir: dir, ...programLocation };
		const command = wrapperName(entry.words[start]);
		if (!cdCommands.test(command)) continue;
		const program = command.replace(/^(push|pop)-location$/, "$1d");
		const args = entry.words.slice(start + 1).map(({ value }) => value);
		const { path, positional } = powerShellArgs(args);
		const target = path ?? positional[0];
		if (program === "popd" || (program === "pushd" && target === undefined)) {
			if (!stack.length) continue;
			const remaining = stack.slice(0, -1);
			location = {
				dir: stack.at(-1),
				previous: dir,
				stack: program === "pushd" ? [...remaining, dir] : remaining,
			};
		} else {
			location = {
				// A bare cd goes home; a lone '-' returns to the previous directory.
				dir:
					target === undefined && args.includes("-")
						? previous
						: within(dir, target ?? "~"),
				previous: dir,
				stack: program === "pushd" ? [...stack, dir] : stack,
			};
		}
	}
}

// Literal arguments of common inline filesystem calls. A copy only changes its
// destination, a rename changes both paths, and open defaults to read mode.
// pathlib methods write the path given to Path(...), not their own argument.
const pathlibCall =
	/\bPath\s*\(\s*(['"`])([^'"`]+)\1\s*\)\s*\.\s*(write_text|write_bytes|touch|mkdir|unlink|rmdir|rename|replace|open)\s*\(\s*(?:(['"`])([^'"`]*)\4)?/g;

export function inlineWriteTargets(code: string) {
	const paths: { path: string; removes: boolean }[] = [];
	// Collapse escaped backslashes ("C:\\\\src") to one; "+" is a real mode.
	const source = code.replace(/\\+/g, "\\");
	for (const match of source.matchAll(pathlibCall)) {
		const [, , path = "", method = "", , arg] = match;
		if (method === "open" && !/[wax+]/i.test(arg ?? "")) continue;
		const moves = method === "rename" || method === "replace";
		paths.push({
			path,
			removes: moves || method === "unlink" || method === "rmdir",
		});
		if (moves && arg) paths.push({ path: arg, removes: false });
	}
	const calls =
		/\b(write\w*|append(?:File|All)\w*|copy\w*|cp(?:Sync)?|rename\w*|os\.replace|mkdir\w*|rm\w*|unlink\w*|open\w*|create(?:WriteStream|File\w*)?|move\w*|save\w*|touch\w*|truncate\w*|chmod\w*|remove\w*)\s*\(\s*(['"`])([^'"`]+)\2(?:\s*,\s*(?:mode\s*=\s*)?(['"`])([^'"`]*)\4)?/gi;
	for (const match of source.matchAll(calls)) {
		// A method on Path(...) was read above; its argument is content.
		if (/\bPath\s*\([^()]*\)\s*\.\s*$/.test(source.slice(0, match.index)))
			continue;
		const [, name = "", , first = "", , second] = match;
		// stdout.write("text") and file.write("text") take content, not a path.
		if (
			/^write$/i.test(name) &&
			/\.$/.test(source.slice(0, match.index)) &&
			!/\b(?:Bun|IO|File)\.$/.test(source.slice(0, match.index))
		)
			continue;
		const copy = /^(?:copy|cp)/i.test(name);
		const moves = /^(?:rename|os\.replace|move)/i.test(name);
		if ((copy || moves) && second) paths.push({ path: second, removes: false });
		if (copy) continue;
		if (/^open/i.test(name) && !/[wax+]/i.test(second ?? "")) continue;
		paths.push({
			path: first,
			removes: moves || /^(?:rm|unlink|remove)/i.test(name),
		});
	}
	return paths;
}

export function inlineWritePaths(code: string): string[] {
	return inlineWriteTargets(code).map(({ path }) => path);
}

// Git writes both named worktree paths and repository metadata. Resolve -C
// relative to the shell cwd so a sibling legacy checkout can be protected.
function gitWriteTargets(
	args: string[],
	repositoryPaths: boolean,
): WriteTarget[] {
	const parsed = gitSubcommand(args);
	if (!parsed) return [];
	const { sub, rest, dir } = parsed;
	if (
		rest.includes("--help") ||
		rest.includes("-h") ||
		rest.includes("--dry-run")
	)
		return [];
	let targets = gitWorktreePaths(sub, rest);
	if (repositoryPaths) {
		if (sub === "rm") targets = operands(rest);
		if (
			/^(?:add|commit|merge|rebase|apply|cherry-pick|revert|fetch|pull|switch|reset|rm|mv|am)$/.test(
				sub,
			) ||
			(sub === "stash" && !/^(?:list|show)$/.test(operands(rest)[0] ?? "")) ||
			(sub === "checkout" && !rest.includes("--")) ||
			(sub === "restore" && rest.includes("--staged"))
		)
			targets.push(".git");
	}
	return targets
		.filter(literalGitTarget)
		.map((target) => ({ target: within(dir, target), via: "git" }));
}

export function shellWriteTargets(
	command: string,
	repositoryPaths = false,
): WriteTarget[] {
	const targets: WriteTarget[] = [];
	let dir: string | undefined;
	const push = (target: string, via: string) =>
		targets.push({ target: within(dir, target), via });
	const pushWrite = (write: WriteTarget) => {
		if (!repositoryPaths && isInlineInterpreter(write.via)) {
			targets.push({
				...write,
				dir: write.dir === undefined ? dir : within(dir, write.dir),
			});
		} else push(write.target, write.via);
	};
	const pushNested = (script: string) => {
		for (const nested of shellWriteTargets(script, repositoryPaths))
			pushWrite(nested);
	};
	for (const entry of located(command)) {
		const { words, redirects, substitutions, stdin } = entry;
		dir = entry.shellDir;
		for (const body of substitutions) pushNested(body);
		for (const target of redirects) push(target, "redirect");

		dir = entry.dir;
		const { start } = entry;
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		if (cdCommands.test(name)) continue;
		const script = shellScript(name, args, stdin);
		if (script) {
			pushNested(script);
			continue;
		}

		// Only Guard knows which paths are protected, including mentions in code.
		const code = inlineScript(name, args, stdin);
		if (code && repositoryPaths) {
			for (const literal of inlineWritePaths(code)) push(literal, name);
		} else if (code) targets.push({ target: code, via: name, dir });
		const values = args.map(({ value }) => value);
		if (name === "git") {
			for (const write of gitWriteTargets(values, repositoryPaths))
				pushWrite(write);
			continue;
		}
		let paths = commandTargets(name, values);
		if (repositoryPaths && deleteCommands.test(name))
			paths = deleteTargets(name, values);
		else if (repositoryPaths && name === "find")
			paths = deleteAction(name, values)?.targets ?? paths;
		for (const target of paths) {
			if (target) push(target, name);
		}
	}
	return targets;
}

const runtimeInterpreters = /^(?:node|bun|deno)$/;
const trumeScript = /(?:^|[\\/])(?:trume\.js|cli\.ts)$/i;

function trumeArgs(
	program: Word | undefined,
	args: string[],
): string[] | undefined {
	const name = wrapperName(program).replace(/@.+$/, "");
	if (name === "trume") return args;
	if (!runtimeInterpreters.test(name)) return;
	const index = args.findIndex((arg) => trumeScript.test(arg));
	if (index !== -1) return args.slice(index + 1);
}

// Recognize literal child-process arguments without evaluating inline code.
const scriptString = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/;
const scriptArray = String.raw`\[\s*(?:${scriptString.source}(?:\s*,\s*${scriptString.source})*\s*,?)?\s*\]`;
const processCall = new RegExp(
	String.raw`\b(?:(?:exec|execSync|system|popen)\s*\(\s*(?<shell>${scriptString.source})|(?:execFile|execFileSync|spawn|spawnSync|run|call|check_call|check_output|Popen)\s*\(\s*(?:(?<program>${scriptString.source})\s*,\s*)?(?<argv>${scriptArray}))\s*(?=[,)])`,
	"g",
);

function scriptWord(literal: string): Word {
	return {
		value: literal.slice(1, -1).replace(/\\([\\'"])/g, "$1"),
		raw: literal,
	};
}

function inlineTrumeInvocations(code: string): string[][] {
	const invocations: string[][] = [];
	const strings = new RegExp(scriptString.source, "g");
	for (const { groups } of code.matchAll(processCall)) {
		if (groups?.shell) {
			invocations.push(...trumeInvocations(scriptWord(groups.shell).value));
		} else if (groups?.argv) {
			const words = [...groups.argv.matchAll(strings)].map(([literal]) =>
				scriptWord(literal),
			);
			const program = groups.program
				? scriptWord(groups.program)
				: words.shift();
			const args = trumeArgs(
				program,
				words.map(({ value }) => value),
			);
			if (args) invocations.push(args);
		}
	}
	return invocations;
}

type ReadArgument = { target: string; recursive: boolean };

// Long options with a separate value. --option=value is already one word.
const searchValue =
	/^--(?:regexp|file|glob|iglob|type|type-not|type-add|type-clear|replace|encoding|engine|pre|pre-glob|ignore-file|include|exclude|exclude-from|exclude-dir|directories|devices|binary-files|label|colors|context|before-context|after-context|context-separator|group-separator|max-count|max-depth|max-filesize|max-columns|threads|sort|sortr|path-separator|field-match-separator|field-context-separator)$/;

function searchArguments(name: string, args: Word[]): ReadArgument[] {
	const rg = name === "rg";
	const shortValue = rg ? /[defgjmrtABCEMT]/ : /[defmABCD]/;
	let recursive = rg;
	let patternOption = false;
	const paths: string[] = [];
	// Pattern and ignore files are themselves read, without recursion.
	const files: ReadArgument[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]?.value ?? "";
		if (arg === "--") {
			paths.push(...args.slice(i + 1).map(({ value }) => value));
			break;
		}
		if (arg.startsWith("--")) {
			if (rg && arg === "--files") {
				recursive = false;
				patternOption = true;
			}
			if (/^--(?:regexp|file)(?:=|$)/.test(arg)) patternOption = true;
			if (/^--(?:dereference-)?recursive$/.test(arg)) recursive = true;
			if (/^--(?:file|ignore-file|exclude-from)(?:=|$)/.test(arg)) {
				const target = arg.includes("=")
					? arg.slice(arg.indexOf("=") + 1)
					: args[i + 1]?.value;
				if (target) files.push({ target, recursive: false });
			}
			if (searchValue.test(arg) || (rg && arg === "--color")) i++;
		} else if (arg.startsWith("-") && arg !== "-") {
			// A short option's value can follow it in the same word (-reTEXT).
			for (let j = 1; j < arg.length; j++) {
				const flag = arg.charAt(j);
				if (!rg && /[rR]/.test(flag)) recursive = true;
				if (!shortValue.test(flag)) continue;
				if (flag === "e" || flag === "f") patternOption = true;
				if (flag === "f") {
					const target = arg.slice(j + 1) || args[i + 1]?.value;
					if (target) files.push({ target, recursive: false });
				}
				if (j === arg.length - 1) i++;
				break;
			}
		} else paths.push(arg);
	}
	if (!patternOption) paths.shift();
	if (recursive && !paths.length) paths.push(".");
	return [...files, ...paths.map((target) => ({ target, recursive }))];
}

export function shellArguments(command: string): ReadArgument[] {
	return [...located(command)].flatMap((entry) => {
		const { words, inputs, substitutions, stdin, dir, shellDir, start } = entry;
		const name = wrapperName(words[start]);
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		const literal = ({ value }: Word) => ({
			target: value.replace(/^-(?:literalpath|path):/i, ""),
			recursive: false,
		});
		const own = script
			? shellArguments(script)
			: name === "grep" || name === "rg"
				? searchArguments(name, args)
				: args.map(literal);
		const shellInputs = [
			...inputs.map((target) => ({ target, recursive: false })),
			...substitutions.flatMap(shellArguments),
		];
		const resolve =
			(cwd?: string) =>
			({ target, recursive }: ReadArgument) => ({
				target: target.startsWith("-") ? target : within(cwd, target),
				recursive,
			});
		return [
			...(script ? [] : words.slice(0, start + 1).map(literal)),
			...shellInputs.map(resolve(shellDir)),
			...own.map(resolve(dir)),
		];
	});
}

export function trumeInvocations(command: string): string[][] {
	const invocations: string[][] = [];
	for (const { words, substitutions, stdin } of commands(command)) {
		for (const body of substitutions)
			invocations.push(...trumeInvocations(body));
		const { start } = commandStart(words);
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		if (script) {
			invocations.push(...trumeInvocations(script));
			continue;
		}
		const code = inlineScript(name, args, stdin);
		if (code) {
			invocations.push(...inlineTrumeInvocations(code));
			continue;
		}
		const values = trumeArgs(
			words[start],
			// The shell drops the backslash of \$ and an escaped backtick in double quotes.
			args.map(({ value, raw }) =>
				raw.startsWith('"') ? value.replace(/\\([$\x60])/g, "$1") : value,
			),
		);
		if (values) invocations.push(values);
	}
	return invocations;
}

type GhPrAction = {
	subcommand: "create" | "merge";
	detail: string;
	operands: string[];
	repo?: string;
};

const ghGlobalValueOption = /^(?:-R|--repo|--hostname|-H)$/;
const ghPrValueOption = /^(?:-R|--repo)$/;
const ghPrMergeValueOption =
	/^(?:-A|--author-email|-b|--body|-F|--body-file|--match-head-commit|-t|--subject|-R|--repo)$/;

function positionalAfterFlags(
	args: readonly string[],
	valueOption: RegExp,
): { value: string; rest: string[] } | null {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (valueOption.test(arg)) {
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return { value: arg, rest: args.slice(i + 1) };
	}
	return null;
}

export function shellGhPrActions(command: string): GhPrAction[] {
	const actions: GhPrAction[] = [];
	for (const { words, substitutions, stdin } of commands(command)) {
		for (const body of substitutions) actions.push(...shellGhPrActions(body));
		const { start } = commandStart(words);
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		if (script) {
			actions.push(...shellGhPrActions(script));
			continue;
		}
		if (name !== "gh") continue;
		const argValues = args.map(({ value }) => value);
		if (argValues.some((arg) => arg === "--help" || arg === "-h")) continue;
		const top = positionalAfterFlags(argValues, ghGlobalValueOption);
		if (top?.value !== "pr") continue;
		const sub = positionalAfterFlags(top.rest, ghPrValueOption);
		if (sub?.value !== "create" && sub?.value !== "merge") continue;
		let repo: string | undefined;
		for (let i = 0; i < argValues.length; i++) {
			const arg = argValues[i] ?? "";
			if (arg === "--") break;
			if (ghPrValueOption.test(arg)) repo = argValues[++i];
			else if (ghPrMergeValueOption.test(arg)) i++;
			else if (arg.startsWith("--repo=") || arg.startsWith("-R"))
				repo = arg.replace(/^(?:--repo=|-R=?)/, "");
		}
		actions.push({
			subcommand: sub.value,
			repo,
			detail: `gh pr ${sub.value}${sub.rest.length ? ` ${sub.rest.join(" ")}` : ""}`,
			operands: operands(sub.rest, ghPrMergeValueOption),
		});
	}
	return actions;
}
