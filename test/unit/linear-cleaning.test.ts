// Long runs of spaces, tabs, line breaks, letters and combining marks must not blow up the
// cleaning or the chunking, for any document (text, PDF, HTML), and ordinary text must keep
// its output.
import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/services/chunker.js";
import { cleanText } from "../../src/utils/clean-text.js";

const CHUNKING = { maxChars: 800, overlapChars: 150 };
const LIMIT_MS = 2_000;

/** The cleaning as it was before the fix, copied from `c4da009`, to compare ordinary text. */
function cleanTextBefore(raw: string): string {
	return (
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
			.trim()
	);
}

/** Texts where the old and the new regexes must agree: the run of a fix is only in the limits. */
const ORDINARY = [
	"",
	"   ",
	"a\u0303\u00a0 b\u200b \r\n\r\n\r\n\r\n- x\n  - y  👩‍💻\u0000",
	"Olá, cartão\nLimite: 500",
	"O saque custa R$ 25,00 por operação.\n\nA anuidade é gratuita.",
	"R$ 1.250,00 e v2.0 e Sr. Silva não são cortados aqui.",
	"linha com espaço no fim   \noutra com tab no fim\t\t",
	"  - item indentado\n  - outro  com  espaços  no  meio ",
	"página\u000cquebrada\u000caqui",
	"  \t  \n  \ntexto\n  \t",
	"sem quebra\u0000\u000b\u007f some, o texto fica",
	"emoji 👩‍💻 e zwm\u200b e soft\u00ad hyphen",
	"final sem quebra de linha   ",
	"início   com   muitos      espaços",
];

describe("cleanText keeps its output on ordinary text", () => {
	it("is the same as before the fix", () => {
		for (const text of ORDINARY)
			expect(cleanText(text), JSON.stringify(text)).toBe(cleanTextBefore(text));
	});
});

describe("cleaning and chunking long runs", () => {
	// The measured case: "a\n" + 100,000 spaces + "x" blocked for 22 s. The run is
	// followed by a letter, so it is not at the end of a line and the old regex backtracked over
	// every position of it.
	const runs: Array<[string, string]> = [
		["spaces", " ".repeat(1_000_000)],
		["tabs", "\t".repeat(1_000_000)],
		["line breaks", "\n".repeat(1_000_000)],
		["letters without spaces", "a".repeat(1_000_000)],
	];

	it.each(runs)("cleans and chunks 1,000,000 %s under 2,000 ms", async (_name, run) => {
		// The run sits inside a line that has content before and after it: cleaning sees a long
		// run that no other rule collapses, and chunking sees one long window after another.
		const text = `a\n${run}x`;
		const started = performance.now();
		const cleaned = cleanText(text);
		const chunks = chunkText(cleaned, CHUNKING);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(LIMIT_MS);
		// What the code produces: the content around the run survives, in order.
		expect(cleaned.startsWith("a\n")).toBe(true);
		expect(cleaned.endsWith("x")).toBe(true);
		expect(chunks.length).toBeGreaterThan(0);
		expect(chunks.at(0)?.startsWith("a")).toBe(true);
		expect(chunks.at(-1)?.endsWith("x")).toBe(true);
	});

	it("cleans and chunks 1,000,000 spaces at the end of a line under 2,000 ms", () => {
		// The run is at the end of a line: the old regex matched it in one greedy pass too, but
		// the fix must not have changed what is removed.
		const text = `a\n${" ".repeat(1_000_000)}\nb`;
		const started = performance.now();
		const cleaned = cleanText(text);
		const chunks = chunkText(cleaned, CHUNKING);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(LIMIT_MS);
		expect(cleaned).toBe("a\n\nb");
		expect(chunks).toEqual(["a\n\nb"]);
	});

	it("cleans and chunks a long run of sentence punctuation under 2,000 ms", () => {
		// The same eye on the chunker: a run of `.` `!` `?` without any blank after it makes the
		// sentence pattern backtrack over every position of the run.
		const text = "!".repeat(1_000_000);
		const started = performance.now();
		const cleaned = cleanText(text);
		const chunks = chunkText(cleaned, CHUNKING);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(LIMIT_MS);
		expect(cleaned).toBe(text);
		expect(chunks.length).toBeGreaterThan(0);
	});
});

