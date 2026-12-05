import { spyOn } from "bun:test";
import { runCommand } from "../../src/cli/user-commands.ts";

export async function runCli(
	cwd: string,
	args: readonly string[],
	input?: string,
) {
	const originalDirectory = process.cwd();
	const originalExitCode = process.exitCode;
	const exit = Symbol("CLI exit");
	let stdout = "";
	let stderr = "";
	let code = 0;
	const log = spyOn(console, "log").mockImplementation((message) => {
		stdout += String(message) + "\n";
	});
	const error = spyOn(console, "error").mockImplementation((message) => {
		stderr += String(message) + "\n";
	});
	const write = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		stdout += String(chunk);
		return true;
	});
	const exitProcess = spyOn(process, "exit").mockImplementation((status) => {
		code = Number(status ?? 0);
		throw exit;
	});
	try {
		process.chdir(cwd);
		process.exitCode = 0;
		const [command, ...rest] = args;
		if (!command) throw new Error("A CLI command is required");
		await runCommand(command, rest, input);
		code = Number(process.exitCode ?? 0);
	} catch (error) {
		if (error !== exit) throw error;
	} finally {
		process.chdir(originalDirectory);
		process.exitCode = originalExitCode;
		log.mockRestore();
		error.mockRestore();
		write.mockRestore();
		exitProcess.mockRestore();
	}
	return { code, stdout, stderr };
}
