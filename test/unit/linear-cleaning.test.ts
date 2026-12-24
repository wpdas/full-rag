// Task 5: long runs of spaces, tabs, line breaks and letters must not blow up the cleaning or
// the chunking, for any document (text, PDF, HTML), and ordinary text must keep its output.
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
	// The measured case of the review: "a\n" + 100,000 spaces + "x" blocked for 22 s. The run is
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
