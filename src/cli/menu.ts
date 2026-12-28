import type { CliIo, KeyReader } from "./io.js";

/** The operator left with Ctrl+C: the process leaves with the code of a signal. */
export class Interrupted extends Error {
	constructor() {
		super("interrupted");
		this.name = "Interrupted";
	}
}

/**
 * Moves through the items with the arrows, j/k or the number; Enter chooses; Esc, q and
 * Ctrl+C leave. Returns the index chosen, or null when the operator left. The cursor hides
 * while the menu moves and is visible again at the end, and raw mode is off.
 */
export async function pick(
	io: CliIo,
	keys: KeyReader,
	items: readonly string[],
): Promise<number | null> {
	if (items.length === 0) return null;
	let selected = 0;
	let drawn = 0;
	const draw = (): void => {
		// Up to the first line of the menu and clear what is below it, then draw again.
		if (drawn > 0) io.out(`\x1b[${drawn}A\x1b[0J`);
		items.forEach((item, index) => {
			io.out(`${index === selected ? ">" : " "} ${item}\n`);
		});
		drawn = items.length;
	};
	io.out("\x1b[?25l");
	try {
		draw();
		for (;;) {
			const key = await keys.next();
			if (key === null) return null;
			if (key.kind === "interrupt") throw new Interrupted();
			if (key.kind === "escape") return null;
			if (key.kind === "char") {
				if (key.char === "q" || key.char === "Q") return null;
				if (key.char === "j") selected = (selected + 1) % items.length;
				else if (key.char === "k") selected = (selected - 1 + items.length) % items.length;
				else if (key.char >= "1" && key.char <= "9") {
					const index = Number(key.char) - 1;
					if (index < items.length) selected = index;
				}
				draw();
				continue;
			}
			if (key.kind === "up") {
				selected = (selected - 1 + items.length) % items.length;
				draw();
			} else if (key.kind === "down") {
				selected = (selected + 1) % items.length;
				draw();
			} else if (key.kind === "enter") {
				return selected;
			}
		}
	} finally {
		keys.done();
		io.out("\x1b[?25h");
	}
}
