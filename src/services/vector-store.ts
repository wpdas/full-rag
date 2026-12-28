import { randomUUID } from "node:crypto";
import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import { AppError } from "../utils/errors.js";
import type { AuthorizedTenant } from "../utils/tenant.js";

/** What is stored next to each vector. One Qdrant point is one chunk. */
export interface ChunkPayload {
	tenant_id: string;
	doc_id: string;
	/** Identifies one indexing of the document; a new one replaces it on every update. */
	revision: string;
	title: string;
	source: string;
	chunk_index: number;
	chunk_count: number;
	text: string;
	created_at: string;
	updated_at: string;
}

export type DocumentSummary = Omit<ChunkPayload, "chunk_index" | "text">;
export type ScoredChunk = ChunkPayload & { score: number };

export interface VectorStoreOptions {
	url: string;
	apiKey?: string | undefined;
	collection: string;
	embeddingModel: string;
	dimensions: number;
}

const UPSERT_BATCH_SIZE = 128;

/**
 * The only module that talks to Qdrant.
 *
 * All tenants share one collection, which is what Qdrant recommends for many small tenants. The
 * isolation has three layers:
 *  1. every method takes an `AuthorizedTenant`, which the three access checks produce, one per
 *     kind of caller (middlewares/auth.ts);
 *  2. every filter is built by `tenantFilter`, so none can leave the tenant out;
 *  3. the collection itself refuses reads without a tenant (`require_tenant_filter`).
 */
export class VectorStore {
	private readonly client: QdrantClient;
	private readonly collection: string;

	constructor(private readonly options: VectorStoreOptions) {
		this.collection = options.collection;
		this.client = new QdrantClient({
			url: options.url,
			...(options.apiKey && { apiKey: options.apiKey }),
			timeout: 30_000,
			// It would log a warning on every start when Qdrant is not up yet.
			checkCompatibility: false,
		});
	}

	/** Creates the collection on the first start and, on the next ones, checks that it still fits. */
	async ensureCollection(): Promise<void> {
		const { exists } = await this.client.collectionExists(this.collection);
		if (!exists) {
			try {
				await this.createCollection();
			} catch (error) {
				// Another instance may have created it in the meantime; then only the check matters.
				const { exists: createdByOther } = await this.client.collectionExists(this.collection);
				if (!createdByOther) throw error;
			}
		}
		await this.assertCompatible();
		// Also repairs a start that was interrupted halfway: all of these can be repeated.
		await this.createIndexes();
	}

	private async createCollection(): Promise<void> {
		await this.client.createCollection(this.collection, {
			// Cosine compares the direction of two vectors and ignores their length.
			vectors: { size: this.options.dimensions, distance: "Cosine" },
			metadata: { embedding_model: this.options.embeddingModel },
		});
	}

	private async createIndexes(): Promise<void> {
		const fields: [string, Schemas["PayloadFieldSchema"]][] = [
			// `is_tenant` stores the vectors of one tenant close together, for faster filtered search.
			["tenant_id", { type: "keyword", is_tenant: true }],
			["doc_id", "keyword"],
			["revision", "keyword"],
			["chunk_index", "integer"],
		];
		for (const [field_name, field_schema] of fields) {
			await this.client.createPayloadIndex(this.collection, {
				field_name,
				field_schema,
				wait: true,
			});
		}
		await this.client.updateCollection(this.collection, {
			strict_mode_config: { enabled: true, require_tenant_filter: true },
		});
	}

	/**
	 * Vectors of different models live in unrelated spaces. With another size Qdrant would refuse
	 * them, but with the same size the search would silently return nonsense, so both are checked.
	 */
	private async assertCompatible(): Promise<void> {
		const { config } = await this.client.getCollection(this.collection);
		const vectors = config.params.vectors;
		const size = typeof vectors?.size === "number" ? vectors.size : undefined;
		const model = config.metadata?.embedding_model;

		const { dimensions, embeddingModel } = this.options;
		if (size === dimensions && model === embeddingModel) return;
		throw new Error(
			`Collection "${this.collection}" holds vectors of ${model ?? "an unknown model"} ` +
				`(${size ?? "?"} dimensions), but the configuration asks for ${embeddingModel} ` +
				`(${dimensions} dimensions). Vectors of different models cannot be compared. Set ` +
				"QDRANT_COLLECTION to a new name and index the documents again, or restore the previous " +
				"model settings. See docs/MODELS.md.",
		);
	}

	async isReady(): Promise<boolean> {
		try {
			return (await this.client.collectionExists(this.collection)).exists;
		} catch {
			return false;
		}
	}

	/** Writes all chunks of one revision. If it fails halfway, what was written is removed. */
	async insertChunks(
		tenantId: AuthorizedTenant,
		document: Omit<DocumentSummary, "tenant_id" | "chunk_count">,
		chunks: { text: string; vector: number[] }[],
	): Promise<void> {
		const points = chunks.map(({ text, vector }, index) => ({
			id: randomUUID(),
			vector,
			payload: {
				...document,
				tenant_id: tenantId,
				chunk_index: index,
				chunk_count: chunks.length,
				text,
			} satisfies ChunkPayload,
		}));
		try {
			await this.guard(async () => {
				for (let i = 0; i < points.length; i += UPSERT_BATCH_SIZE) {
					await this.client.upsert(this.collection, {
						// Waits until the points are searchable, so a success means "indexed".
						wait: true,
						points: points.slice(i, i + UPSERT_BATCH_SIZE),
					});
				}
			});
		} catch (error) {
			await this.deleteRevisions(tenantId, document.doc_id, [document.revision]).catch(() => {});
			throw error;
		}
	}

