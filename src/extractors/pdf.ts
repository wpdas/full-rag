import { PDFParse } from "pdf-parse";
import { AppError } from "../utils/errors.js";
import type { Extractor } from "./types.js";

export const pdfExtractor: Extractor = {
	name: "pdf",
	mimeTypes: ["application/pdf"],
	extensions: [".pdf"],

	async extract({ data }) {
		// pdf.js takes ownership of the memory it is given, so it gets a copy.
		const parser = new PDFParse({ data: new Uint8Array(data) });
		let text: string;
		try {
			// By default the library writes "-- 1 of 9 --" after each page, which would be indexed.
			text = (await parser.getText({ pageJoiner: "" })).text;
		} catch (error) {
			throw new AppError(
				422,
				"extraction_failed",
				"The PDF could not be read. It may be corrupted or protected by a password.",
				undefined,
				{ cause: error },
			);
		} finally {
			await parser.destroy();
		}
		// The title in PDF metadata is ignored: it is often junk such as "Microsoft Word - v3.doc".
		return { text: joinHyphenatedWords(text) };
	},
};

/**
 * Rejoins words that the layout broke at the end of a line ("finan-\nceiro"). A compound that
 * happened to break at its own hyphen loses it; that is rarer than the case this fixes.
 */
export function joinHyphenatedWords(text: string): string {
	return text.replace(/(\p{Ll})-[ \t]*\n[ \t]*(\p{Ll})/gu, "$1$2");
}
