import type { FastifyRequest, preValidationHookHandler } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { z } from "zod";
import { authorizeTenant } from "../middlewares/auth.js";
import type { DocumentInput, IngestionService } from "../services/ingestion.js";
import type { VectorStore } from "../services/vector-store.js";
import { AppError } from "../utils/errors.js";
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

declare module "fastify" {
	interface FastifyRequest {
		upload: Extract<DocumentInput, { kind: "file" }> | null;
	}
}

const CONSUMES = ["application/json", "multipart/form-data"];
const BODY_HELP =
	"Send exactly one of: `content` or `url` as JSON, or a `file` (PDF, TXT, MD, HTML) as " +
	"multipart/form-data together with the other fields.";

export const documentRoutes: FastifyPluginAsyncZod<{
	ingestion: IngestionService;
	store: VectorStore;
}> = async (app, { ingestion, store }) => {
	app.decorateRequest("upload", null);

	app.post(
		"/documents",
		{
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

/** Turns a multipart request into the same body a JSON one has, plus `request.upload`. */
const readMultipart: preValidationHookHandler = async (request) => {
	if (!request.isMultipart()) return;

	const fields: Record<string, unknown> = {};
	for await (const part of request.parts()) {
		if (part.type === "field") {
			fields[part.fieldname] = part.value;
			continue;
		}
		if (part.fieldname !== "file") {
			throw new AppError(400, "validation_error", 'The file must be in the "file" field.');
		}
		request.upload = {
			kind: "file",
			data: await part.toBuffer(),
			filename: part.filename || "upload",
			mimeType: part.mimetype,
		};
	}
	request.body = fields;
};

function toInput(
	request: Pick<FastifyRequest, "upload"> & { body: z.output<typeof documentBody> },
): DocumentInput {
	const { content, url } = request.body;
	const inputs: DocumentInput[] = [];
	if (request.upload) inputs.push(request.upload);
	if (content !== undefined) inputs.push({ kind: "content", content });
	if (url !== undefined) inputs.push({ kind: "url", url });

	const [input, extra] = inputs;
	if (!input || extra) {
		throw new AppError(400, "validation_error", "Send exactly one of `content`, `url` or `file`.");
	}
	return input;
}
