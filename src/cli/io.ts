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
	/**
	 * Turns raw mode on without reading a key: the menu calls it before it hides the cursor, so
	 * a Ctrl+C that arrives in between is a key press the menu answers, not a signal that ends
	 * the process with the cursor hidden. Safe to call more than once.
	 */
	arm(): void;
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
	/** Reads all of stdin as text, until the input ends. */
	readAll(): Promise<string>;
}

/**
 * Reads lines from a stream: null at the end, the last partial line still read. The remainder of
 * a chunk and the ended state are kept between calls, so a chunk with several lines, or two
 * questions answered in one chunk, lose nothing. The data listener is attached while a call waits
 * and removed as soon as it is answered, keeping the queue, the remainder and the ended state: what
 * arrives in between waits in the stream, so the keypresses of a menu opened in between never
 * enter the next typed answer. The end listener stays — a stream that ends with no call waiting
 * must not lose its end. The stream is paused whenever no call waits, so the process can end with
 * the input idle.
 */
export function lineReader(stdin: NodeJS.ReadableStream): () => Promise<string | null> {
	const queue: string[] = [];
	let buffer = "";
	let ended = false;
	let pending: ((value: string | null) => void) | null = null;
	let dataOn = false;
	let endOn = false;

	/** The next line: a queued one, or the partial line at the end (once); undefined: wait. */
	const take = (): string | null | undefined => {
		const line = queue.shift();
		if (line !== undefined) return line;
		if (!ended) return undefined;
		const rest = buffer;
		buffer = "";
		return rest.length > 0 ? rest : null;
	};
	const settle = (): void => {
		if (pending === null) return;
		const value = take();
		if (value === undefined) return;
		const resolve = pending;
		pending = null;
		// No call waits: the data listener goes — what arrives before the next call waits in
		// the stream — and the stream stops flowing: an idle stdin must not hold the process
		// open. The lines still queued answer the next call without any flow.
		stdin.off("data", onData);
		dataOn = false;
		resolve(value);
		stdin.pause();
	};
	const onData = (chunk: Buffer | string): void => {
		buffer += String(chunk);
		let at = buffer.indexOf("\n");
		while (at !== -1) {
			queue.push(buffer.slice(0, at).replace(/\r$/, ""));
			buffer = buffer.slice(at + 1);
			at = buffer.indexOf("\n");
		}
		settle();
	};
	const onEnd = (): void => {
		ended = true;
		settle();
	};
	const attach = (): void => {
		if (!dataOn) {
			dataOn = true;
			stdin.on("data", onData);
		}
		if (!endOn) {
			endOn = true;
			stdin.on("end", onEnd);
		}
	};

	return () => {
		const value = take();
		if (value !== undefined) return Promise.resolve(value);
		attach();
		stdin.resume();
		return new Promise((resolve) => {
			pending = resolve;
		});
	};
}

/** Reads a stream to its end: every chunk as text, however it is split. */
export function readAll(stdin: NodeJS.ReadableStream): () => Promise<string> {
	return () =>
		new Promise((resolve) => {
			let text = "";
			const onData = (chunk: Buffer | string): void => {
				text += String(chunk);
			};
			const onEnd = (): void => {
				stdin.off("data", onData);
				stdin.off("end", onEnd);
				resolve(text);
			};
			stdin.on("data", onData);
			stdin.on("end", onEnd);
			stdin.resume();
		});
}

/** The input and output of the real process. 0 or unknown columns are treated as 80. */
export function processIo(): CliIo {
	const columns = process.stdout.columns ?? 0;
	return {
		out: (text) => process.stdout.write(text),
		err: (text) => process.stderr.write(text),
		interactive: process.stdin.isTTY === true,
		tty: process.stdout.isTTY === true,
		columns: columns > 0 ? columns : 80,
		line: lineReader(process.stdin),
		readAll: readAll(process.stdin),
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

/**
 * The keypresses of a chunk of raw input: as many as it holds — fast typing batches them into
 * one chunk — and what is left of an incomplete sequence, kept for the next chunk.
 */
export function parseKeys(text: string): { keys: MenuKey[]; rest: string } {
	const keys: MenuKey[] = [];
	let rest = text;
	while (rest.length > 0) {
		const first = rest[0] ?? "";
		if (first === "\x1b") {
			if (rest.length === 1) {
				// A lone escape in this chunk: Esc — an arrow sequence comes whole.
				keys.push({ kind: "escape" });
				rest = "";
				break;
			}
			const second = rest[1] ?? "";
			if (second === "[" || second === "O") {
				// A CSI or SS3 sequence: the arrows the menu knows, any other is dropped.
				const end = rest.slice(2).search(/[a-zA-Z]/);
				if (end === -1) break; // incomplete: wait for the rest of the chunk.
				const sequence = rest.slice(0, 2 + end + 1);
				const key = parseKey(sequence);
				if (key !== null) keys.push(key);
				rest = rest.slice(sequence.length);
				continue;
			}
			// Alt + a key: the menu takes it as Esc and keeps the rest.
			keys.push({ kind: "escape" });
			rest = rest.slice(1);
			continue;
		}
		const key = parseKey(first);
		if (key !== null) keys.push(key);
		rest = rest.slice(1);
	}
	return { keys, rest };
}

/** The keypresses of the real terminal: raw mode, one keypress at a time. */
export function processKeyReader(): KeyReader {
	let raw = false;
	// Key presses parsed from an earlier chunk, and the incomplete sequence of a chunk that
	// ended mid-way: both are kept between calls.
	const queue: MenuKey[] = [];
	let buffer = "";
	const arm = (): void => {
		if (!raw) {
			process.stdin.setRawMode(true);
			raw = true;
		}
	};
	return {
		arm,
		next() {
			// A key press already parsed answers at once.
			const queued = queue.shift();
			if (queued !== undefined) return Promise.resolve(queued);
			const stdin = process.stdin;
			// Raw mode is on before the first read; the menu arms it before it draws.
			arm();
			stdin.resume();
			return new Promise((resolve) => {
				const settle = (key: MenuKey | null) => {
					stdin.off("data", onData);
					stdin.off("end", onEnd);
					stdin.pause();
					resolve(key);
				};
				const onData = (chunk: Buffer | string): void => {
					buffer += String(chunk);
					// A chunk can hold several keypresses: parse them all, answer the first,
					// and keep the rest for the next call.
					const parsed = parseKeys(buffer);
					buffer = parsed.rest;
					queue.push(...parsed.keys);
					if (queue.length === 0) return; // an incomplete sequence: wait for more.
					settle(queue.shift() ?? null);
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
