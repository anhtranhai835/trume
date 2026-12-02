type WriteTarget = { target: string; via: string };
type Word = { value: string; raw: string };
// `substitutions` holds the bodies of $(...) and `...`: they run as commands
// of their own. `stdin` holds heredoc and `<<<` bodies: a shell or
// interpreter with no script argument runs them. `depth` counts the subshell
// parentheses around the command.
type Command = {
	words: Word[];
	redirects: string[];
	inputs: string[];
	substitutions: string[];
	stdin: string[];
	depth: number;
};

export type DangerousAction =
	| {
			category: "delete";
			via: string;
			targets: string[];
			argv?: string[];
			nested?: boolean;
	  }
	| {
			category: "git-destructive";
			via: string;
			detail: string;
			argv?: string[];
			nested?: boolean;
	  }
	| { category: "db-destructive"; via: string; detail: string }
	| { category: "inline-delete"; via: string; detail: string };

const singleQuoted = /'(?:''|[^'])*'/y;
// A lone `&` (bash background, PowerShell call operator) and subshell
// parentheses end a command too; `>&2` and `2>&1` stay redirects.
const operator =
	/(?<output>(?:\d+|[&*])?>>?(?:&(?:\d+|-))?)|(?<input><)|(?<separator>&&|\|\|?|&|[;()\r\n])/y;
const heredocOpener = /^<<(-)?[ \t]*(['"]?)(\\?[\w.+/-]+)\2(?=[\s;|&<>)]|$)/;
const escapable = /[;|&<>"'\s]/;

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
			// PowerShell escapes `" and ``; elsewhere a backtick substitutes.
			if (next === '"' || next === "\x60") i++;
			else {
				const end = backtickEnd(command, i);
				if (end !== -1) {
					subs.push(command.slice(i + 1, end - 1));
					i = end - 1;
				}
			}
		} else if (char === "$" && next === "(") {
			const end = substitutionEnd(command, i);
			subs.push(command.slice(i + 2, end - 1));
			i = end - 1;
		}
	}
	return -1;
}

// End of the $(...) opened at `start`, skipping quotes and heredoc bodies.
function substitutionEnd(command: string, start: number): number {
	let depth = 1;
	const heredocs: Heredoc[] = [];
	for (let i = start + 2; i < command.length; i++) {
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
		} else if (char === "(") {
			depth++;
		} else if (char === ")" && --depth === 0) {
			return i + 1;
		}
	}
	return command.length;
}

