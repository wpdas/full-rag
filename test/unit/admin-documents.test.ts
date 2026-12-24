import { describe, expect, it } from "vitest";
import { mergeDocuments } from "../../admin/src/lib/documents.js";
import type { DocumentRow } from "../../admin/src/lib/types.js";

const row = (docId: string, updatedAt: string, title = docId): DocumentRow => ({
	docId,
	title,
	source: "s",
	chunkCount: 1,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt,
});
const ids = (rows: DocumentRow[]) => rows.map((r) => r.docId);

describe("mergeDocuments", () => {
	it("appends the documents of a new page, keeping the order of first appearance", () => {
		const merged = mergeDocuments(
			[row("a", "2026-01-01T00:00:00.000Z")],
			[row("b", "2026-01-02T00:00:00.000Z")],
		);
		expect(ids(merged)).toEqual(["a", "b"]);
	});

	it("keeps a doc_id seen twice once, the one with the later updated_at", () => {
		const older = row("a", "2026-01-01T00:00:00.000Z", "old");
		const newer = row("a", "2026-01-03T00:00:00.000Z", "new");
		// The newer arrives on the next page: it wins, in the place of the one it replaces.
		expect(mergeDocuments([older], [newer])).toHaveLength(1);
		expect(mergeDocuments([older], [newer])[0]?.title).toBe("new");
		// The older arrives on the next page: the one already shown stays.
		expect(mergeDocuments([newer], [older])[0]?.title).toBe("new");
	});

	it("keeps the one already shown when the updated_at is the same", () => {
		const at = "2026-01-02T00:00:00.000Z";
		const merged = mergeDocuments([row("a", at, "first")], [row("a", at, "second")]);
		expect(merged).toHaveLength(1);
		expect(merged[0]?.title).toBe("first");
	});

	it("replaces in place and does not move the order when a later page repeats an earlier doc", () => {
		const existing = [row("a", "2026-01-01T00:00:00.000Z"), row("b", "2026-01-01T00:00:00.000Z")];
		const incoming = [
			row("b", "2026-01-05T00:00:00.000Z", "b-new"),
			row("c", "2026-01-02T00:00:00.000Z"),
		];
		const merged = mergeDocuments(existing, incoming);
		expect(ids(merged)).toEqual(["a", "b", "c"]);
		expect(merged[1]?.title).toBe("b-new");
	});

	it("reads an empty list as the page itself, without repeats", () => {
		expect(
			ids(
				mergeDocuments(
					[],
					[row("a", "2026-01-01T00:00:00.000Z"), row("a", "2026-01-02T00:00:00.000Z")],
				),
			),
		).toEqual(["a"]);
	});

	it("keeps the newest updated_at when the repeat sits inside the one list", () => {
		const older = row("a", "2026-01-01T00:00:00.000Z", "old");
		const newer = row("a", "2026-01-03T00:00:00.000Z", "new");
		// The newest first or second inside the existing list: it wins either way.
		expect(mergeDocuments([newer, older], [])[0]?.title).toBe("new");
		expect(mergeDocuments([older, newer], [])[0]?.title).toBe("new");
		// And inside the incoming list alone: the newest wins its place.
		const merged = mergeDocuments([], [older, newer]);
		expect(merged).toHaveLength(1);
		expect(merged[0]?.title).toBe("new");
	});

	it("keeps the first of a tie inside the one list", () => {
		const at = "2026-01-02T00:00:00.000Z";
		const merged = mergeDocuments([row("a", at, "first"), row("a", at, "second")], []);
		expect(merged).toHaveLength(1);
		expect(merged[0]?.title).toBe("first");
	});
});
