/**
 * The title of the menu: FULL RAG in block letters, five lines tall, as the logo does it. The
 * letters are composed with two spaces between them and four between the words.
 */

/** Each letter: five lines, built from full blocks. */
const LETTERS: Record<string, readonly string[]> = {
	F: ["████", "█   ", "███ ", "█   ", "█   "],
	U: ["█   █", "█   █", "█   █", "█   █", "█████"],
	L: ["█   ", "█   ", "█   ", "█   ", "████"],
	R: ["████ ", "█  █ ", "████ ", "█ █  ", "█  █ "],
	A: [" ██ ", "█  █", "████", "█  █", "█  █"],
	G: [" ██ ", "█   ", "█ ██", "█  █", " ██ "],
};

const WORDS = [
	["F", "U", "L", "L"],
	["R", "A", "G"],
] as const;

/** The title in ASCII art: five lines, trimmed at the right. */
export function titleLines(): string[] {
	const lines = ["", "", "", "", ""];
	WORDS.forEach((letters, wordIndex) => {
		const blocks = letters.map((letter) => LETTERS[letter] ?? []);
		for (let row = 0; row < 5; row++) {
			const piece = blocks.map((block) => block[row] ?? "").join("  ");
			const gap = wordIndex === 0 ? "" : "    ";
			lines[row] = `${lines[row] ?? ""}${gap}${piece}`;
		}
	});
	return lines.map((line) => line.replace(/\s+$/, ""));
}
