export interface ExtractionInput {
	data: Buffer;
	/** Character set announced by the server the file came from, if any. */
	charset?: string | undefined;
}

export interface ExtractionResult {
	/** Plain text or Markdown. It is cleaned afterwards, so extractors need not normalize it. */
	text: string;
	/** Title found in the document itself; the caller's explicit title wins over it. */
	title?: string | undefined;
}

/** Strategy that turns one family of formats into text. See docs/EXTRACTORS.md to add one. */
export interface Extractor {
	readonly name: string;
	/** Lower-case MIME types, without parameters. */
	readonly mimeTypes: readonly string[];
	/** Lower-case file extensions, with the dot. */
	readonly extensions: readonly string[];
	extract(input: ExtractionInput): Promise<ExtractionResult>;
}
