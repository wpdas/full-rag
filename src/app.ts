import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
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
import type { ApiKeyGrant, Config } from "./config.js";
import { createHtmlPool } from "./extractors/html.js";
import { createDefaultRegistry } from "./extractors/registry.js";
import { AdminSessions } from "./middlewares/admin-session.js";
import {
	createAccessDeclarationHook,
	createAccessHook,
	createIdentifyHook,
	createRequireHook,
} from "./middlewares/auth.js";
import { registerErrorHandler } from "./middlewares/error-handler.js";
import { rateLimitOptions } from "./middlewares/rate-limit.js";
import type { EmbeddingProvider } from "./providers/embedding.js";
import { adminRoutes } from "./routes/admin.js";
import { adminPagesRoutes } from "./routes/admin-pages.js";
import { documentRoutes } from "./routes/documents.js";
import { healthRoutes } from "./routes/health.js";
import { llmsRoutes } from "./routes/llms.js";
import { retrieveRoutes } from "./routes/retrieve.js";
import { IngestionService } from "./services/ingestion.js";
import {
	KeyFileCache,
	type KeyRecordView,
	type KeyStore,
	keyRecordView,
} from "./services/key-store.js";
import { RetrievalService } from "./services/retrieval.js";
import type { VectorStore } from "./services/vector-store.js";
import { safeFetch } from "./utils/safe-fetch.js";
import { VERSION } from "./version.js";

export interface AppDependencies {
	config: Config;
	store: VectorStore;
	embeddings: EmbeddingProvider;
	/**
	 * The keys kept in a file of hashes. Without it, only the API_KEYS of the environment count.
	 */
	keysStore?: KeyStore;
	/**
	 * Where the built panel lives. Defaults to `dist/admin-panel` resolved from the code, so the
	 * default works from src/ and from dist/ alike; tests pass a folder of their own.
	 */
	panelDir?: string;
}

/**
 * Fastify's default clientErrorHandler logs the whole error of a malformed request. That error
 * carries `rawPacket`, the raw bytes the parser had already read, so an API key or a cookie sent
 * with a broken request can be decoded from the log at trace level. This handler answers exactly
 * like the default - the same status codes, the same handling of ECONNRESET and destroyed sockets,
 * the same body - but logs only the error code, never the bytes.
 */
function clientErrorHandler(
	this: FastifyInstance,
	error: Error & { code?: string },
	socket: Socket,
): void {
	// A reset connection or a socket already gone has nowhere to answer: the default does nothing.
	if (error.code === "ECONNRESET" || socket.destroyed) return;

	let errorCode: string;
	let errorStatus: string;
	let message: string;
	let label: string;
	if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
		errorCode = "408";
		errorStatus = STATUS_CODES[408] ?? "Request Timeout";
		message = "Client Timeout";
		label = "timeout";
	} else if (error.code === "HPE_HEADER_OVERFLOW") {
		errorCode = "431";
		errorStatus = STATUS_CODES[431] ?? "Request Header Fields Too Large";
		message = "Exceeded maximum allowed HTTP header size";
		label = "header_overflow";
	} else {
		errorCode = "400";
		errorStatus = STATUS_CODES[400] ?? "Bad Request";
		message = "Client Error";
		label = "error";
	}

	this.log.trace({ code: error.code }, `client ${label}`);

	if (socket.writable) {
		const body = `{"error":"${errorStatus}","message":"${message}","statusCode":${errorCode}}`;
		socket.write(
			`HTTP/1.1 ${errorCode} ${errorStatus}\r\nContent-Length: ${body.length}\r\nContent-Type: application/json\r\n\r\n${body}`,
		);
	}
	socket.destroy(error);
}

