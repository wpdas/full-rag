/**
 * Everything the command reads, writes and asks. The program runs inside the container, but it
 * is tested through injected input, output and environment, without a real terminal, so every
 * side effect goes through these interfaces.
 */

/** One keypress of the menu. */
export type MenuKey =
	{ kind: "up" | "down" | "enter" | "escape" | "interrupt" } | { kind: "char"; char: string };

/** Reads keypresses for the menu: raw mode on the terminal, or a queue in the tests. */
export interface KeyReader {
	/** The next keypress, or null when the input ends. */
	next(): Promise<MenuKey | null>;
	/** Ends raw mode; the menu shows the cursor again itself. Safe to call more than once. */
	done(): void;
}

export interface CliIo {
	/** stdout: the data of the commands and, in a terminal, the interface. */
	out(text: string): void;
	/** stderr: the failures and, without a terminal on stdout, the interface. */
	err(text: string): void;
	/** True when stdin is a terminal, so the program may ask questions. */
	interactive: boolean;
	/** True when stdout is a terminal: messages go to stdout, not to stderr. */
	tty: boolean;
	/** The width of the terminal in columns, for the title of the menu. */
	columns: number;
	/** Reads one line from stdin, or null when the input ends. */
	line(): Promise<string | null>;
}

/** Reads lines from a stream one at a time: null at the end, the last partial line still read. */
export function lineReader(stdin: NodeJS.ReadableStream): () => Promise<string | null> {
	return () =>
		new Promise((resolve) => {
			let buffer = "";
			const settle = (value: string | null) => {
				stdin.off("data", onData);
				stdin.off("end", onEnd);
				stdin.pause();
				resolve(value);
			};
			const onData = (chunk: Buffer | string) => {
				buffer += String(chunk);
				const at = buffer.indexOf("\n");
				if (at !== -1) settle(buffer.slice(0, at).replace(/\r$/, ""));
			};
			const onEnd = () => settle(buffer.length > 0 ? buffer : null);
			stdin.on("data", onData);
			stdin.on("end", onEnd);
			stdin.resume();
		});
}

/** The input and output of the real process. */
export function processIo(): CliIo {
	return {
		out: (text) => process.stdout.write(text),
		err: (text) => process.stderr.write(text),
		interactive: process.stdin.isTTY === true,
		tty: process.stdout.isTTY === true,
		columns: process.stdout.columns ?? 80,
		line: lineReader(process.stdin),
	};
}

/** One keypress from a chunk of raw input, or null when more input is needed. */
export function parseKey(text: string): MenuKey | null {
	// Ctrl+C in raw mode arrives as a character: the menu leaves with the code of a signal.
	if (text === "\x03") return { kind: "interrupt" };
	if (text === "\r" || text === "\n") return { kind: "enter" };
	if (text === "\x1b") return { kind: "escape" };
	if (text === "\x1b[A") return { kind: "up" };
	if (text === "\x1b[B") return { kind: "down" };
	if (text.length === 1) return { kind: "char", char: text };
	return null;
}

/** The keypresses of the real terminal: raw mode, one keypress at a time. */
export function processKeyReader(): KeyReader {
	let raw = false;
	return {
		next() {
			const stdin = process.stdin;
			if (!raw) {
				stdin.setRawMode(true);
				raw = true;
			}
			stdin.resume();
			return new Promise((resolve) => {
				const settle = (key: MenuKey | null) => {
					stdin.off("data", onData);
					stdin.off("end", onEnd);
					stdin.pause();
					resolve(key);
				};
				const onData = (chunk: Buffer | string) => {
					const key = parseKey(String(chunk));
					if (key !== null) settle(key);
				};
				const onEnd = () => settle(null);
				stdin.on("data", onData);
				stdin.on("end", onEnd);
			});
		},
		done() {
			if (raw) {
				process.stdin.setRawMode(false);
				raw = false;
			}
		},
	};
}
