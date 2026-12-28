/**
 * The arguments of one command: options with a value, flags and positionals. An unknown option
 * or a missing value is a usage error: one line, exit 2.
 */

/** An error of usage: one line on stderr, exit code 2. */
export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

export interface ParsedArgs {
	/** The options with a value, as given. */
	options: Record<string, string>;
	/** The flags that were given, including `help`. */
	flags: Set<string>;
	/** The positionals, in order. */
	rest: string[];
}

/**
 * Splits the arguments of one command. `--opt value` and `--opt=value` both work; a flag never
 * takes a value; `-h` and `--help` are the help flag of every command.
 */
export function parseArgs(
	args: readonly string[],
	valueOptions: readonly string[],
	flagOptions: readonly string[],
): ParsedArgs {
	const options: Record<string, string> = {};
	const flags = new Set<string>();
	const rest: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (arg === "-h" || arg === "--help") {
			flags.add("help");
			continue;
		}
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const name = equals === -1 ? arg : arg.slice(0, equals);
			const inline = equals === -1 ? undefined : arg.slice(equals + 1);
			const option = name.slice(2);
			const isValue = valueOptions.includes(option);
			const isFlag = flagOptions.includes(option);
			if (!isValue && !isFlag) {
				throw new UsageError(`Unknown option "${name}". Run \`fullrag help\`.`);
			}
			if (isFlag) {
				if (inline !== undefined) {
					throw new UsageError(`Option "${name}" is a flag: it takes no value.`);
				}
				flags.add(option);
				continue;
			}
			if (inline !== undefined) {
				options[option] = inline;
				continue;
			}
			const value = args[index + 1];
			if (value === undefined || value.startsWith("--")) {
				throw new UsageError(`Option "${name}" needs a value.`);
			}
			options[option] = value;
			index++;
			continue;
		}
		if (arg.length > 1 && arg.startsWith("-")) {
			throw new UsageError(`Unknown option "${arg}". Run \`fullrag help\`.`);
		}
		rest.push(arg);
	}
	return { options, flags, rest };
}
