/**
 * The shapes the panel works with: the API's answers, with the names of TypeScript (camelCase),
 * not of the payload (snake_case). Shared by the API client, which maps the wire to these, and by
 * the pure logic modules, which reason over them. No DOM, no React, no fetch.
 */

/** One row of the documents list: what the table shows and what the delete confirmation names. */
export interface DocumentRow {
	docId: string;
	title: string;
	source: string;
	chunkCount: number;
	createdAt: string;
	updatedAt: string;
}

/** The newest revision of a document, as the chunks route returns it. */
export interface DocumentWithRevision extends DocumentRow {
	revision: string;
}

/** One chunk of a document, in `chunk_index` order. */
export interface ChunkRow {
	chunkIndex: number;
	text: string;
}

/** One page of the chunks of one revision. */
export interface ChunksPage {
	document: DocumentWithRevision;
	chunks: ChunkRow[];
	/** The `from` of the next page, or null when this is the last. */
	nextFrom: number | null;
}

/** One passage of a search, with its score and origin. */
export interface SearchResult {
	text: string;
	score: number;
	docId: string;
	title: string;
	source: string;
	chunkIndex: number;
}

/** A page of the documents list, with the cursor of the next one. */
export interface DocumentsPage {
	documents: DocumentRow[];
	nextCursor: string | null;
}
