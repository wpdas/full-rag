// The regexes of the cleaning give the same result as the ones on main, on random text, and
// every kind of long run stays fast.
import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/services/chunker.js";
import { cleanText } from "../../src/utils/clean-text.js";

/** `cleanText` as on `git show main:src/utils/clean-text.ts`. */
const cleanOnMain = (raw: string) =>
	raw
		.normalize("NFC")
		.replace(/\r\n?/g, "\n")
		.replace(/\f/g, "\n\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
		.replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, "")
		.replace(/[\u00ad\u200b\ufeff]/g, "")
		.replace(/[\u00a0\u2007\u202f]/g, " ")
		.replace(/(?<=\S)[ \t]+/g, " ")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

// The only change of the chunker against main is this pattern; a cut uses only the match ends.
const SENTENCE_MAIN = /[.!?…]+["'”’)\]]*\s+/g;
const SENTENCE_NOW = /(?<![.!?…])[.!?…]+["'”’)\]]*\s+/g;
const ends = (text: string, pattern: RegExp) =>
	Array.from(text.matchAll(pattern), (m) => m.index + m[0].length);

const ALPHABET = [
	...[" ", " ", " ", "\t", "\t", "\n", "\n", "\r", "\f", "\v", "\u00a0", "\u2007", "\u202f"],
	...["\u2003", "\u3000", "\u2028", "\u2029", "\u0085", "\u1680", "\u200b", "\u200d", "\u00ad"],
	...["\ufeff", "\u0000", "\u007f", ".", ".", "!", "?", "…", '"', "'", "”", "’", ")", "]", "("],
	...[",", "-", "a", "b", "ç", "ã", "\u0301", "\u0316", "👩", "💻", "\ud800", "R$ 1,50"],
];

/** A single combining mark. */
const IS_MARK = /^\p{M}$/u;

function randomText(seed: number): string {
	let state = seed;
	const next = (n: number) => {
		state = (state * 48271) % 2147483647;
		return state % n;
	};
	let text = "";
	for (let i = next(120); i > 0; i--) {
		const piece = ALPHABET[next(ALPHABET.length)] as string;
		// A mark is never repeated: the cleaning cuts runs of more than 30 marks on purpose,
		// so a text over the cap does not agree with main by design; the runs themselves are
		// proven in linear-cleaning.test.ts. Repeating the other pieces keeps the runs of
		// spaces and punctuation the regexes must treat alike.
		text += next(6) === 0 && !IS_MARK.test(piece) ? piece.repeat(1 + next(30)) : piece;
	}
	return text;
}

describe("same result as on main, random text", () => {
	it("cleanText and the sentence boundaries, 5,000 texts", () => {
		for (let seed = 1; seed <= 5_000; seed++) {
			const text = randomText(seed);
			const label = `${seed} ${JSON.stringify(text)}`;
			if (cleanText(text) !== cleanOnMain(text))
				expect(cleanText(text), label).toBe(cleanOnMain(text));
			for (const at of [0, 1, 7, 33]) {
				const now = ends(text.slice(at), SENTENCE_NOW).join();
				expect(now, label).toBe(ends(text.slice(at), SENTENCE_MAIN).join());
			}
		}
	}, 60_000);
});

const RUNS = [
	...[" ", "\t", "\n", "\r", "\r\n", "\f", "\v", "\u00a0", "\u2007", "\u2003", "\u3000", "\u2028"],
	...["\u200b", "\ufeff", "\u0000", " \t", " \n", "\n ", "!", "?", ".", "…", '"', "'", ")", "]"],
	// "\u0316\u0301" (marks out of canonical order) is in: the cleaning cuts runs of more than
	// 30 marks before normalizing, so it stays fast; linear-cleaning.test.ts proves the cap.
	...[". ", '."', '!)"', "a", "a.", "👩‍💻", "\u0316\u0301", "\u0301", "\ud800"],
];

describe("long runs of every kind", () => {
	it("cleans and chunks 500,000 of each in under 2 s", () => {
		const slow: string[] = [];
		for (const unit of RUNS) {
			const run = unit.repeat(Math.ceil(500_000 / unit.length));
			for (const text of [`a\n${run}x`, `a${run}`, `${run}x`, `a."${run}x`]) {
				const started = performance.now();
				const cleaned = cleanText(text);
				if (cleaned) chunkText(cleaned, { maxChars: 800, overlapChars: 150 });
				const elapsed = performance.now() - started;
				if (elapsed > 2_000) slow.push(`${JSON.stringify(unit)} ${Math.round(elapsed)} ms`);
			}
		}
		expect(slow).toEqual([]);
	}, 120_000);
});
