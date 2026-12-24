import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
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
import { AdminSessions } from "./middlewares/admin-session.js";
import { createIdentifyHook, createRequireHook } from "./middlewares/auth.js";
import { registerErrorHandler } from "./middlewares/error-handler.js";
import { rateLimitOptions } from "./middlewares/rate-limit.js";
import type { EmbeddingProvider } from "./providers/embedding.js";
import { adminRoutes } from "./routes/admin.js";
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
				info: { title: "Full RAG", version: VERSION, description: "Multi-tenant RAG service" },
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
			// Three onRequest hooks in this order, added to the whole scope so that a route
			// registered here cannot be left without them: identify -> rate limit -> require.
			// All three run before the body is read, so a 429 or a 401 costs no parsing.
			v1.decorateRequest("tenantGrant", null);
			v1.decorateRequest("rateLimitId", "invalid");
			v1.addHook("onRequest", createIdentifyHook(config.API_KEYS));
			if (config.RATE_LIMIT_PER_MINUTE !== 0) {
				await v1.register(rateLimit, rateLimitOptions(config.RATE_LIMIT_PER_MINUTE));
				v1.addHook("onRequest", v1.rateLimit());
			}
			v1.addHook("onRequest", createRequireHook());
			await v1.register(documentRoutes, { ingestion, store });
			await v1.register(retrieveRoutes, { retrieval });
		},
		{ prefix: "/v1" },
	);

	// The panel exists only when enabled. loadConfig already refuses a missing or weak
	// ADMIN_KEY when it is on, so the check below only narrows the type.
	if (config.ENABLE_ADMIN && config.ADMIN_KEY !== undefined) {
		await app.register(adminRoutes, {
			prefix: "/admin/api",
			sessions: new AdminSessions(config.ADMIN_KEY),
		});
	}
	return app;
}
