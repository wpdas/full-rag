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
 * Whether a page is short: it holds fewer chunks than a full page while the answer says there are
 * more (`nextFrom !== null`). A full page holds `limit` chunks, and `nextFrom !== null` means the
 * server expected a full one, so fewer than `limit` is a page cut short by an update under way —
 * "being updated", not the end. The last page (`nextFrom === null`) may be any size.
 */
export function isShortPage(chunksOnPage: number, nextFrom: number | null, limit: number): boolean {
	return nextFrom !== null && chunksOnPage < limit;
}
