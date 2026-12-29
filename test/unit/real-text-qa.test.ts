// Through cleanText itself: real text of scripts that stack marks, composed or decomposed, is only
// normalized (NFC), never cut; and the title found in a page is cut to the limit of the API.
import { describe, expect, it } from "vitest";
import { extractHtml } from "../../src/extractors/html.js";
import { cleanText } from "../../src/utils/clean-text.js";
import { limitTitle } from "../../src/utils/title.js";

const SAMPLES: Array<[string, string]> = [
	["Portuguese", "A ação não é você: à tarde, ü."],
	["Vietnamese", "Tiếng Việt được viết bằng chữ Quốc ngữ."],
	["Greek", "Ἐν ἀρχῇ ἦν ὁ λόγος, ᾧ."],
	["Hindi", "हिन्दी में नमस्ते, क्ष त्र ज्ञ क़ ज़."],
	["Bengali", "বাংলা ভাষা কো কৌ."],
	["Thai", "ที่นี่มีน้ำดื่ม ปี้"],
	["Hebrew", "בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים"],
	["Arabic", "بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ، أَ إِ آ"],
	["Tibetan", "བསྒྲུབས་ རྒྱལ་ ཧཱུྃ"],
	["Myanmar", "မြန်မာဘာသာ"],
	["Khmer", "ភាសាខ្មែរ ស្ត្រី"],
	["Korean", "한국어 텍스트"],
	["Japanese", "がぎぐげご パピプペポ"],
	["emoji", "❤️ 👩‍👩‍👧‍👦 👍🏽 1️⃣ 🏳️‍🌈 🇧🇷"],
];

describe("cleanText on real text", () => {
	it.each(SAMPLES)("only normalizes %s, composed and decomposed", (_name, sample) => {
		for (const form of ["NFC", "NFD"] as const) {
			expect(cleanText(sample.normalize(form))).toBe(sample.normalize("NFC"));
		}
	});

	it("stays fast on many runs at and around the cap", () => {
		// Growth, not an absolute limit: the same work twice must take less than three times —
		// a cost that grows faster than the input would show (the quadratic normalizing this
		// replaced took about four). The two sizes are measured in interleaved rounds and the
		// best of several kept, so the noise of the machine — a busy one included — does not
		// decide.
		for (const marks of [29, 30, 31]) {
			const run = `a${"\u0316\u0301".repeat(16).slice(0, marks)}`;
			const text = run.repeat(Math.ceil(500_000 / run.length));
			const doubled = `${text}${text}`;
			let once = Number.POSITIVE_INFINITY;
			let twice = Number.POSITIVE_INFINITY;
			for (let round = 0; round < 5; round++) {
				const atOnce = performance.now();
				cleanText(text);
				once = Math.min(once, performance.now() - atOnce);
				const atTwice = performance.now();
				cleanText(doubled);
				twice = Math.min(twice, performance.now() - atTwice);
			}
			expect(twice, `${marks} marks`).toBeLessThan(once * 3);
		}
	}, 30_000);
});

describe("the title of a page", () => {
	const titleOf = (title: string) =>
		limitTitle(extractHtml({ data: Buffer.from(`<title>${title}</title><p>a</p>`) }).title ?? "");

	it("keeps exactly 500, cuts 501, and never splits a pair", () => {
		expect(titleOf("t".repeat(500))).toBe("t".repeat(500));
		expect(titleOf("t".repeat(501))).toBe("t".repeat(500));
		expect(titleOf(`t${"👩".repeat(300)}`)).toBe(`t${"👩".repeat(249)}`);
	});
});
