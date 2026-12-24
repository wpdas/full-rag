/**
 * The merge of two pages of the documents list. A document updated while the list was being read
 * can appear on more than one page (the brief overlap of a `PUT`); the list must show it once, the
 * newest revision of it. Pure module: no DOM, no React, tested with vitest.
 */

import type { DocumentRow } from "./types.js";

/**
 * Merges `incoming` into `existing`, one row per `doc_id`. A `doc_id` seen twice is kept once: the
 * row with the later `updated_at` wins, and on a tie the one already shown stays — also when the
 * repeat sits inside one of the two lists, so the first page is deduplicated the same way. The
 * order of first appearance is kept, so the list does not jump when a page arrives.
 *
 * `updated_at` is always the server's `toISOString()` — a fixed-width UTC instant — so the later
 * one is the one that sorts later as a string; comparing the strings avoids re-parsing dates.
 */
export function mergeDocuments(existing: DocumentRow[], incoming: DocumentRow[]): DocumentRow[] {
	const byId = new Map<string, DocumentRow>();
	const order: string[] = [];
	for (const row of [...existing, ...incoming]) {
		const current = byId.get(row.docId);
		if (current === undefined) {
			order.push(row.docId);
			byId.set(row.docId, row);
		} else if (row.updatedAt > current.updatedAt) {
			byId.set(row.docId, row);
		}
	}
	const merged: DocumentRow[] = [];
	for (const docId of order) {
		const row = byId.get(docId);
		if (row !== undefined) merged.push(row);
	}
	return merged;
}
