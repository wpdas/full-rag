import multipart from "@fastify/multipart";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import {
	jsonSchemaTransform,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Config } from "./config.js";
import { createDefaultRegistry } from "./extractors/registry.js";
import { createApiKeyHook } from "./middlewares/auth.js";
import { registerErrorHandler } from "./middlewares/error-handler.js";
import type { EmbeddingProvider } from "./providers/embedding.js";
import { documentRoutes } from "./routes/documents.js";
import { healthRoutes } from "./routes/health.js";
import { retrieveRoutes } from "./routes/retrieve.js";
import { IngestionService } from "./services/ingestion.js";
import { RetrievalService } from "./services/retrieval.js";
import type { VectorStore } from "./services/vector-store.js";
import { safeFetch } from "./utils/safe-fetch.js";
import { VERSION } from "./version.js";

export interface AppDependencies {
	config: Config;
	store: VectorStore;
	embeddings: EmbeddingProvider;
}

/** Wires the modules together. The external services are parameters, so tests can replace them. */
export async function buildApp({
	config,
	store,
	embeddings,
}: AppDependencies): Promise<FastifyInstance> {
	const maxBytes = Math.floor(config.MAX_UPLOAD_MB * 1024 * 1024);
	const app = Fastify({
		logger: { level: config.LOG_LEVEL },
		bodyLimit: maxBytes,
	}).withTypeProvider<ZodTypeProvider>();

	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);
	registerErrorHandler(app);

	await app.register(multipart, {
		limits: { fileSize: maxBytes, files: 1, fields: 10, fieldSize: maxBytes },
	});
	if (config.ENABLE_API_DOCS) {
		await app.register(swagger, {
			openapi: {
				info: { title: "full-rag", version: VERSION, description: "Multi-tenant RAG service" },
				components: {
					securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "x-api-key" } },
				},
				security: [{ apiKey: [] }],
			},
			transform: jsonSchemaTransform,
		});
		await app.register(swaggerUi, { routePrefix: "/docs" });
	}

	const ingestion = new IngestionService({
		store,
		embeddings,
		extractors: createDefaultRegistry(),
		fetchUrl: (url) =>
			safeFetch(url, {
				timeoutMs: config.URL_FETCH_TIMEOUT_MS,
				maxBytes,
				allowPrivateHosts: config.URL_ALLOW_PRIVATE_HOSTS,
			}),
		chunking: { maxChars: config.CHUNK_MAX_CHARS, overlapChars: config.CHUNK_OVERLAP_CHARS },
	});
	const retrieval = new RetrievalService({ store, embeddings });

	await app.register(healthRoutes, { store });
	await app.register(
		async (v1) => {
			// Added to the whole scope: a route registered here cannot be left without authentication.
			v1.decorateRequest("tenantGrant", null);
			v1.addHook("onRequest", createApiKeyHook(config.API_KEYS));
			await v1.register(documentRoutes, { ingestion, store });
			await v1.register(retrieveRoutes, { retrieval });
		},
		{ prefix: "/v1" },
	);
	return app;
}
