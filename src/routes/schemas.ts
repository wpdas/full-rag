import { z } from "zod";
import { TENANT_ID_PATTERN } from "../utils/tenant.js";
import { TITLE_MAX_CHARS } from "../utils/title.js";

export const tenantId = z.string().regex(TENANT_ID_PATTERN).meta({
	description: "Application that owns the knowledge base.",
	example: "app-financeiro",
});

const title = z.string().trim().min(1).max(TITLE_MAX_CHARS);
const source = z.string().trim().min(1).max(2000);

/** Body of POST and PUT. In a multipart request the same fields come as form fields. */
export const documentBody = z.strictObject({
	tenant_id: tenantId,
	title: title.optional().meta({ description: "Defaults to the page title, file name or URL." }),
	source: source.optional().meta({ description: "Where it came from, for citations." }),
	content: z.string().min(1).optional().meta({ description: "Plain text or Markdown." }),
	url: z
		.url({ protocol: /^https?$/ })
		.optional()
		.meta({ description: "Page or file to fetch." }),
});

export const documentParams = z.object({ doc_id: z.uuid() });
export const tenantQuery = z.object({ tenant_id: tenantId });
export const listQuery = tenantQuery.extend({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.uuid().optional().meta({ description: "`next_cursor` of the previous page." }),
});

export const retrieveBody = z.strictObject({
	tenant_id: tenantId,
	query: z.string().trim().min(1).max(4000),
	top_k: z.number().int().min(1).max(50).default(5),
	score_threshold: z.number().min(-1).max(1).default(0.5),
});

export const documentResponse = z.object({
	doc_id: z.string(),
	tenant_id: z.string(),
	title: z.string(),
	source: z.string(),
	chunk_count: z.number(),
	created_at: z.string(),
	updated_at: z.string(),
});

export const listResponse = z.object({
	documents: z.array(documentResponse),
	next_cursor: z.string().nullable(),
});

export const deleteResponse = z.object({ doc_id: z.string(), deleted: z.literal(true) });

export const retrieveResponse = z.object({
	results: z.array(
		z.object({
			text: z.string(),
			score: z.number(),
			doc_id: z.string(),
			title: z.string(),
			source: z.string(),
			chunk_index: z.number(),
		}),
	),
});

const errorResponse = z.object({
	error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

/** Documents the given error statuses of a route. */
export const errors = <S extends number>(...statuses: S[]) =>
	Object.fromEntries(statuses.map((status) => [status, errorResponse])) as Record<
		S,
		typeof errorResponse
	>;
