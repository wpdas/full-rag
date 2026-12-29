import { type ColorMode, dim, styleSelected } from "./color.js";
import type { CliIo, KeyReader } from "./io.js";

/** The operator left with Ctrl+C: the process leaves with the code of a signal. */
export class Interrupted extends Error {
	constructor() {
		super("interrupted");
		this.name = "Interrupted";
	}
}

/** One item of the menu: a label and, optionally, a short dim description aligned after it. */
export interface MenuChoice {
	label: string;
	description?: string;
}

/** The hint under the menu, dim: how to move, choose and quit. */
export const MENU_HINT = "↑↓ move · Enter choose · q quit";

/** The text cut to the columns of the terminal: a wider line wraps, and a wrapped line moves
 * the cursor more than the redraw counts, landing it in the wrong line. */
const cutTo = (text: string, columns: number): string =>
	text.length > columns ? text.slice(0, columns) : text;

/**
 * Moves through the items with the arrows, j/k or the number; Enter chooses; Esc, q and
 * Ctrl+C leave. `start` is the index the selection begins at, 0 by default. Returns the index
 * chosen, or null when the operator left. The cursor hides while the menu moves and is
 * visible again at the end, and raw mode is off. When an item is chosen the menu and its hint
 * are erased, keeping what was above them; without color the marker alone shows the selection.
 * Every line is cut to the columns of the terminal.
 */
export async function pick(
	io: CliIo,
	keys: KeyReader,
	items: readonly (string | MenuChoice)[],
	mode: ColorMode,
	start = 0,
): Promise<number | null> {
	const choices = items.map((item) => (typeof item === "string" ? { label: item } : item));
	if (choices.length === 0) return null;
	let selected = start;
	let drawn = 0;
	const described = choices.some((choice) => choice.description !== undefined);
	const width = Math.max(...choices.map((choice) => choice.label.length));
	const draw = (): void => {
		// Up to the first line of the menu and clear what is below it, then draw again.
		if (drawn > 0) io.out(`\x1b[${drawn}A\x1b[0J`);
		choices.forEach((choice, index) => {
			const isSelected = index === selected;
			const label = `${isSelected ? "❯" : " "} ${choice.label}`;
			const padded = described ? label.padEnd(width + 2) : label;
			const description = choice.description === undefined ? "" : `  ${choice.description}`;
			// Cut to the terminal: the description gives way first, the label itself last.
			const head = cutTo(padded, io.columns);
			const tail = cutTo(description, Math.max(0, io.columns - head.length));
			io.out(
				`${isSelected ? styleSelected(head, mode) : head}${tail.length > 0 ? dim(tail, mode) : ""}\n`,
			);
		});
		io.out(`${dim(cutTo(MENU_HINT, io.columns), mode)}\n`);
		drawn = choices.length + 1;
	};
	// Raw mode on BEFORE the cursor hides and the menu draws: a Ctrl+C that arrives now is a
	// key press the menu answers, not a signal that ends the process with the cursor hidden.
	keys.arm();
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
				if (key.char === "j") selected = (selected + 1) % choices.length;
				else if (key.char === "k") selected = (selected - 1 + choices.length) % choices.length;
				else if (key.char >= "1" && key.char <= "9") {
					const index = Number(key.char) - 1;
					if (index < choices.length) selected = index;
				}
				draw();
				continue;
			}
			if (key.kind === "up") {
				selected = (selected - 1 + choices.length) % choices.length;
				draw();
			} else if (key.kind === "down") {
				selected = (selected + 1) % choices.length;
				draw();
			} else if (key.kind === "enter") {
				// Chosen: erase the menu and its hint, keeping the title above.
				io.out(`\x1b[${drawn}A\x1b[0J`);
				return selected;
			}
		}
	} finally {
		keys.done();
		io.out("\x1b[?25h");
	}
}