/** Wires the modules together. The external services are parameters, so tests can replace them. */
export async function buildApp({
	config,
	store,
	embeddings,
	keysStore,
	panelDir,
}: AppDependencies): Promise<FastifyInstance> {
	const maxBytes = Math.floor(config.MAX_UPLOAD_MB * 1024 * 1024);
	const app = Fastify({
		// At trace level @fastify/multipart logs the options it hands to busboy, and those
		// options carry the request headers: the x-api-key and the admin cookie, in clear
		// text. Redacting a field named `headers` at the top or one level below the logged
		// object keeps them out, and redacts nothing else: headers must never be logged
		// under another name.
		logger: { level: config.LOG_LEVEL, redact: ["headers", "*.headers"] },
		bodyLimit: maxBytes,
		clientErrorHandler,
	}).withTypeProvider<ZodTypeProvider>();

	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);
	registerErrorHandler(app);

	// The boot loads the key file: an invalid one stops the start with a clear message, like a
	// bad setting does. From here the cache keeps the keys in step with the file, without restart.
	const storedKeys = keysStore
		? new KeyFileCache(keysStore, app.log, await keysStore.load())
		: undefined;

	// HTML parsing runs in worker threads. The pool belongs to this app: it ends only the
	// workers of this app, never those of another one built in the same process.
	const htmlPool = createHtmlPool();
	// With a listening server, onClose runs only after the requests in progress end, so on
	// SIGTERM the 20 documents waiting in line would still be read, for up to 110 s. preClose
	// runs at the start of close(): it refuses the line and every document that arrives after
	// it; onClose ends the workers that still run.
	app.addHook("preClose", async () => {
		htmlPool.refuseLine();
		// close() waits for every connection, and one that answers its last request now would stay
		// open and idle for the whole keep-alive time (72 s). Only from here on it is short: a
		// proxy in front of a running service reuses idle connections, and closing them early
		// under it makes some of its requests fail.
		app.server.keepAliveTimeout = 1;
	});
	app.addHook("onClose", async () => {
		await htmlPool.close();
	});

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
		extractors: createDefaultRegistry(htmlPool),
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
	// The integration guide for agents and people. It holds no secrets — only the four settings and
	// the version reach the text, never keys, tenant names or addresses — so it has no switch and
	// is always served, whatever ENABLE_API_DOCS says: whoever does not want it public blocks the
	// path in the proxy.
	await app.register(llmsRoutes, {
		rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
		maxUploadMb: config.MAX_UPLOAD_MB,
		chunkMaxChars: config.CHUNK_MAX_CHARS,
		chunkOverlapChars: config.CHUNK_OVERLAP_CHARS,
		version: VERSION,
	});
	await app.register(
		async (v1) => {
			// The onRoute hook and four onRequest hooks in this order, added to the whole scope
			// so that a route registered here cannot be left without them: the declaration
			// check at boot, then identify -> rate limit -> require -> access. All of them run
			// before the body is read, so a refusal costs no parsing.
			v1.decorateRequest("tenantGrant", null);
			v1.decorateRequest("keyAccess", null);
			v1.decorateRequest("rateLimitId", "invalid");
			v1.addHook("onRoute", createAccessDeclarationHook());
			v1.addHook("onRequest", createIdentifyHook(config.API_KEYS, storedKeys));
			if (config.RATE_LIMIT_PER_MINUTE !== 0) {
				await v1.register(rateLimit, rateLimitOptions(config.RATE_LIMIT_PER_MINUTE));
				v1.addHook("onRequest", v1.rateLimit());
			}
			v1.addHook("onRequest", createRequireHook());
			v1.addHook("onRequest", createAccessHook());
			await v1.register(documentRoutes, { ingestion, store });
			await v1.register(retrieveRoutes, { retrieval });
		},
		{ prefix: "/v1" },
	);

	// The panel exists only when enabled. loadConfig already refuses a missing or weak
	// ADMIN_KEY when it is on, so the check below only narrows the type. The services are the
	// same instances /v1 uses, so its lock covers the panel's writes too.
	if (config.ENABLE_ADMIN && config.ADMIN_KEY !== undefined) {
		// The tenants the panel lists: the ones named in API_KEYS plus the ones of the stored
		// keys, unique. Evaluated per request, after a refresh, so a new key shows without a
		// restart. "*" opens every tenant and is not a name; a tenant reached only through "*"
		// is not listed, but opens by name.
		const tenantNames = async (): Promise<string[]> => {
			await storedKeys?.refresh();
			const names = [
				...config.API_KEYS.flatMap(({ tenants }) => (tenants === "*" ? [] : [...tenants])),
				...(storedKeys?.keys.flatMap(({ tenants }) => tenants) ?? []),
			];
			return [...new Set(names)];
		};
		// The keys the panel lists: the entries of API_KEYS without the keys themselves, and the
		// stored keys as a view with no key and no hash. The stored keys are evaluated per
		// request, after a refresh, so a new key shows without a restart; a file that cannot be
		// read keeps the last good keys, as the tenant list does.
		const envKeyGrants: ApiKeyGrant[] = config.API_KEYS.map(({ tenants, access }) => ({
			tenants,
			access,
		}));
		const storedKeyViews = async (): Promise<KeyRecordView[]> => {
			await storedKeys?.refresh();
			return (storedKeys?.keys ?? []).map(keyRecordView);
		};
		await app.register(adminRoutes, {
			prefix: "/admin/api",
			sessions: new AdminSessions(config.ADMIN_KEY),
			ingestion,
			retrieval,
			store,
			tenantNames,
			envKeyGrants,
			storedKeyViews,
			limits: {
				maxUploadMb: config.MAX_UPLOAD_MB,
				rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
			},
		});
		// The pages of the panel, from the built files. The folder is read once at the start;
		// when it is missing the service still starts, and /admin answers 503.
		await app.register(adminPagesRoutes, { prefix: "/admin", panelDir });
	}

	// No key in either place: the service starts, and every /v1 call gets the usual 401. One
	// warning, at the boot, says how to create one.
	if (config.API_KEYS.length === 0 && (storedKeys?.keys.length ?? 0) === 0) {
		app.log.warn(
			"No API key is set: every /v1 call is answered with 401. Create one with `fullrag keys create`.",
		);
	}
	// API_KEYS is deprecated: the keys of the file are the way going forward, and
	// `fullrag keys migrate` moves the keys in. One warning at the boot, with the number of
	// entries at most — never a key, a tenant or a name.
	if (config.API_KEYS.length > 0) {
		const entries = config.API_KEYS.length;
		app.log.warn(
			`API_KEYS is deprecated and will be removed in a future version: ${entries} ${entries === 1 ? "entry" : "entries"} set. Move the keys with \`fullrag keys migrate\`.`,
		);
	}
	return app;
}
