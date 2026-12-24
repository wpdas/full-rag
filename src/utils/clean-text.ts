/**
 * Normalizes text before chunking. Every extractor's output goes through here.
 *
 * Noise costs twice in RAG: it takes room in each chunk, and it moves the embedding away from what
 * the text means. The cleaning is conservative, though: it never changes words, and it keeps
 * paragraph breaks and list indentation because the chunker relies on them.
 */
export function cleanText(raw: string): string {
	return (
		raw
			// One representation per accented letter ("ã" is not "a" + combining tilde).
			.normalize("NFC")
			.replace(/\r\n?/g, "\n")
			// Form feeds separate pages in extracted documents.
			.replace(/\f/g, "\n\n")
			// Control characters, except tab and newline.
			// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
			.replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, "")
			// Soft hyphen, zero-width space, BOM. U+200D stays: it joins composed emojis.
			.replace(/[\u00ad\u200b\ufeff]/g, "")
			.replace(/[\u00a0\u2007\u202f]/g, " ")
			// Runs of spaces inside a line; leading indentation is kept.
			.replace(/(?<=\S)[ \t]+/g, " ")
			// Trailing whitespace of each line. The lookbehind makes the match start only at
			// the first space or tab of a run: without it, a long run followed by a non-blank
			// character backtracks over every position of the run, quadratic (100,000 spaces
			// blocked the process for 22 s). The result is the same: a run always ends where
			// the line ends, and its first character is never preceded by another one.
			.replace(/(?<![ \t])[ \t]+$/gm, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim()
	);
}
