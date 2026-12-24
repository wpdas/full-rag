/**
 * The limit on the title of a document, shared by the API and the pipeline.
 *
 * The title the caller sends is validated by the schema (routes/schemas.ts) against this limit;
 * a title found in the document, or taken from the file name or the URL, is cut to it by the
 * ingestion service, so no title stored next to a chunk is ever longer than what the API accepts.
 */
export const TITLE_MAX_CHARS = 500;

/**
 * Cuts `title` to TITLE_MAX_CHARS characters without splitting a surrogate pair: a cut between
 * the two halves of a pair would leave a lone high surrogate, so the pair goes whole or not at
 * all — one character less than the limit when the pair straddles it.
 */
export function limitTitle(title: string): string {
	if (title.length <= TITLE_MAX_CHARS) return title;
	const cut = title.slice(0, TITLE_MAX_CHARS);
	// The last kept character is a high surrogate: its pair is beyond the cut, lone here.
	const last = cut.charCodeAt(TITLE_MAX_CHARS - 1);
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