	/**
	 * The revisions of a document, newest first. Normally one; more only while an update is running or
	 * after one that could not remove the previous revision.
	 */
	async findRevisions(tenantId: AuthorizedTenant, docId: string): Promise<DocumentSummary[]> {
		const { points } = await this.guard(() =>
			this.client.scroll(this.collection, {
				filter: tenantFilter(tenantId, match("doc_id", docId), match("chunk_index", 0)),
				limit: 100,
				with_payload: true,
			}),
		);
		return points.map(toSummary).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
	}

	/**
	 * One page of the chunks of one revision of a document, starting at `from`.
	 *
	 * A range on `chunk_index` and not a cursor: an ordered scroll of Qdrant returns no page
	 * cursor, and the indexes of a document are consecutive, so `[from, from + limit)` is exactly
	 * one page. The points come back unordered, so the page is sorted here.
	 */
	async listChunks(
		tenantId: AuthorizedTenant,
		docId: string,
		revision: string,
		page: { from: number; limit: number },
	): Promise<ChunkPayload[]> {
		const { points } = await this.guard(() =>
			this.client.scroll(this.collection, {
				filter: tenantFilter(
					tenantId,
					match("doc_id", docId),
					match("revision", revision),
					range("chunk_index", page.from, page.from + page.limit),
				),
				limit: page.limit,
				with_payload: true,
			}),
		);
		return points.map(toPayload).sort((a, b) => a.chunk_index - b.chunk_index);
	}

	/**
	 * Lists documents. Every document has exactly one chunk 0, so reading only those gives one point
	 * per document, without loading and grouping all chunks.
	 */
	async listDocuments(
		tenantId: AuthorizedTenant,
		page: { limit: number; cursor?: string | undefined },
	): Promise<{ documents: DocumentSummary[]; nextCursor: string | null }> {
		const { points, next_page_offset } = await this.guard(() =>
			this.client.scroll(this.collection, {
				filter: tenantFilter(tenantId, match("chunk_index", 0)),
				limit: page.limit,
				with_payload: true,
				...(page.cursor && { offset: page.cursor }),
			}),
		);
		return {
			documents: points.map(toSummary),
			nextCursor: typeof next_page_offset === "string" ? next_page_offset : null,
		};
	}

	/**
	 * How many documents a tenant has. As in `listDocuments`, every document has exactly one
	 * chunk 0, so counting those counts documents. Exact because the panel shows the number.
	 * While two revisions of a document exist (during an update), it has two chunk 0 points
	 * and counts twice, until the update removes the previous revision.
	 */
	async countDocuments(tenantId: AuthorizedTenant): Promise<number> {
		const { count } = await this.guard(() =>
			this.client.count(this.collection, {
				filter: tenantFilter(tenantId, match("chunk_index", 0)),
				exact: true,
			}),
		);
		return count;
	}

	async search(
		tenantId: AuthorizedTenant,
		vector: number[],
		options: { topK: number; scoreThreshold: number },
	): Promise<ScoredChunk[]> {
		const { points } = await this.guard(() =>
			this.client.query(this.collection, {
				query: vector,
				// Applied during the search, not after it: `limit` counts only chunks of this tenant.
				filter: tenantFilter(tenantId),
				limit: options.topK,
				score_threshold: options.scoreThreshold,
				with_payload: true,
			}),
		);
		return points.map((point) => ({ ...toPayload(point), score: point.score }));
	}

	async deleteDocument(tenantId: AuthorizedTenant, docId: string): Promise<void> {
		await this.guard(() =>
			this.client.delete(this.collection, {
				wait: true,
				filter: tenantFilter(tenantId, match("doc_id", docId)),
			}),
		);
	}

	async deleteRevisions(
		tenantId: AuthorizedTenant,
		docId: string,
		revisions: string[],
	): Promise<void> {
		await this.guard(() =>
			this.client.delete(this.collection, {
				wait: true,
				filter: tenantFilter(tenantId, match("doc_id", docId), {
					key: "revision",
					match: { any: revisions },
				}),
			}),
		);
	}

	private async guard<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			throw new AppError(
				503,
				"vector_store_unavailable",
				"The vector store could not complete the operation.",
				undefined,
				{ cause: error },
			);
		}
	}
}

type Condition = Schemas["FieldCondition"];

const match = (key: keyof ChunkPayload, value: string | number): Condition => ({
	key,
	match: { value },
});

/** A range over an indexed numeric field, built next to `match`. */
const range = (key: keyof ChunkPayload, gte: number, lt: number): Condition => ({
	key,
	range: { gte, lt },
});

/** The only place where a filter is built. */
const tenantFilter = (tenantId: AuthorizedTenant, ...conditions: Condition[]) => ({
	must: [match("tenant_id", tenantId), ...conditions],
});

const toPayload = (point: { payload?: Record<string, unknown> | null | undefined }) =>
	point.payload as unknown as ChunkPayload;

function toSummary(point: { payload?: Record<string, unknown> | null | undefined }) {
	const { chunk_index: _index, text: _text, ...summary } = toPayload(point);
	return summary;
}
