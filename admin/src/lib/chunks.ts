/**
 * The reading of the chunk pages of a document. A document updated while its chunks are being
 * read changes revision mid-way, and a page can come back short for the same reason; neither is
 * the end of the document. Pure module: no DOM, no React, tested with vitest.
 */

/**
 * Whether the revision of a freshly read page differs from the one the chunks already shown
 * belong to. The first page (`loadedRevision === null`) sets the revision and never restarts; a
 * later page that carries another revision means the document was updated, so the chunks shown are
 * of a revision that is gone and the reading starts again from 0.
 */
export function revisionChanged(loadedRevision: string | null, pageRevision: string): boolean {
	return loadedRevision !== null && pageRevision !== loadedRevision;
}

/**
 * Whether a page is short: it holds fewer chunks than the answer says it should. A page with more
 * to come should hold `limit` chunks; the last page holds the remainder, `chunkCount - from`, when
 * there is a remainder. So the last page is short too when chunks went missing under way — a short
 * page is "being updated", not the end, whichever page it is.
 */
export function isShortPage(
	chunksOnPage: number,
	limit: number,
	chunkCount: number,
	from: number,
): boolean {
	const expected = Math.min(limit, chunkCount - from);
	return chunksOnPage < expected;
}
