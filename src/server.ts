import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { OpenAiCompatibleEmbeddingProvider } from "./providers/embedding.js";
import { KeyStore } from "./services/key-store.js";
import { VectorStore } from "./services/vector-store.js";

async function main(): Promise<void> {
	const config = loadConfig();

	// Before listening: the keys file is loaded now, so an invalid one stops the start with a
	// clear message instead of failing each request.
	const keyStore = new KeyStore(config.KEYS_FILE);
	await keyStore.load();

	const store = new VectorStore({
		url: config.QDRANT_URL,
		apiKey: config.QDRANT_API_KEY,
		collection: config.QDRANT_COLLECTION,
		embeddingModel: config.EMBEDDING_MODEL,
		dimensions: config.EMBEDDING_DIMENSIONS,
	});
	const embeddings = new OpenAiCompatibleEmbeddingProvider({
		baseUrl: config.EMBEDDING_BASE_URL,
		apiKey: config.EMBEDDING_API_KEY,
		model: config.EMBEDDING_MODEL,
		dimensions: config.EMBEDDING_DIMENSIONS,
		sendDimensions: config.EMBEDDING_SEND_DIMENSIONS,
		batchSize: config.EMBEDDING_BATCH_SIZE,
		timeoutMs: config.EMBEDDING_TIMEOUT_MS,
		documentPrefix: config.EMBEDDING_DOCUMENT_PREFIX,
		queryPrefix: config.EMBEDDING_QUERY_PREFIX,
	});

	// Before listening: a collection of another model must stop the start, not fail each request.
	await store.ensureCollection();

	const app = await buildApp({ config, store, embeddings, keysStore: keyStore });
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		// Stops accepting connections and lets the running requests finish.
		process.once(signal, () => void app.close().then(() => process.exit(0)));
	}
	await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
