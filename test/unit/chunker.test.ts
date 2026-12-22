import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/services/chunker.js";

const options = { maxChars: 100, overlapChars: 30 };
const words = (text: string) => text.split(/\s+/).filter(Boolean);

describe("chunkText", () => {
	it("returns nothing for blank text and one chunk for a short one", () => {
		expect(chunkText(" \n\n ", options)).toEqual([]);
		expect(chunkText("  Olá, mundo.  ", options)).toEqual(["Olá, mundo."]);
	});

	it("prefers to cut between paragraphs", () => {
		const first = "Primeiro parágrafo com uma frase. E outra frase aqui para encher.";
		const second = "Segundo parágrafo. Com mais texto do que cabe na mesma janela.";
		const chunks = chunkText(`${first}\n\n${second}`, { maxChars: 100, overlapChars: 0 });
		expect(chunks).toEqual([first, second]);
	});

	it("cuts after a sentence and never inside a number", () => {
		const text = "A tarifa mensal é de R$ 1.250,00 por conta ativa no banco. ".repeat(4).trim();
		for (const chunk of chunkText(text, options)) expect(chunk.endsWith("banco.")).toBe(true);
	});

	it("repeats whole sentences or words, within the overlap limit", () => {
		const text = Array.from({ length: 60 }, (_, i) => `palavra${i}`).join(" ");
		const chunks = chunkText(text, options);
		expect(chunks.length).toBeGreaterThan(3);
		for (let i = 1; i < chunks.length; i++) {
			const previous = words(chunks[i - 1] as string);
			const shared = words(chunks[i] as string).filter((word) => previous.includes(word));
			expect(shared.length).toBeGreaterThan(0);
			expect(shared.join(" ").length).toBeLessThanOrEqual(options.overlapChars);
		}
		expect(new Set(chunks.flatMap(words))).toEqual(new Set(words(text)));
	});

	it("cuts text without spaces and keeps emojis whole", () => {
		const chunks = chunkText("😀".repeat(200), { maxChars: 51, overlapChars: 25 });
		for (const chunk of chunks) {
			expect(chunk.isWellFormed()).toBe(true);
			expect(chunk.length).toBeLessThanOrEqual(51);
		}
	});

	it("keeps its guarantees for any text", () => {
		const separators = ["", "", "", " ", " ", ". ", "?! ", "\n", "\n\n", ".", " \n "];
		let seed = 42;
		const random = (max: number) => {
			// The high bits: the low ones of this generator repeat in short cycles.
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return Math.floor((seed / 2147483648) * max);
		};
		for (let run = 0; run < 1000; run++) {
			// Every symbol occurs once in the text, so it is easy to tell whether one got lost.
			const symbols = Array.from({ length: random(300) }, (_, i) =>
				String.fromCodePoint((random(5) === 0 ? 0x1f300 : 0x4e00) + i),
			);
			const text = symbols.map((symbol) => symbol + separators[random(11)]).join("");
			const maxChars = 4 + random(80);
			const overlapChars = random(Math.floor(maxChars / 2) + 1);
			const chunks = chunkText(text, { maxChars, overlapChars });

			for (const chunk of chunks) {
				expect(text).toContain(chunk);
				expect(chunk).not.toBe("");
				expect(chunk.isWellFormed()).toBe(true);
				expect(chunk.length).toBeLessThanOrEqual(maxChars);
			}
			const joined = chunks.join("");
			expect(symbols.filter((symbol) => !joined.includes(symbol))).toEqual([]);
		}
	});

	it("rejects options that could loop forever", () => {
		expect(() => chunkText("text", { maxChars: 100, overlapChars: 51 })).toThrow(RangeError);
		expect(() => chunkText("text", { maxChars: 1, overlapChars: 0 })).toThrow(RangeError);
	});
});
