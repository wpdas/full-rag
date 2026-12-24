import { randomUUID } from "node:crypto";
import type { ExtractorRegistry } from "../extractors/registry.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { cleanText } from "../utils/clean-text.js";
import { AppError, documentNotFound } from "../utils/errors.js";
import type { FetchedResource } from "../utils/safe-fetch.js";
import type { AuthorizedTenant } from "../utils/tenant.js";
import { limitTitle } from "../utils/title.js";
import { type ChunkOptions, chunkText } from "./chunker.js";
import type { DocumentSummary, VectorStore } from "./vector-store.js";

export type DocumentInput =
	| { kind: "content"; content: string }
	| { kind: "url"; url: string }
	| { kind: "file"; data: Buffer; filename: string; mimeType: string };

/** What the caller said about the document. Both win over anything found in it. */
export interface DocumentMetadata {
	title?: string | undefined;
	source?: string | undefined;
}

export interface IngestionDependencies {
	store: VectorStore;
	embeddings: EmbeddingProvider;
	extractors: ExtractorRegistry;
	fetchUrl: (url: string) => Promise<FetchedResource>;
	chunking: ChunkOptions;
}

/** The write side of RAG: extract -> clean -> chunk -> embed -> store. */
export class IngestionService {
	private readonly locks = new KeyedLock();

	constructor(private readonly deps: IngestionDependencies) {}

	async create(
		tenantId: AuthorizedTenant,
		input: DocumentInput,
		metadata: DocumentMetadata,
	): Promise<DocumentSummary> {
		const prepared = await this.prepare(input);
		const now = new Date().toISOString();
		return this.write(tenantId, prepared, {
			doc_id: randomUUID(),
			title: metadata.title ?? prepared.title ?? "Untitled",
			source: metadata.source ?? prepared.source ?? "inline",
			created_at: now,
			updated_at: now,
		});
	}

	/**
	 * Replaces the content of a document and keeps its `doc_id` and `created_at`.
	 *
	 * The order matters. Everything that is slow or likely to fail happens before anything is written,
	 * and the previous chunks go last. If a step fails, the previous version is still there. The price
	 * is a short moment in which a search may see both versions, which is better than seeing none.
	 */
	async update(
		tenantId: AuthorizedTenant,
		docId: string,
		input: DocumentInput,
		metadata: DocumentMetadata,
	): Promise<DocumentSummary> {
		// Checked first so that an unknown id does not cost an embedding run.
		if ((await this.deps.store.findRevisions(tenantId, docId)).length === 0) {
			throw documentNotFound(docId);
		}
		const prepared = await this.prepare(input);

		return this.locks.run(`${tenantId}/${docId}`, async () => {
			// Read again: the document may have changed or gone away during the embedding.
			const previous = await this.deps.store.findRevisions(tenantId, docId);
			const current = previous[0];
			if (!current) throw documentNotFound(docId);

			const updated = await this.write(tenantId, prepared, {
				doc_id: docId,
				title: metadata.title ?? prepared.title ?? current.title,
				source: metadata.source ?? prepared.source ?? current.source,
				created_at: current.created_at,
				updated_at: new Date().toISOString(),
			});
			// Only the revisions seen above. "All but mine" could make two instances that update the
			// same document at once delete each other's work.
			await this.deps.store.deleteRevisions(
				tenantId,
				docId,
				previous.map(({ revision }) => revision),
			);
			return updated;
		});
	}

	async delete(tenantId: AuthorizedTenant, docId: string): Promise<void> {
		await this.locks.run(`${tenantId}/${docId}`, async () => {
			if ((await this.deps.store.findRevisions(tenantId, docId)).length === 0) {
				throw documentNotFound(docId);
			}
			await this.deps.store.deleteDocument(tenantId, docId);
		});
	}

	private async prepare(input: DocumentInput) {
		const { text, title, source } = await this.extract(input);
		const texts = chunkText(cleanText(text), this.deps.chunking);
		if (texts.length === 0) {
			throw new AppError(
				422,
				"no_text_found",
				"No text was found in the document. A scanned PDF needs OCR before it is sent.",
			);
		}
		const vectors = await this.deps.embeddings.embedDocuments(texts);
		// The provider guarantees one vector per text, in the same order.
		const chunks = texts.map((chunk, i) => ({ text: chunk, vector: vectors[i] as number[] }));
		return { chunks, title, source };
	}

	/**
	 * Extracts the text and the title of the document. The title found in the document, the file
	 * name and the URL can be longer than the API accepts, and the title goes next to every
	 * chunk: it is cut here, where every extractor and the file name meet. The title the caller
	 * sends is limited by the schema (routes/schemas.ts).
	 */
	private async extract(
		input: DocumentInput,
	): Promise<{ text: string; title?: string | undefined; source?: string | undefined }> {
		switch (input.kind) {
			case "content":
				return { text: input.content };
			case "file": {
				const extractor = this.deps.extractors.resolve(input);
				const { text, title } = await extractor.extract({ data: input.data });
				return { text, title: limitTitle(title ?? input.filename), source: input.filename };
			}
			case "url": {
				const page = await this.deps.fetchUrl(input.url);
				const extractor = this.deps.extractors.resolve({
					mimeType: page.mimeType,
					filename: page.finalUrl.pathname,
				});
				const { text, title } = await extractor.extract(page);
				return { text, title: limitTitle(title ?? input.url), source: input.url };
			}
		}
	}

	private async write(
		tenantId: AuthorizedTenant,
		{ chunks }: { chunks: { text: string; vector: number[] }[] },
		fields: Omit<DocumentSummary, "tenant_id" | "revision" | "chunk_count">,
	): Promise<DocumentSummary> {
		const document = { ...fields, revision: randomUUID() };
		await this.deps.store.insertChunks(tenantId, document, chunks);
		return { ...document, tenant_id: tenantId, chunk_count: chunks.length };
	}
}

/** Runs tasks with the same key one at a time. It covers this process only, not other instances. */
class KeyedLock {
	private readonly tails = new Map<string, Promise<unknown>>();

	async run<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.tails.get(key) ?? Promise.resolve();
		const current = previous.then(task, task);
		this.tails.set(key, current);
		try {
			return await current;
		} finally {
			if (this.tails.get(key) === current) this.tails.delete(key);
		}
	}
}