// The cap of the cleaning cuts a run of more than 30 combining marks before the NFC
// normalization, which is quadratic on runs out of canonical order. The expression below must
// stay the one of clean-text.ts.
const CAP = /(?<=\p{M}{30})\p{M}{1,1000}/gu;

// Ordinary text of scripts that stack marks on one letter, and emoji joined with U+FE0F and
// U+200D — the latter is a format character, not a mark, so it breaks the runs. The cap must
// not touch any of them. Each sample is written decomposed, the way text typed without the
// composed letters arrives.
const MANY_MARKS: Array<[string, string]> = [
	// Portuguese: cedilla and tilde (Mn) on two letters, acute on the "e" of "é".
	["Portuguese", "ac\u0327a\u0303o e\u0301 voce\u0302"],
	// Vietnamese: circumflex and acute on one "e", dot below and circumflex on another.
	["Vietnamese", "Tie\u0302\u0301ng Vie\u0323\u0302t"],
	// Hindi: virama (Mn) between consonants, i- and ii-matra (Mc) over them.
	["Hindi", "\u0939\u093f\u0928\u094d\u0926\u0940 \u0928\u092e\u0938\u094d\u0924\u0947"],
	// Thai: the vowel sign and the tone mark (Mn) over one consonant.
	["Thai", "\u0e1b\u0e35\u0e49 \u0e01\u0e35\u0e48"],
	// Hebrew: sheva and dagesh (Mn) on one letter, hiriq and shin dot (Mn) on another.
	["Hebrew", "\u05d1\u05b0\u05bc \u05e9\u05b4\u05c1"],
	// Emoji: the variation selector (Mn) alone, joined with U+200D, and the keycap, where the
	// selector and the enclosing keycap (Mn) sit together.
	["emoji", "\u2764\uFE0F \uD83D\uDC69\u200D\uD83D\uDCBB 1\uFE0F\u20E3"],
];

describe("runs of combining marks", () => {
	it("cleans 200,000 pairs of out-of-order marks in under 2 s", () => {
		// The measured case: U+0316 (grave below) and U+0301 (acute) alternating, never
		// composing down, and the normalization walked the run over and over: 12.5 s for
		// 200,000 pairs before the cap, 4 times per doubling.
		const text = `a${"\u0316\u0301".repeat(200_000)}`;
		const started = performance.now();
		const cleaned = cleanText(text);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(LIMIT_MS);
		// What the code produces: the cap cut the run to its first 30 marks — 15 pairs — and
		// the NFC composes the first acute with the letter (á, U+00E1), leaving the other 29
		// marks: 15 graves below and 14 acutes.
		expect(cleaned).toBe(`\u00e1${"\u0316".repeat(15)}${"\u0301".repeat(14)}`);
	});

	it("cleans a document that is one run of 10,000,000 marks", () => {
		// 20 MB, the default upload limit. It must be cut, not end in an error of the regex engine.
		const cleaned = cleanText(`a${"\u0301".repeat(10_000_000)}`);
		expect(cleaned).toBe(`\u00e1${"\u0301".repeat(29)}`);
	}, 20_000);

	it("cuts the runs on both sides of the cap", () => {
		expect("\u0301".repeat(30).replace(CAP, "")).toBe("\u0301".repeat(30));
		expect("\u0301".repeat(31).replace(CAP, "")).toBe("\u0301".repeat(30));
	});

	it("keeps the cap itself linear on a run of a million marks", () => {
		const started = performance.now();
		const capped = "\u0301".repeat(1_000_000).replace(CAP, "");
		expect(performance.now() - started).toBeLessThan(LIMIT_MS);
		expect(capped.length).toBe(30);
	});

	it("does not touch ordinary text of scripts with many marks", () => {
		for (const [name, sample] of MANY_MARKS) {
			// The sample has marks to spare: the check below is not over an empty run.
			expect(sample.match(/\p{M}/gu)?.length, name).toBeGreaterThan(0);
			expect(sample.replace(CAP, ""), name).toBe(sample);
		}
	});
});
