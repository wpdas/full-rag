/**
 * Splits a text into overlapping chunks. Pure functions: no I/O and no dependencies.
 *
 * Why chunk at all? An embedding squeezes a text into one vector. A whole document in one vector
 * averages all of its subjects and matches none of them well; a single sentence often lacks the
 * context to be understood. A few hundred characters is a common middle ground.
 *
 * Why overlap? A fact may straddle a cut ("The fee is waived. | This applies from January."). By
 * repeating the end of a chunk at the start of the next one, at least one of them tends to hold both.
 *
 * How it works: a window of `maxChars` slides over the text. Each window is cut at the best boundary
 * it has: paragraph, then sentence, line, word, and only as a last resort inside a word. Every chunk
 * is a slice of the original text, so nothing is lost or rewritten.
 */
export interface ChunkOptions {
	/** Upper limit of a chunk, in UTF-16 units (`string.length`). The overlap counts towards it. */
	maxChars: number;
	/** Upper limit of what a chunk repeats from the previous one. At most half of `maxChars`. */
	overlapChars: number;
}

// Each pattern matches a boundary, and a cut is made right after it.
const PARAGRAPH = /\n{2,}/g;
// Needs a space after the punctuation, so "R$ 1.250,00" and "v2.0" are not cut. Abbreviations
// such as "Sr. " are: telling them apart takes a language model, and the overlap softens it.
// The lookbehind keeps the pattern linear: a match always starts after a blank or at the start
// of the window, never right after other punctuation, so a long run of punctuation that no
// blank follows fails at every position but the first in constant time. Without it the engine
// backtracks over the whole run from every position of it (1,000,000 "!" took 3.7 s here, and
// it grows with the square of the run). The matches are the same.
const SENTENCE = /(?<![.!?…])[.!?…]+["'”’)\]]*\s+/g;
const LINE = /\n/g;
const WORD = /\s+/g;

const CUT_BOUNDARIES = [PARAGRAPH, SENTENCE, LINE, WORD];
const OVERLAP_BOUNDARIES = [SENTENCE, WORD];

export function chunkText(text: string, { maxChars, overlapChars }: ChunkOptions): string[] {
	if (!Number.isInteger(maxChars) || maxChars < 2) {
		throw new RangeError("maxChars must be an integer of at least 2");
	}
	if (!Number.isInteger(overlapChars) || overlapChars < 0 || overlapChars > maxChars / 2) {
		throw new RangeError("overlapChars must be an integer between 0 and half of maxChars");
	}

	const chunks: string[] = [];
	let start = skipWhitespace(text, 0);

	while (start < text.length) {
		const end = findCut(text, start, maxChars);
		chunks.push(text.slice(start, end).trim());
		if (end >= text.length) break;
		start = skipWhitespace(text, findOverlapStart(text, start, end, overlapChars));
	}
	return chunks;
}

/** Where the chunk that begins at `start` ends. */
function findCut(text: string, start: number, maxChars: number): number {
	const limit = start + maxChars;
	if (limit >= text.length) return text.length;

	// Boundaries in the first half are ignored: a good boundary is not worth a tiny chunk. Ending
	// past the middle also guarantees progress, as the overlap is at most half of the window.
	const earliest = start + Math.floor(maxChars / 2) + 1;
	const window = text.slice(start, limit);
	for (const boundary of CUT_BOUNDARIES) {
		const cut = boundaryEnds(window, boundary)
			.map((offset) => start + offset)
			.findLast((position) => position >= earliest);
		if (cut !== undefined) return cut;
	}
	return avoidSplittingPair(text, limit);
}

/** Where the next chunk begins: up to `overlapChars` before `end`, at a sentence or word start. */
function findOverlapStart(text: string, start: number, end: number, overlapChars: number): number {
	if (overlapChars === 0) return end;

	const earliest = end - overlapChars;
	// One character of context lets a boundary that ends exactly at `earliest` be seen.
	const from = Math.max(start, earliest - 1);
	const tail = text.slice(from, end);
	for (const boundary of OVERLAP_BOUNDARIES) {
		const position = boundaryEnds(tail, boundary)
			.map((offset) => from + offset)
			.find((candidate) => candidate >= earliest && candidate < end);
		if (position !== undefined) return position;
	}
	const fallback = avoidSplittingPair(text, earliest);
	return fallback > start ? fallback : end;
}

function boundaryEnds(text: string, boundary: RegExp): number[] {
	return Array.from(text.matchAll(boundary), (match) => match.index + match[0].length);
}

function skipWhitespace(text: string, position: number): number {
	let next = position;
	while (next < text.length && /\s/.test(text.charAt(next))) next++;
	return next;
}

/** Characters outside the BMP, such as emojis, take two units; cutting between them corrupts both. */
function avoidSplittingPair(text: string, position: number): number {
	const before = text.charCodeAt(position - 1);
	const after = text.charCodeAt(position);
	const isPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
	return isPair ? position - 1 : position;
}