function* commands(command: string): Generator<Command> {
	let depth = 0;
	const fresh = (): Command => ({
		words: [],
		redirects: [],
		inputs: [],
		substitutions: [],
		stdin: [],
		depth,
	});
	let result = fresh();
	let redirect: "input" | "output" | "string" | undefined;
	let word: Word | undefined;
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
	};

	for (let i = 0; i < command.length; ) {
		const char = command.charAt(i);
		const next = command.charAt(i + 1);
		if (char === "@" && (next === "'" || next === '"')) {
			const opening = /^[ \t]*\r?\n/.exec(command.slice(i + 2));
			if (opening) {
				const body = i + 2 + opening[0].length;
				const close = new RegExp(`^${next}@`, "m").exec(command.slice(body));
				if (!close) break;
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
			if (end >= command.length) return;
			append(command.slice(i + 2, end), command.slice(i, end + 1));
			i = end + 1;
			continue;
		}
		if (char === "'") {
			singleQuoted.lastIndex = i;
			const literal = singleQuoted.exec(command)?.[0];
			// An unclosed quote is a syntax error: the shell runs nothing.
			if (!literal) return;
			append(literal.slice(1, -1).replaceAll("''", "'"), literal);
			i += literal.length;
			continue;
		}
		if (char === '"') {
			let subs: string[] = [];
			const name = wrapperName(result.words[commandStart(result.words)]) ?? "";
			const backslash = !(contentCommands.test(name) || /-item$/.test(name));
			let end = doubleQuotedEnd(command, i, subs, backslash);
			if (end === -1) {
				subs = [];
				end = doubleQuotedEnd(command, i, subs, false);
			}
			if (end === -1) return;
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
			result.substitutions.push(command.slice(i + 2, end - 1));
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

		operator.lastIndex = i;
		const match =
			(word === undefined || /[><;()\r\n|&]/.test(char)) &&
			operator.exec(command);
		if (match) {
			finishWord();
			i += match[0].length;
			if (match.groups?.separator) {
				yield result;
				if (char === "(") depth++;
				else if (char === ")") depth = Math.max(0, depth - 1);
				result = fresh();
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
	yield result;
}

const jsInterpreter = /^(?:node|bun|deno)$/;
const pythonInterpreter = /^(?:python3?|py)$/;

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

const psPaths = /^-(?:path|literalpath|filepath|destination|name)$/;
const psValues =
	/^-(?:value|encoding|width|itemtype|filter|include|exclude|credential|outbuffer)$/;
const psCommon =
	/^-(?:(?:error|warning|information|progress)action|(?:error|warning|information|out|pipeline)variable)$/;

function powerShellArgs(args: string[]) {
	const named = new Map<string, string>();
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (!arg.startsWith("-")) {
			positional.push(arg);
			continue;
		}
		const colon = arg.indexOf(":");
		const name = (colon === -1 ? arg : arg.slice(0, colon)).toLowerCase();
		if (psPaths.test(name) || psValues.test(name) || psCommon.test(name)) {
			const value = colon === -1 ? (args[++i] ?? "") : arg.slice(colon + 1);
			named.set(name, value);
		}
	}
	return {
		named,
		positional,
		path:
			named.get("-literalpath") ?? named.get("-path") ?? named.get("-filepath"),
	};
}

const contentCommands = /^(?:set-content|add-content|out-file|sc|ac)$/;
const pathCommands = /^(?:tee|touch|mkdir|md|new-item)$/;
const transferCommands = /^(?:cp|copy|copy-item|mv|move|move-item)$/;

function transferTargets(name: string, args: string[]): string[] {
	const copy = name.startsWith("c");
	const ps = powerShellArgs(args);
	const destination = ps.named.get("-destination");
	if (ps.named.size || name.endsWith("-item")) {
		const [source, to] =
			ps.path === undefined ? ps.positional : [ps.path, ps.positional[0]];
		return [copy ? "" : (source ?? ""), destination ?? to ?? ""];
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
	return files.length < 2 ? [] : copy ? files.slice(-1) : files;
}

function sedTargets(args: string[]): string[] {
	if (!args.some((arg) => /^-i|^--in-place(?:=|$)/.test(arg))) return [];
	const files = operands(args, /^(?:-[ef]|--expression|--file)$/);
	const hasScript = args.some((arg) =>
		/^-[ef]|^--(?:expression|file)(?:=|$)/.test(arg),
	);
	return hasScript ? files : files.slice(1);
}

function commandTargets(name: string, args: string[]): string[] {
	if (contentCommands.test(name)) {
		const { path, positional } = powerShellArgs(args);
		return [path ?? positional[0] ?? ""];
	}
	if (deleteCommands.test(name)) return deleteTargets(name, args);
	if (pathCommands.test(name)) {
		const { named, path, positional } = powerShellArgs(args);
		const paths =
			path !== undefined ? [path] : named.size ? positional : operands(args);
		const item = name === "new-item" ? named.get("-name") : undefined;
		if (item === undefined) return paths;
		return paths.length ? paths.map((parent) => `${parent}/${item}`) : [item];
	}
	if (transferCommands.test(name)) return transferTargets(name, args);
	if (name === "sed") return sedTargets(args);
	if (name === "truncate")
		return operands(args, /^(?:-[co]*[sr]|--size|--reference)$/);
	return [];
}

function gitWorktreePaths(sub: string, args: string[]): string[] {
	if (sub === "mv") return operands(args);
	if (sub === "checkout") {
		const separator = args.indexOf("--");
		if (separator !== -1) return args.slice(separator + 1);
		// `-b`/`-B`/`--orphan` start a branch. Otherwise every operand may be
		// a path: `git checkout HEAD file` restores file, and a lone operand
		// can be a branch or a file.
		if (args.some((arg) => /^(?:-[bB]|--orphan)$/.test(arg))) return [];
		const files = operands(args);
		if (files.length > 1) return files.slice(1);
		return files.filter((file) => /[\\/.]/.test(file));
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
	return [];
}

// Index of the option that takes the script, or -1. Options in `values`
// take the next word as their value (`bash -o pipefail -c ...`).
function scriptFlag(
	args: Word[],
	flags: RegExp,
	prefix = "-",
	values?: RegExp,
): number {
	for (let index = 0; index < args.length; index++) {
		const value = args[index]?.value ?? "";
		if (flags.test(value)) return index;
		if (values?.test(value)) {
			index++;
			continue;
		}
		if (!value.startsWith(prefix) || /^(?:--|-f|-file)$/i.test(value)) break;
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
		const flag = scriptFlag(args, /^-[a-zA-Z]*c$/, "-", shellValueOptions);
		if (flag !== -1) return args[flag + 1]?.value;
		const reads = scriptFlag(args, /^(?!-)/, "-", shellValueOptions);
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
		cmd ? "/" : "-",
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
		js ? /^(?:-e|-p|--eval(?:=.*)?)$/s : /^-c$/,
		"-",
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
	return option.startsWith("--eval=") ? option.slice(7) : args[flag + 1]?.value;
}

const deleteCommands = /^(?:rm|rmdir|del|erase|rd|remove-item|ri|unlink)$/;
const cmdSlashFlagCommands = /^(?:del|erase|rd|rmdir)$/;
const helpFlag = /^(?:-h|--help|-V|--version|\/\?)$/i;

function deleteTargets(name: string, args: string[]): string[] {
	if (args.length === 0 || args.every((arg) => helpFlag.test(arg))) return [];
	const filtered = cmdSlashFlagCommands.test(name)
		? args.filter((arg) => !/^\/[a-z](?::[a-z-]+)?$/i.test(arg))
		: args;
	const { named, path, positional } = powerShellArgs(filtered);
	const targets =
		path !== undefined ? [path] : named.size ? positional : operands(filtered);
	return targets.filter(Boolean);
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

function gitDangerousAction(
	args: string[],
	argv: string[],
	nested: boolean,
): DangerousAction | undefined {
	const parsed = gitSubcommand(args);
	if (!parsed) return;
	const { sub, rest, dir } = parsed;
	if (rest.some((arg) => arg === "--help" || arg === "-h")) return;
	const meta = { argv, ...(nested && { nested: true }) };
	const detail = `git ${sub}${rest.length ? ` ${rest.join(" ")}` : ""}`;

	switch (sub) {
		case "rm": {
			const targets = operands(rest, /^--pathspec-from-file$/)
				.filter(Boolean)
				.map((target) => within(dir, target));
			if (!targets.length) return;
			return { category: "delete", via: "git rm", targets, ...meta };
		}
		case "reset":
			if (rest.includes("--hard")) {
				return { category: "git-destructive", via: "git", detail, ...meta };
			}
			return;
		case "clean":
			if (
				rest.some(
					(arg) => arg === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg),
				)
			) {
				return;
			}
			return { category: "git-destructive", via: "git", detail, ...meta };
		case "push":
			if (
				rest.some(
					(arg) =>
						arg === "--force" ||
						/^--force-with-lease(?:=|$)/.test(arg) ||
						arg === "--force-if-includes" ||
						/^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg),
				)
			) {
				return { category: "git-destructive", via: "git", detail, ...meta };
			}
			return;
		case "branch": {
			const forceDelete =
				rest.some((arg) => /^-[a-zA-Z]*D[a-zA-Z]*$/.test(arg)) ||
				(rest.some((arg) => arg === "--delete" || arg === "-d") &&
					rest.some((arg) => arg === "--force" || arg === "-f"));
			if (forceDelete) {
				return { category: "git-destructive", via: "git", detail, ...meta };
			}
			return;
		}
		case "checkout": {
			const dash = rest.indexOf("--");
			const flags = dash === -1 ? rest : rest.slice(0, dash);
			const afterDash = dash === -1 ? [] : rest.slice(dash + 1);
			const isForce = flags.some(
				(arg) => arg === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg),
			);
			const isRoot = (value: string) =>
				value === "." || value === "./" || value === ":/";
			const wipesRoot =
				afterDash.some(isRoot) ||
				(dash === -1 &&
					!flags.some(
						(arg) => arg === "-b" || arg === "-B" || arg === "--orphan",
					) &&
					operands(rest).some(isRoot));
			if (isForce || wipesRoot) {
				return { category: "git-destructive", via: "git", detail, ...meta };
			}
			return;
		}
		case "restore": {
			const dash = rest.indexOf("--");
			const flags = dash === -1 ? rest : rest.slice(0, dash);
			if (
				flags.some((arg) => arg === "--staged" || arg === "-S") &&
				!flags.some((arg) => arg === "--worktree" || arg === "-W")
			) {
				return;
			}
			const paths = operands(rest, /^(?:-s|--source|--pathspec-from-file)$/);
			if (
				paths.some((value) => value === "." || value === "./" || value === ":/")
			) {
				return { category: "git-destructive", via: "git", detail, ...meta };
			}
			return;
		}
	}
}

const sqlClients =
	/^(?:psql|mysql|mariadb|sqlite3|sqlite|sqlcmd|duckdb|clickhouse-client|cockroach|turso|usql|pgcli|mycli|litecli)$/;
const sqlDestructive =
	/\b(?:drop\s+(?:table|database|schema|index|view|trigger|function)|truncate(?:\s+table)?)\b/i;

const wrapperName = (word: Word | undefined) =>
	(word?.value.split(/[\\/]/).pop() ?? "")
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
// Wrapper options that take the next word as their value.
const wrapperValues: Record<string, RegExp> = {
	env: /^-(?:u|-unset|C|-chdir|S|-split-string)$/,
	exec: /^-a$/,
	nice: /^-(?:n|-adjustment)$/,
	timeout: /^-(?:s|-signal|k|-kill-after)$/,
	npx: /^-(?:p|-package)$/,
	bunx: /^-(?:p|-package)$/,
	pnpx: /^-(?:p|-package)$/,
	sudo: /^-[ugCDhpRrTt]$/,
	doas: /^-[uC]$/,
};

// Index of the program a command really runs: past VAR=value prefixes, a
// `{` group, PowerShell's `&` / `.` call operators and wrappers such as env,
// nohup, timeout or npx. Wrapping must not hide `trume override` or `rm`.
function commandStart(words: readonly Word[]): number {
	let i = 0;
	for (;;) {
		const word = words[i];
		if (!word) return i;
		if (/^[A-Za-z_]\w*=/.test(word.value) || /^[{&.]$/.test(word.value)) {
			i++;
			continue;
		}
		const name = wrapperName(word);
		const next = wrapperName(words[i + 1]);
		let skip: number;
		if (
			/^(?:env|command|builtin|exec|nohup|nice|time|timeout|npx|bunx|pnpx|sudo|doas)$/.test(
				name,
			)
		)
			skip = 1;
		else if (
			((name === "npm" || name === "pnpm" || name === "yarn") &&
				(next === "exec" || next === "dlx")) ||
			(name === "bun" && next === "x") ||
			(name === "bundle" && next === "exec") ||
			((name === "poetry" || name === "uv") && next === "run")
		)
			skip = 2;
		else return i;
		i += skip;
		// Options, env assignments and timeout's duration before the program.
		for (;;) {
			const arg = words[i]?.value ?? "";
			if (arg === "--") {
				i++;
				break;
			}
			if (wrapperValues[name]?.test(arg)) i += 2;
			else if (
				(arg.startsWith("-") && arg !== "-") ||
				(name === "env" && /^[A-Za-z_]\w*=/.test(arg)) ||
				(name === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(arg))
			)
				i++;
			else break;
		}
	}
}

function unwrapPackageRunner(
	name: string,
	args: string[],
): { tool: string; args: string[] } {
	const normalizeTool = (raw: string) =>
		(raw.split(/[\\/]/).pop() ?? raw).toLowerCase().replace(/\.exe$/, "");
	if (name === "npx" || name === "bunx" || name === "pnpx") {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i] ?? "";
			if (arg === "-p" || arg === "--package" || arg === "-c") {
				i++;
				continue;
			}
			if (arg.startsWith("-")) continue;
			return { tool: normalizeTool(arg), args: args.slice(i + 1) };
		}
	}
	if (
		((name === "npm" || name === "pnpm") &&
			(args[0] === "exec" || args[0] === "dlx")) ||
		(name === "bun" && args[0] === "x") ||
		(name === "yarn" && (args[0] === "exec" || args[0] === "dlx")) ||
		(name === "bundle" && args[0] === "exec") ||
		((name === "poetry" || name === "uv") && args[0] === "run")
	) {
		const rest = args.slice(1).filter((arg) => arg !== "--");
		const [first, ...tail] = rest;
		if (first) return { tool: normalizeTool(first), args: tail };
	}
	if (name === "yarn" && args[0] && !args[0].startsWith("-")) {
		return { tool: normalizeTool(args[0]), args: args.slice(1) };
	}
	return { tool: name, args };
}

function dbDangerousAction(
	name: string,
	rawArgs: string[],
): DangerousAction | undefined {
	const { tool, args } = unwrapPackageRunner(name, rawArgs);
	if (tool === "dropdb" || tool === "dropuser") {
		return {
			category: "db-destructive",
			via: tool,
			detail: `${tool}${args.length ? ` ${args.join(" ")}` : ""}`,
		};
	}
	if (sqlClients.test(tool)) {
		const match = args.find((arg) => sqlDestructive.test(arg));
		if (match) {
			return {
				category: "db-destructive",
				via: tool,
				detail: `${tool}: ${match.trim()}`,
			};
		}
	}
	if (tool === "mongosh" || tool === "mongo") {
		const match = args.find((arg) =>
			/\bdrop(?:Database|Collection)?\s*\(/i.test(arg),
		);
		if (match) {
			return {
				category: "db-destructive",
				via: tool,
				detail: `${tool}: ${match.trim()}`,
			};
		}
	}
	if (tool === "redis-cli") {
		const match = args.find((arg) => /\b(?:flushall|flushdb)\b/i.test(arg));
		if (match) {
			return {
				category: "db-destructive",
				via: tool,
				detail: `redis-cli ${match.trim()}`,
			};
		}
	}
	if (tool === "prisma") {
		if (args[0] === "migrate" && args[1] === "reset") {
			return {
				category: "db-destructive",
				via: "prisma",
				detail: "prisma migrate reset",
			};
		}
		if (
			args[0] === "db" &&
			args[1] === "push" &&
			args.includes("--force-reset")
		) {
			return {
				category: "db-destructive",
				via: "prisma",
				detail: "prisma db push --force-reset",
			};
		}
	}
	if (tool === "supabase" && args[0] === "db" && args[1] === "reset") {
		return {
			category: "db-destructive",
			via: "supabase",
			detail: "supabase db reset",
		};
	}
	if (tool === "drizzle-kit" && args[0] === "drop") {
		return {
			category: "db-destructive",
			via: "drizzle-kit",
			detail: "drizzle-kit drop",
		};
	}
	if (
		tool === "knex" &&
		args[0] === "migrate:rollback" &&
		args.includes("--all")
	) {
		return {
			category: "db-destructive",
			via: "knex",
			detail: "knex migrate:rollback --all",
		};
	}
	if (tool === "rails" || tool === "rake") {
		const task = args.find((arg) =>
			/^db:(?:drop|reset|purge|schema:load)$/i.test(arg),
		);
		if (task) {
			return {
				category: "db-destructive",
				via: tool,
				detail: `${tool} ${task}`,
			};
		}
	}
	if (tool === "php" && args[0] === "artisan") {
		const task = args.find((arg) =>
			/^(?:migrate:fresh|migrate:reset|db:wipe)$/i.test(arg),
		);
		if (task) {
			return {
				category: "db-destructive",
				via: "artisan",
				detail: `php artisan ${task}`,
			};
		}
	}
	if (
		pythonInterpreter.test(tool) &&
		args[0]?.endsWith("manage.py") &&
		args[1] === "flush"
	) {
		return {
			category: "db-destructive",
			via: "django",
			detail: "manage.py flush",
		};
	}
	if (tool === "django-admin" && args[0] === "flush") {
		return {
			category: "db-destructive",
			via: "django-admin",
			detail: "django-admin flush",
		};
	}
	if (tool === "typeorm" && args[0] === "schema:drop") {
		return {
			category: "db-destructive",
			via: "typeorm",
			detail: "typeorm schema:drop",
		};
	}
	if (
		(tool === "sequelize" || tool === "sequelize-cli") &&
		args[0] === "db:drop"
	) {
		return {
			category: "db-destructive",
			via: tool,
			detail: `${tool} db:drop`,
		};
	}
	if (tool === "alembic" && args[0] === "downgrade" && args[1] === "base") {
		return {
			category: "db-destructive",
			via: "alembic",
			detail: "alembic downgrade base",
		};
	}
	if (tool === "flyway" && args[0] === "clean") {
		return {
			category: "db-destructive",
			via: "flyway",
			detail: "flyway clean",
		};
	}
	if (
		tool === "liquibase" &&
		(args[0] === "drop-all" || args[0] === "dropAll")
	) {
		return {
			category: "db-destructive",
			via: "liquibase",
			detail: `liquibase ${args[0]}`,
		};
	}
}

const codeStringLiteral =
	/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

function inlineDeleteDetail(code: string, callPattern: RegExp): string | null {
	const stripped = code.replace(codeStringLiteral, '""');
	const match = callPattern.exec(stripped);
	if (!match) return null;
	const original = callPattern.exec(code);
	if (original) {
		const afterParen = code.slice(original.index + original[0].length);
		const firstArg = /^\s*(?:"([^"\\]+)"|'([^'\\]+)')/.exec(afterParen);
		const target = firstArg?.[1] ?? firstArg?.[2];
		if (target) return target;
	}
	return match[0].replace(/\s*\($/, "").replace(/^\.\s*/, "");
}

function inlineDeleteAction(
	name: string,
	code: string,
): DangerousAction | undefined {
	if (jsInterpreter.test(name)) {
		const callPattern =
			/\b(?:rmSync|unlinkSync|rmdirSync)\s*\(|\.\s*(?:rm|unlink|rmdir)\s*\(/;
		const stripped = code.replace(codeStringLiteral, '""');
		const directFsCall =
			/\b(?:node:)?fs(?:\/promises)?\b/.test(code) &&
			/\b(?:rm|unlink|rmdir)\s*\(/.test(stripped);
		const detail =
			inlineDeleteDetail(code, callPattern) ??
			(directFsCall
				? inlineDeleteDetail(code, /\b(?:rm|unlink|rmdir)\s*\(/)
				: null);
		if (detail) {
			return { category: "inline-delete", via: name, detail };
		}
		return;
	}
	if (pythonInterpreter.test(name)) {
		const callPattern =
			/\b(?:os\.(?:remove|unlink|rmdir|removedirs)|shutil\.rmtree)\s*\(|\.\s*(?:unlink|rmdir)\s*\(/;
		const stripped = code.replace(codeStringLiteral, '""');
		const importedCall =
			/\bfrom\s+(?:os|shutil)\s+import\b/.test(stripped) &&
			/\b(?:remove|unlink|rmdir|removedirs|rmtree)\s*\(/.test(stripped);
		const detail =
			inlineDeleteDetail(code, callPattern) ??
			(importedCall
				? inlineDeleteDetail(
						code,
						/\b(?:remove|unlink|rmdir|removedirs|rmtree)\s*\(/,
					)
				: null);
		if (detail) {
			return { category: "inline-delete", via: name, detail };
		}
	}
}

// Delete targets are relative to the directory a previous cd moved to.
function relocate(action: DangerousAction, dir?: string): DangerousAction {
	return action.category === "delete" && dir !== undefined
		? { ...action, targets: action.targets.map((t) => within(dir, t)) }
		: action;
}

export function shellDangerousActions(
	command: string,
	nested = false,
): DangerousAction[] {
	const actions: DangerousAction[] = [];
	for (const { words, substitutions, stdin, dir } of located(command)) {
		for (const body of substitutions)
			for (const action of shellDangerousActions(body, true))
				actions.push(relocate(action, dir));
		const start = commandStart(words);
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		if (script) {
			for (const action of shellDangerousActions(script, true))
				actions.push(relocate(action, dir));
			continue;
		}
		const before = actions.length;
		pushActions(name, args, words, nested, actions, stdin);
		for (let i = before; i < actions.length; i++) {
			const action = actions[i];
			if (action) actions[i] = relocate(action, dir);
		}
	}
	return actions;
}

function pushActions(
	name: string,
	args: Word[],
	words: Word[],
	nested: boolean,
	actions: DangerousAction[],
	stdin: readonly string[],
): void {
	const code = inlineScript(name, args, stdin);
	if (code) {
		const inlineAction = inlineDeleteAction(name, code);
		if (inlineAction) actions.push(inlineAction);
		return;
	}

	const argValues = args.map(({ value }) => value);
	const argv = words.map(({ value }) => value);
	if (deleteCommands.test(name)) {
		const targets = deleteTargets(name, argValues);
		if (targets.length) {
			actions.push({
				category: "delete",
				via: name,
				targets,
				argv,
				...(nested && { nested: true }),
			});
		}
		return;
	}
	if (name === "git") {
		const gitAction = gitDangerousAction(argValues, argv, nested);
		if (gitAction) actions.push(gitAction);
		return;
	}
	if (name === "find") {
		const exec = argValues.findIndex((arg) =>
			/^-(?:exec|execdir|ok|okdir)$/.test(arg),
		);
		const execProgram = (argValues[exec + 1] ?? "")
			.split(/[\\/]/)
			.pop()
			?.toLowerCase();
		if (
			argValues.includes("-delete") ||
			(exec !== -1 && deleteCommands.test(execProgram ?? ""))
		) {
			// Start paths come before the first test, action or operator.
			const first = argValues.findIndex((arg) => /^[-(!]/.test(arg));
			const roots = first === -1 ? argValues : argValues.slice(0, first);
			actions.push({
				category: "delete",
				via: "find",
				targets: roots.length ? roots : ["."],
				argv,
				...(nested && { nested: true }),
			});
		}
		return;
	}
	const dbAction = dbDangerousAction(name, argValues);
	if (dbAction) actions.push(dbAction);
}

const cdCommands = /^(?:cd|chdir|pushd|set-location|sl)$/;
const unprefixed = /^(?:[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$)|\$null$|nul$|&\d$)/i;

// Joins a path onto the directory a previous cd moved to; absolute and null
// targets stay as they are.
function within(dir: string | undefined, target: string): string {
	return dir === undefined || unprefixed.test(target)
		? target
		: `${dir}/${target}`;
}

// Commands with the directory a previous cd left them in, relative to the
// hook cwd. A cd inside subshell parentheses ends with them.
function* located(
	command: string,
): Generator<Command & { dir: string | undefined }> {
	let dir: string | undefined;
	const outer: (string | undefined)[] = [];
	for (const entry of commands(command)) {
		while (outer.length > entry.depth) dir = outer.pop();
		while (outer.length < entry.depth) outer.push(dir);
		yield { ...entry, dir };
		const start = commandStart(entry.words);
		const program = entry.words[start]?.value.split(/[\\/]/).pop();
		if (!cdCommands.test(program?.toLowerCase() ?? "")) continue;
		const { path, positional } = powerShellArgs(
			entry.words.slice(start + 1).map(({ value }) => value),
		);
		// No operand means the home directory, which is outside the project.
		dir = within(dir, path ?? positional[0] ?? "~");
	}
}

// Literal arguments of common inline filesystem calls. A copy only changes its
// destination, a rename changes both paths, and open defaults to read mode.
// pathlib methods write the path given to Path(...), not their own argument.
const pathlibCall =
	/\bPath\s*\(\s*(['"`])([^'"`]+)\1\s*\)\s*\.\s*(write_text|write_bytes|touch|mkdir|unlink|rmdir|rename|replace|open)\s*\(\s*(?:(['"`])([^'"`]*)\4)?/g;

export function inlineWritePaths(code: string): string[] {
	const paths: string[] = [];
	// Collapse escaped backslashes ("C:\\\\src") to one; "+" is a real mode.
	const source = code.replace(/\\+/g, "\\");
	for (const match of source.matchAll(pathlibCall)) {
		const [, , path = "", method = "", , arg] = match;
		if (method === "open" && !/[wax+]/i.test(arg ?? "")) continue;
		paths.push(path);
		if ((method === "rename" || method === "replace") && arg) paths.push(arg);
	}
	const calls =
		/\b(write\w*|append\w*|copy\w*|cp(?:Sync)?|rename\w*|os\.replace|mkdir\w*|rm\w*|unlink\w*|open\w*|creat(?:e|eWriteStream)\w*|move\w*|save\w*|touch\w*|truncate\w*|chmod\w*|remove\w*)\s*\(\s*(['"`])([^'"`]+)\2(?:\s*,\s*(?:mode\s*=\s*)?(['"`])([^'"`]*)\4)?/gi;
	for (const match of source.matchAll(calls)) {
		// A method on Path(...) was read above; its argument is content.
		if (/\bPath\s*\([^()]*\)\s*\.\s*$/.test(source.slice(0, match.index)))
			continue;
		const [, name = "", , first = "", , second] = match;
		if (/^createReadStream$/i.test(name)) continue;
		const copy = /^(?:copy|cp)/i.test(name);
		if ((copy || /^(?:rename|os\.replace|move)/i.test(name)) && second)
			paths.push(second);
		if (copy) continue;
		if (/^open/i.test(name) && !/[wax+]/i.test(second ?? "")) continue;
		paths.push(first);
	}
	return paths;
}

// Git writes both named worktree paths and repository metadata. Resolve -C
// relative to the shell cwd so a sibling legacy checkout can be protected.
function gitWriteTargets(args: string[], repositoryPaths: boolean): string[] {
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
	if (!repositoryPaths) return targets.map((target) => within(dir, target));
	if (sub === "rm") targets = operands(rest);
	if (sub === "clean" && !rest.some((arg) => /^-[a-z]*n/i.test(arg))) {
		targets = operands(rest, /^(?:-e|--exclude)$/);
		if (!targets.length) targets = ["."];
	}
	if (sub === "reset" && rest.includes("--hard")) targets = ["."];
	if (
		/^(?:add|commit|merge|rebase|apply|cherry-pick|revert|fetch|pull|switch|reset|rm|mv)$/.test(
			sub,
		) ||
		(sub === "checkout" && !rest.includes("--")) ||
		(sub === "restore" && rest.includes("--staged"))
	)
		targets.push(".git");
	return targets.map((target) => within(dir, target));
}

export function shellWriteTargets(
	command: string,
	repositoryPaths = false,
): WriteTarget[] {
	const targets: WriteTarget[] = [];
	let dir: string | undefined;
	const push = (target: string, via: string) =>
		targets.push({ target: within(dir, target), via });
	const pushNested = (script: string) => {
		for (const nested of shellWriteTargets(script, repositoryPaths)) {
			if (!repositoryPaths && isInlineInterpreter(nested.via))
				targets.push(nested);
			else push(nested.target, nested.via);
		}
	};
	for (const entry of located(command)) {
		const { words, redirects, substitutions, stdin } = entry;
		dir = entry.dir;
		for (const body of substitutions) pushNested(body);
		for (const target of redirects) push(target, "redirect");

		const start = commandStart(words);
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
		} else if (code) targets.push({ target: code, via: name });
		const values = args.map(({ value }) => value);
		let paths = commandTargets(name, values);
		if (name === "git") paths = gitWriteTargets(values, repositoryPaths);
		else if (repositoryPaths && deleteCommands.test(name))
			paths = deleteTargets(name, values);
		else if (repositoryPaths && name === "find") {
			const action = shellDangerousActions(
				words.map(({ raw }) => raw).join(" "),
			)[0];
			if (action?.category === "delete") paths = action.targets;
		}
		for (const target of paths) {
			if (target) push(target, name);
		}
	}
	return targets;
}

const runtimeInterpreters = /^(?:node|bun|deno)$/;
const trumeScript = /(?:^|[\\/])(?:trume\.js|cli\.ts)$/i;

export function shellArguments(command: string): string[] {
	return [...commands(command)].flatMap(
		({ words, inputs, substitutions, stdin }) => {
			const executable = commandStart(words);
			const name =
				words[executable]?.value
					.split(/[\\/]/)
					.pop()
					?.toLowerCase()
					.replace(/\.exe$/, "") ?? "";
			const script = shellScript(name, words.slice(executable + 1), stdin);
			return [
				...inputs,
				...substitutions.flatMap(shellArguments),
				...(script
					? shellArguments(script)
					: words.map(({ value }) =>
							value.replace(/^-(?:literalpath|path):/i, ""),
						)),
			];
		},
	);
}

export function trumeInvocations(command: string): string[][] {
	const invocations: string[][] = [];
	for (const { words, substitutions, stdin } of commands(command)) {
		for (const body of substitutions)
			invocations.push(...trumeInvocations(body));
		const start = commandStart(words);
		const name = wrapperName(words[start]);
		if (!name) continue;
		const args = words.slice(start + 1);
		const script = shellScript(name, args, stdin);
		if (script) {
			invocations.push(...trumeInvocations(script));
			continue;
		}
		const values = args.map(({ value }) => value);
		if (name === "trume") invocations.push(values);
		else if (runtimeInterpreters.test(name)) {
			const index = values.findIndex((arg) => trumeScript.test(arg));
			if (index !== -1) invocations.push(values.slice(index + 1));
		}
	}
	return invocations;
}

// True when the shell line runs one program with no redirects or nested
// commands, so nothing else can run between a check and that program.
export function isSoleCommand(command: string): boolean {
	const all = [...commands(command)].filter(
		({ words, redirects, inputs, stdin, substitutions }) =>
			words.length ||
			redirects.length ||
			inputs.length ||
			stdin.length ||
			substitutions.length,
	);
	const entry = all[0];
	if (!entry) return false;
	const start = commandStart(entry.words);
	const name = wrapperName(entry.words[start]) ?? "";
	return (
		all.length === 1 &&
		entry.words.length > 0 &&
		entry.depth === 0 &&
		!entry.redirects.length &&
		!entry.inputs.length &&
		!entry.stdin.length &&
		!entry.substitutions.length &&
		shellScript(name, entry.words.slice(start + 1)) === undefined
	);
}

// Plain commands joined by &&, ||, ; or |: the form Codex splits and checks
// against its prompt rules. Subshells, redirects, substitutions and a quoted
// program name are not matched by those rules.
export function isPlainCommandList(command: string): boolean {
	return [...commands(command)].every(
		({ words, redirects, inputs, substitutions, stdin, depth }) =>
			!words.length ||
			(depth === 0 &&
				!redirects.length &&
				!inputs.length &&
				!substitutions.length &&
				!stdin.length &&
				words[0]?.raw === words[0]?.value),
	);
}

export function isTrumeCommand(
	command: string,
	expectedSub: string,
	action?: string,
): boolean {
	return trumeInvocations(command).some(
		([sub, next]) =>
			sub?.toLowerCase() === expectedSub &&
			(action === undefined || next?.toLowerCase() === action),
	);
}

export type GhPrAction = {
	subcommand: "create" | "merge";
	detail: string;
};

const ghGlobalValueOption = /^(?:-R|--repo|--hostname|-H)$/;
const ghPrValueOption = /^(?:-R|--repo)$/;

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
		const start = commandStart(words);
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
		actions.push({
			subcommand: sub.value,
			detail: `gh pr ${sub.value}${sub.rest.length ? ` ${sub.rest.join(" ")}` : ""}`,
		});
	}
	return actions;
}
