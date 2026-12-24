// The title of a document: one limit for the API and the pipeline. The title the caller sends
// is validated against it by the schema; the title found in the document, and the file name or
// URL used in its place, is cut to it here — without splitting a surrogate pair.
import { describe, expect, it } from "vitest";
import { ExtractorRegistry } from "../../src/extractors/registry.js";
import type { Extractor } from "../../src/extractors/types.js";
import { IngestionService } from "../../src/services/ingestion.js";
import type { DocumentSummary, VectorStore } from "../../src/services/vector-store.js";
import type { FetchedResource } from "../../src/utils/safe-fetch.js";
import type { AuthorizedTenant } from "../../src/utils/tenant.js";
import { limitTitle, TITLE_MAX_CHARS } from "../../src/utils/title.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const TENANT = "title-t" as AuthorizedTenant;
/** One emoji: two code units, a surrogate pair. */
const EMOJI = "\uD83D\uDC69";

describe("limitTitle", () => {
	it("is the limit the API promises", () => {
		expect(TITLE_MAX_CHARS).toBe(500);
	});

	it("keeps what is at or under the limit and cuts what is over it", () => {
		// Both sides of the limit: one under and one at it stay; one over is cut to the limit,
		// and twice the limit too.
		const under = "a".repeat(TITLE_MAX_CHARS - 1);
		const at = "a".repeat(TITLE_MAX_CHARS);
		expect(limitTitle(under)).toBe(under);
		expect(limitTitle(at)).toBe(at);
		expect(limitTitle(`${at}b`)).toBe(at);
		expect(limitTitle(at + at)).toBe(at);
	});

	it("does not split a surrogate pair at the cut", () => {
		// 250 emoji fill the limit exactly (two code units each) and stay whole.
		const exact = EMOJI.repeat(250);
		expect(limitTitle(exact)).toBe(exact);
		// The pair straddling the cut loses its high half: the result is one character under
		// the limit, and every emoji in it is whole.
		expect(limitTitle(`a${exact}`)).toBe(`a${EMOJI.repeat(249)}`);
		expect(limitTitle(`a${exact}`).length).toBe(TITLE_MAX_CHARS - 1);
		// A pair ending at the cut keeps both halves: its low surrogate is not the lone one.
		expect(limitTitle(`ab${EMOJI.repeat(249)}c`)).toBe(`ab${EMOJI.repeat(249)}`);
		expect(limitTitle(`ab${EMOJI.repeat(249)}c`).length).toBe(TITLE_MAX_CHARS);
	});
});

/** A service whose store keeps what was written, one extractor, and optionally a fetchUrl. */
function serviceWith(extractor: Extractor, fetchUrl?: (url: string) => Promise<FetchedResource>) {
	const inserted: Array<Omit<DocumentSummary, "tenant_id" | "chunk_count">> = [];
	const store = {
		insertChunks: async (
			_tenant: AuthorizedTenant,
			document: Omit<DocumentSummary, "tenant_id" | "chunk_count">,
		) => {
			inserted.push(document);
		},
		findRevisions: async () => [],
		deleteRevisions: async () => {},
		deleteDocument: async () => {},
	} as unknown as VectorStore;
	const service = new IngestionService({
		store,
		embeddings: new FakeEmbeddingProvider(),
		extractors: new ExtractorRegistry().register(extractor),
		fetchUrl:
			fetchUrl ??
			(async () => {
				throw new Error("the tests of the title do not fetch URLs from here");
			}),
		chunking: { maxChars: 800, overlapChars: 150 },
	});
	return { service, inserted };
}

const FILE = {
	kind: "file" as const,
	data: Buffer.from("conteudo"),
	mimeType: "text/x-fake",
	filename: "a.fake",
};

describe("the title stored with the document", () => {
	it("cuts the title the extractor found", async () => {
		const long = "T".repeat(600);
		const { service, inserted } = serviceWith({
			name: "fake",
			mimeTypes: ["text/x-fake"],
			extensions: [".fake"],
			extract: async () => ({ text: "um parágrafo.", title: long }),
		});
		const document = await service.create(TENANT, FILE, {});
		expect(document.title).toBe(long.slice(0, TITLE_MAX_CHARS));
		expect(inserted[0]?.title).toBe(long.slice(0, TITLE_MAX_CHARS));
	});

	it("cuts the file name used in place of a title", async () => {
		const { service } = serviceWith({
			name: "fake",
			mimeTypes: ["text/x-fake"],
			extensions: [".fake"],
			extract: async () => ({ text: "um parágrafo." }),
		});
		const document = await service.create(TENANT, { ...FILE, filename: "n".repeat(600) }, {});
		expect(document.title).toBe("n".repeat(TITLE_MAX_CHARS));
	});

	it("cuts the URL used in place of a title", async () => {
		const longUrl = `https://example.com/${"u".repeat(600)}`;
		const { service } = serviceWith(
			{
				name: "fake",
				mimeTypes: ["text/x-fake"],
				extensions: [".fake"],
				extract: async () => ({ text: "um parágrafo." }),
			},
			async () => ({
				data: Buffer.from("conteudo"),
				mimeType: "text/x-fake",
				charset: undefined,
				finalUrl: new URL(longUrl),
			}),
		);
		const document = await service.create(TENANT, { kind: "url", url: longUrl }, {});
		expect(document.title).toBe(longUrl.slice(0, TITLE_MAX_CHARS));
	});

	it("keeps the title the caller sent", async () => {
		const { service } = serviceWith({
			name: "fake",
			mimeTypes: ["text/x-fake"],
			extensions: [".fake"],
			extract: async () => ({ text: "um parágrafo.", title: "T".repeat(600) }),
		});
		const document = await service.create(TENANT, FILE, { title: "Do chamador" });
		expect(document.title).toBe("Do chamador");
	});
});
