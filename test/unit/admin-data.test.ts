import multipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import {
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDefaultRegistry } from "../../src/extractors/registry.js";
import { AdminSessions } from "../../src/middlewares/admin-session.js";
import { registerErrorHandler } from "../../src/middlewares/error-handler.js";
import { adminRoutes } from "../../src/routes/admin.js";
import { IngestionService } from "../../src/services/ingestion.js";
import { RetrievalService } from "../../src/services/retrieval.js";
import type { VectorStore } from "../../src/services/vector-store.js";
import { FakeEmbeddingProvider } from "../helpers/fixtures.js";

const KEYS = {
	a: "fake-key-aaaaaaaa-0001",
	b: "fake-key-bbbbbbbb-0002",
	star: "fake-key-ssssssss-0003",
};
const ADMIN_KEY = "fake-admin-key-zzzzzzzz-0001";
const HOST = "admin.test";
const DOC_ID = "11111111-2222-3333-4444-555555555555";

const env = {
	API_KEYS: `${KEYS.a}:tenant-a,${KEYS.b}:tenant-b,${KEYS.star}:*`,
	EMBEDDING_BASE_URL: "http://unused.test",
	LOG_LEVEL: "silent",
	ENABLE_ADMIN: "true",
	ADMIN_KEY,
};

/** A store that counts every read: the panel's routes must not reach it without a session. */
function countingStore() {
	const calls: string[] = [];
	const store = {
		listDocuments: async () => {
			calls.push("listDocuments");
			return { documents: [], nextCursor: null };
		},
		search: async () => {
			calls.push("search");
			return [];
		},
		countDocuments: async () => {
			calls.push("countDocuments");
			return 0;
		},
		listChunks: async () => {
			calls.push("listChunks");
			return [];
		},
		findRevisions: async () => {
			calls.push("findRevisions");
			return [];
		},
		insertChunks: async () => {
			calls.push("insertChunks");
		},
		isReady: async () => true,
	};
	return { store: store as unknown as VectorStore, calls };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.close();
});

/** The headers of a request that a same-origin browser page would send. */
function headers(options: { origin?: string | null; cookie?: string; apiKey?: string } = {}) {
	const result: Record<string, string> = { host: HOST };
	const origin = options.origin === undefined ? `http://${HOST}` : options.origin;
	if (origin !== null) result.origin = origin;
	if (options.cookie !== undefined) result.cookie = options.cookie;
	if (options.apiKey !== undefined) result["x-api-key"] = options.apiKey;
	return result;
}

/**
 * The panel wired the way src/app.ts wires it: the same prefix, the same options. The collection
 * hook must be added before the registration, because every route is added while it loads.
 */
async function buildPanel() {
	const config = loadConfig(env);
	const { store, calls } = countingStore();
	const embeddings = new FakeEmbeddingProvider();
	const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);
	registerErrorHandler(app);
	await app.register(multipart, { limits: { fileSize: 1024 * 1024, files: 1 } });

	const registered: { method: string; url: string }[] = [];
	app.addHook("onRoute", (routeOptions) => {
		if (routeOptions.url.startsWith("/admin/api")) {
			registered.push({ method: String(routeOptions.method), url: routeOptions.url });
		}
	});

	const ingestion = new IngestionService({
		store,
		embeddings,
		extractors: createDefaultRegistry(),
		fetchUrl: async () => {
			throw new Error("the test never fetches a URL");
		},
		chunking: { maxChars: config.CHUNK_MAX_CHARS, overlapChars: config.CHUNK_OVERLAP_CHARS },
	});
	const tenantNames = [
		...new Set(config.API_KEYS.flatMap(({ tenants }) => (tenants === "*" ? [] : [...tenants]))),
	];
	await app.register(adminRoutes, {
		prefix: "/admin/api",
		sessions: new AdminSessions(config.ADMIN_KEY ?? ""),
		ingestion,
		retrieval: new RetrievalService({ store, embeddings }),
		store,
		tenantNames,
	});
	apps.push(app);
	return { app, registered, calls, embeddings };
}

describe("admin data routes", () => {
	it("collects every panel route and asks for a session on all but the login", async () => {
		const { app, registered, calls, embeddings } = await buildPanel();

		// The list must not be empty, or every check below would pass on nothing.
		expect(registered.length).toBeGreaterThan(0);
		const urls = new Set(registered.map(({ url }) => url));
		for (const path of [
			"/admin/api/tenants",
			"/admin/api/documents",
			"/admin/api/documents/:doc_id/chunks",
			"/admin/api/search",
		]) {
			expect(urls.has(path), path).toBe(true);
		}

		for (const { method, url } of registered) {
			// Logging in is how one gets a session: the only route that answers without one.
			if (method === "POST" && url === "/admin/api/session") continue;
			const path = url.replace(":doc_id", DOC_ID);
			const where = `${method} ${url}`;
			// Without a session: 401, with any API key the `*` one included.
			for (const options of [{}, { apiKey: KEYS.a }, { apiKey: KEYS.b }, { apiKey: KEYS.star }]) {
				const response = await app.inject({
					method,
					url: path,
					headers: headers(options),
				});
				expect(response.statusCode, `${where} ${JSON.stringify(options)}`).toBe(401);
				if (method !== "HEAD") {
					expect(response.json(), where).toEqual({
						error: { code: "unauthorized", message: "Sign in to the admin panel." },
					});
				}
			}
			// A state-changing request without a valid Origin is refused before the session.
			if (method !== "GET" && method !== "HEAD") {
				const refused = await app.inject({
					method,
					url: path,
					headers: headers({ origin: null }),
				});
				expect(refused.statusCode, `${where} without Origin`).toBe(403);
				expect(refused.json(), where).toEqual({
					error: {
						code: "origin_not_allowed",
						message: "Only requests from the same origin as the service are allowed.",
					},
				});
			}
		}
		// Nothing was read, written or embedded: every answer above came from the hooks.
		expect(calls).toEqual([]);
		expect(embeddings.calls).toBe(0);
	});

	it("registers the panel under /admin/api through buildApp", async () => {
		const app = await buildApp({
			config: loadConfig(env),
			store: countingStore().store,
			embeddings: new FakeEmbeddingProvider(),
		});
		apps.push(app);
		const response = await app.inject({
			method: "GET",
			url: "/admin/api/tenants",
			headers: headers(),
		});
		expect(response.statusCode).toBe(401);
	});
});
