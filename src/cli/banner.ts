const letters = [
	"████████╗██████╗ ██╗   ██╗███╗   ███╗███████╗",
	"╚══██╔══╝██╔══██╗██║   ██║████╗ ████║██╔════╝",
	"   ██║   ██████╔╝██║   ██║██╔████╔██║█████╗",
	"   ██║   ██╔══██╗██║   ██║██║╚██╔╝██║██╔══╝",
	"   ██║   ██║  ██║╚██████╔╝██║ ╚═╝ ██║███████╗",
	"   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚══════╝",
];
const glass = [
	"  ╭────╮",
	" ╱      ╲",
	" │      │",
	" ╲      ╱",
	"  ╰────╯╲",
	"         ╲╲",
];
const gradient = ["111", "105", "99", "93", "92", "91"];
const tagline = "hook-enforced spec + TDD for Claude Code and Codex";

export function useColor(
	isTTY: boolean | undefined,
	env = process.env,
): boolean {
	return Boolean(isTTY && env.NO_COLOR === undefined && env.TERM !== "dumb");
}

export function renderBanner(color: boolean): string {
	const rows = letters.map((row, index) => {
		const art = `${row.padEnd(48)}${(glass[index] ?? "").padEnd(11)}`;
		return color ? `\x1b[38;5;${gradient[index]}m${art}\x1b[0m` : art;
	});
	return [...rows, color ? `\x1b[2m${tagline}\x1b[0m` : tagline].join("\n");
}
