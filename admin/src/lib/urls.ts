/**
 * The reading of the URL field of the add page: one URL per line. Blanks and repeats are ignored,
 * only http and https pass, and the lines that are not URLs are kept apart, to be shown before
 * anything is sent. Pure module: no DOM, no React, tested with vitest.
 */

export interface ParsedUrls {
	/** The URLs to send, unique, in the order they first appeared. */
	valid: string[];
	/** The lines that are not URLs, unique, to show the operator. */
	invalid: string[];
}

/** Only http and https: the API fetches those, and `javascript:` or a bare host is not a page. */
function isFetchableUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Reads the field: trims each line, drops the blanks, keeps the http and https URLs once each, and
 * collects the rest, once each, as the lines to show. The order of first appearance is kept in
 * both lists.
 */
export function parseUrls(text: string): ParsedUrls {
	const valid: string[] = [];
	const invalid: string[] = [];
	const seenValid = new Set<string>();
	const seenInvalid = new Set<string>();
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "") continue;
		if (isFetchableUrl(line)) {
			if (!seenValid.has(line)) {
				seenValid.add(line);
				valid.push(line);
			}
		} else if (!seenInvalid.has(line)) {
			seenInvalid.add(line);
			invalid.push(line);
		}
	}
	return { valid, invalid };
}
