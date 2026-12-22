import type { EmbeddingProvider } from "../providers/embedding.js";
import type { AuthorizedTenant } from "../utils/tenant.js";
import type { ScoredChunk, VectorStore } from "./vector-store.js";

export interface RetrievalRequest {
	query: string;
	topK: number;
	scoreThreshold: number;
}

/** The read side of RAG: embed the question, then find the chunks whose vectors are closest to it. */
export class RetrievalService {
	constructor(private readonly deps: { store: VectorStore; embeddings: EmbeddingProvider }) {}

	async retrieve(tenantId: AuthorizedTenant, request: RetrievalRequest): Promise<ScoredChunk[]> {
		// It must be the same model that embedded the chunks, or the scores mean nothing.
		const vector = await this.deps.embeddings.embedQuery(request.query);
		return this.deps.store.search(tenantId, vector, request);
	}
}
