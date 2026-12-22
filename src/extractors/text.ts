import { AppError } from "../utils/errors.js";
import type { Extractor } from "./types.js";

/** Plain text and Markdown. Markdown is kept as is: its marks are meaningful to an LLM. */
export const textExtractor: Extractor = {
	name: "text",
	mimeTypes: ["text/plain", "text/markdown", "text/x-markdown"],
	extensions: [".txt", ".md", ".markdown"],

	async extract({ data, charset }) {
		if (data.includes(0) && !charset?.toLowerCase().startsWith("utf-16")) {
			throw new AppError(422, "extraction_failed", "The file looks binary, not text.");
		}
		return { text: decode(data, charset) };
	},
};

function decode(data: Buffer, charset?: string): string {
	for (const label of [charset, "utf-8"]) {
		if (!label) continue;
		try {
			return new TextDecoder(label, { fatal: true }).decode(data);
		} catch {
			// Unknown label or bytes that do not fit it: try the next one.
		}
	}
	// Still common in Portuguese text files made on Windows. It accepts any byte.
	return new TextDecoder("windows-1252").decode(data);
}
