import { createInterface, emitKeypressEvents } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type PromptInput = Readable & {
	isTTY?: boolean;
	isRaw?: boolean;
	setRawMode?: (enabled: boolean) => unknown;
};
export type PromptOutput = Writable & { isTTY?: boolean; columns?: number };
type SelectOption = { label: string; hint?: string };

export class PromptCancelled extends Error {
	constructor(...args: [message?: string, options?: ErrorOptions]) {
		super(...args);
	}
}

export function nextIndex(index: number, key: string, count: number): number {
	if (count < 1) return index;
	if (key === "up" || key === "k") return (index + count - 1) % count;
	if (key === "down" || key === "j") return (index + 1) % count;
	if (/^[1-9]$/.test(key) && Number(key) <= count) return Number(key) - 1;
	return index;
}

// Cut text to the terminal width: a wrapped line would break the redraw,
// which moves the cursor up one row per option.
function fit(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function renderSelect(
	question: string,
	options: readonly SelectOption[],
	index: number,
	color = false,
	columns = 80,
): string {
	const width = Math.max(...options.map(({ label }) => label.length));
	const keys = `↑/↓, 1-${Math.min(options.length, 9)}, Enter`;
	const room = Math.max(20, columns - 1);
	return [
		fit(`${question} (${keys})`, room),
		...options.map(({ label, hint }, row) => {
			const marker = row === index ? (color ? "\x1b[36m❯\x1b[0m" : "❯") : " ";
			const head = `  ${marker} ${hint ? `${label.padEnd(width)}  ` : label}`;
			const left = room - (4 + (hint ? width + 2 : label.length));
			const text = hint && left >= 8 ? fit(hint, left) : "";
			const description = color && text ? `\x1b[2m${text}\x1b[0m` : text;
			return `${head}${description}`.trimEnd();
		}),
	].join("\n");
}

type Key = { name?: string; ctrl?: boolean; meta?: boolean };
const cancelled = (key: Key) =>
	key.name === "escape" || (key.ctrl && key.name === "c");

export function createPrompts(
	stdin: PromptInput,
	stdout: PromptOutput,
	color: boolean,
) {
	function select(
		question: string,
		options: readonly SelectOption[],
		initial: number,
	): Promise<number> {
		return new Promise((resolve, reject) => {
			let index = initial;
			const raw = stdin.isRaw ?? false;
			const rewind = `\r\x1b[${options.length}A\x1b[J`;
			const draw = () =>
				renderSelect(question, options, index, color, stdout.columns ?? 80);
			function finish(error?: Error) {
				stdin.off("keypress", onKey).off("end", onEnd).off("error", finish);
				stdin.pause();
				if (stdin.isTTY) stdin.setRawMode?.(raw);
				stdout.write(
					`${rewind}${error ? "" : `${question} ${options[index]?.label ?? ""}\n`}`,
				);
				if (error) reject(error);
				else resolve(index);
			}
			function onEnd() {
				finish(new PromptCancelled());
			}
			function onKey(_text: string | undefined, key: Key) {
				if (cancelled(key)) return onEnd();
				if (key.ctrl || key.meta) return;
				if (key.name === "return" || key.name === "enter") return finish();
				const next = nextIndex(index, key.name ?? "", options.length);
				if (next === index) return;
				index = next;
				stdout.write(`${rewind}${draw()}`);
			}
			emitKeypressEvents(stdin);
			if (stdin.isTTY) stdin.setRawMode?.(true);
			stdout.write(draw());
			stdin.on("keypress", onKey).once("end", onEnd).once("error", finish);
			stdin.resume();
		});
	}

	function input(question: string, fallback: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const rl = createInterface({
				input: stdin,
				output: stdout,
				terminal: Boolean(stdin.isTTY && stdout.isTTY),
			});
			function onKey(_text: string | undefined, key: Key) {
				if (key.name === "escape") rl.close();
			}
			rl.once("close", () => {
				stdin.off("keypress", onKey);
				reject(new PromptCancelled());
			});
			rl.once("SIGINT", () => rl.close());
			rl.once("error", (error) => {
				reject(error);
				rl.close();
			});
			stdin.on("keypress", onKey);
			rl.question(`${question} [${fallback}]: `, (answer) => {
				resolve(answer.trim() || fallback);
				rl.close();
			});
		});
	}

	async function confirm(
		question: string,
		defaultYes: boolean,
	): Promise<boolean> {
		return (
			(await select(
				question,
				[{ label: "Yes" }, { label: "No" }],
				defaultYes ? 0 : 1,
			)) === 0
		);
	}

	return { select, input, confirm };
}
