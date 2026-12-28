import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { authorizeAdminTenant } from "../middlewares/auth.js";
import type { IngestionService } from "../services/ingestion.js";
import type { RetrievalService } from "../services/retrieval.js";
import type { VectorStore } from "../services/vector-store.js";
import { documentNotFound } from "../utils/errors.js";
import { BODY_HELP, CONSUMES, readMultipart, toInput } from "./multipart.js";
import {
	deleteResponse,
	documentBody,
	documentParams,
	documentResponse,
	errors,
	listQuery,
	listResponse,
	retrieveBody,
	retrieveResponse,
	tenantId,
	tenantQuery,
} from "./schemas.js";

/** The page of chunks: `from` is the first `chunk_index`, `limit` the size of the page. */
const chunksQuery = tenantQuery.extend({
	from: z.coerce.number().int().min(0).default(0),
	limit: z.coerce.number().int().min(1).max(100).default(20),
});

const chunksResponse = z.object({
	document: documentResponse.extend({ revision: z.string() }),
	chunks: z.array(z.object({ chunk_index: z.number(), text: z.string() })),
	next_from: z.number().nullable(),
});

const tenantsResponse = z.object({
	tenants: z.array(z.object({ tenant_id: tenantId, document_count: z.number() })),
});

/**
 * The data routes of the panel, registered inside the inner scope of admin.ts, under the session
 * hook. They reuse the services and the schemas of /v1, with one difference: the tenant of every
 * read and write is authorized by `authorizeAdminTenant`, the session of the panel.
 */
export const adminDataRoutes: FastifyPluginAsyncZod<{
	ingestion: IngestionService;
	retrieval: RetrievalService;
	store: VectorStore;
	/** The tenants to list, evaluated per request: the configuration and the stored keys. */
	tenantNames: () => Promise<string[]>;
}> = async (app, { ingestion, retrieval, store, tenantNames }) => {
	app.decorateRequest("upload", null);

	app.get(
		"/tenants",
		{
			schema: {
				summary: "List the tenants the service knows, with their document count",
				response: { 200: tenantsResponse, ...errors(401, 503) },
			},
		},
		async (request) => {
			// The names come from the configuration and the stored keys, not from Qdrant: reading
			// them from the collection would need a query without a tenant, which the collection
			// refuses on purpose. "*" opens every tenant and is not a name. Each count is its own
			// read of one tenant, authorized as such.
			const names = await tenantNames();
			return {
				tenants: await Promise.all(
					names.sort().map(async (name) => ({
						tenant_id: name,
						document_count: await store.countDocuments(authorizeAdminTenant(request, name)),
					})),
				),
			};
		},
	);

	app.get(
		"/documents",
		{
			schema: {
				summary: "List the documents of a tenant",
				querystring: listQuery,
				response: { 200: listResponse, ...errors(400, 401, 503) },
			},
		},
		async (request) => {
			const tenant = authorizeAdminTenant(request, request.query.tenant_id);
			const { documents, nextCursor } = await store.listDocuments(tenant, request.query);
			return { documents, next_cursor: nextCursor };
		},
	);

	app.get(
		"/documents/:doc_id/chunks",
		{
			schema: {
				summary: "List the chunks of the newest revision of a document, in pages",
				params: documentParams,
				querystring: chunksQuery,
				response: { 200: chunksResponse, ...errors(400, 401, 404, 503) },
			},
		},
		async (request) => {
			const { doc_id } = request.params;
			const { tenant_id, from, limit } = request.query;
			const tenant = authorizeAdminTenant(request, tenant_id);
			// The newest revision: an update may leave more than one for a moment, and the
			// chunks of the older ones must not show.
			const read = async () => {
				const [newest] = await store.findRevisions(tenant, doc_id);
				if (newest === undefined) throw documentNotFound(doc_id);
				const chunks = await store.listChunks(tenant, doc_id, newest.revision, { from, limit });
				return { newest, chunks };
			};
			// The revision and its chunks are two reads, so an update in between can leave
			// the page short: the revision read first was replaced before its chunks came.
			// When fewer chunks arrived than the page should hold, read once more; the
			// second answer is the last, and a page still short goes back as it is.
			let { newest, chunks } = await read();
			const expected = Math.min(limit, Math.max(0, newest.chunk_count - from));
			if (chunks.length < expected) ({ newest, chunks } = await read());
			return {
				document: newest,
				chunks: chunks.map(({ chunk_index, text }) => ({ chunk_index, text })),
				next_from: from + limit < newest.chunk_count ? from + limit : null,
			};
		},
	);

	app.post(
		"/documents",
		{
			preValidation: readMultipart,
			schema: {
				summary: "Index a document",
				description: BODY_HELP,
				consumes: CONSUMES,
				body: documentBody,
				response: {
					201: documentResponse,
					...errors(400, 401, 403, 413, 415, 422, 502, 503),
				},
			},
		},
		async (request, reply) => {
			const tenant = authorizeAdminTenant(request, request.body.tenant_id);
			const document = await ingestion.create(tenant, toInput(request), request.body);
			return reply.status(201).send(document);
		},
	);

	app.put(
		"/documents/:doc_id",
		{
			preValidation: readMultipart,
			schema: {
				summary: "Replace a document",
				description: `${BODY_HELP} The id is kept and the content is indexed again.`,
				consumes: CONSUMES,
				params: documentParams,
				body: documentBody,
				response: {
					200: documentResponse,
					...errors(400, 401, 403, 404, 413, 415, 422, 502, 503),
				},
			},
		},
		async (request) => {
			const tenant = authorizeAdminTenant(request, request.body.tenant_id);
			return ingestion.update(tenant, request.params.doc_id, toInput(request), request.body);
		},
	);

	app.delete(
		"/documents/:doc_id",
		{
			schema: {
				summary: "Delete a document and all its chunks",
				params: documentParams,
				querystring: tenantQuery,
				response: { 200: deleteResponse, ...errors(400, 401, 403, 404, 503) },
			},
		},
		async (request) => {
			const tenant = authorizeAdminTenant(request, request.query.tenant_id);
			await ingestion.delete(tenant, request.params.doc_id);
			return { doc_id: request.params.doc_id, deleted: true as const };
		},
	);

	app.post(
		"/search",
		{
			schema: {
				summary: "Find the chunks that best match a question",
				body: retrieveBody,
				response: { 200: retrieveResponse, ...errors(400, 401, 403, 502, 503) },
			},
		},
		async (request) => {
			const { tenant_id, query, top_k, score_threshold } = request.body;
			const tenant = authorizeAdminTenant(request, tenant_id);
			const results = await retrieval.retrieve(tenant, {
				query,
				topK: top_k,
				scoreThreshold: score_threshold,
			});
			return { results };
		},
	);
};
