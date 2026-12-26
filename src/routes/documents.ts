import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { authorizeTenant } from "../middlewares/auth.js";
import type { IngestionService } from "../services/ingestion.js";
import type { VectorStore } from "../services/vector-store.js";
import { BODY_HELP, CONSUMES, readMultipart, toInput } from "./multipart.js";
import {
	deleteResponse,
	documentBody,
	documentParams,
	documentResponse,
	errors,
	listQuery,
	listResponse,
	tenantQuery,
} from "./schemas.js";

export const documentRoutes: FastifyPluginAsyncZod<{
	ingestion: IngestionService;
	store: VectorStore;
}> = async (app, { ingestion, store }) => {
	app.decorateRequest("upload", null);

	app.post(
		"/documents",
		{
			config: { access: "write" },
			preValidation: readMultipart,
			schema: {
				tags: ["documents"],
				summary: "Index a document",
				description: BODY_HELP,
				consumes: CONSUMES,
				body: documentBody,
				response: {
					201: documentResponse,
					...errors(400, 401, 403, 413, 415, 422, 429, 502, 503),
				},
			},
		},
		async (request, reply) => {
			const tenant = authorizeTenant(request, request.body.tenant_id);
			const document = await ingestion.create(tenant, toInput(request), request.body);
			return reply.status(201).send(document);
		},
	);

	app.put(
		"/documents/:doc_id",
		{
			config: { access: "write" },
			preValidation: readMultipart,
			schema: {
				tags: ["documents"],
				summary: "Replace a document",
				description: `${BODY_HELP} The id is kept and the content is indexed again.`,
				consumes: CONSUMES,
				params: documentParams,
				body: documentBody,
				response: {
					200: documentResponse,
					...errors(400, 401, 403, 404, 413, 415, 422, 429, 502, 503),
				},
			},
		},
		async (request) => {
			const tenant = authorizeTenant(request, request.body.tenant_id);
			return ingestion.update(tenant, request.params.doc_id, toInput(request), request.body);
		},
	);

	app.get(
		"/documents",
		{
			config: { access: "read" },
			schema: {
				tags: ["documents"],
				summary: "List the documents of a tenant",
				querystring: listQuery,
				response: { 200: listResponse, ...errors(400, 401, 403, 429, 503) },
			},
		},
		async (request) => {
			const tenant = authorizeTenant(request, request.query.tenant_id);
			const { documents, nextCursor } = await store.listDocuments(tenant, request.query);
			return { documents, next_cursor: nextCursor };
		},
	);

	app.delete(
		"/documents/:doc_id",
		{
			config: { access: "write" },
			schema: {
				tags: ["documents"],
				summary: "Delete a document and all its chunks",
				params: documentParams,
				querystring: tenantQuery,
				response: { 200: deleteResponse, ...errors(400, 401, 403, 404, 429, 503) },
			},
		},
		async (request) => {
			const tenant = authorizeTenant(request, request.query.tenant_id);
			await ingestion.delete(tenant, request.params.doc_id);
			return { doc_id: request.params.doc_id, deleted: true as const };
		},
	);
};
