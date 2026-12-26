import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * The values the guide may use, and nothing else. Only these four settings and the version are
 * passed here, so keys, tenant names and internal addresses cannot reach the text by mistake: they
 * are never given to this module, so they cannot leak into it.
 */
export interface GuideValues {
	rateLimitPerMinute: number;
	maxUploadMb: number;
	chunkMaxChars: number;
	chunkOverlapChars: number;
	version: string;
}

/** Builds the Markdown guide. Pure: the same values always give the same text. */
export function buildGuide(values: GuideValues): string {
	const { rateLimitPerMinute, maxUploadMb, chunkMaxChars, chunkOverlapChars, version } = values;
	// A limit of 0 means the limit is off, so the guide must say there is none, not "0 per minute".
	const rateLimit =
		rateLimitPerMinute === 0
			? "There is no rate limit."
			: `Each key may make ${rateLimitPerMinute} requests per minute.`;

	return `# Full RAG integration guide

> Full RAG is a self-hosted, multi-tenant RAG microservice. Your application sends documents as text,
> files or URLs and asks questions; the service returns the passages that answer them, together with
> their origin, ready to be cited by your own model or agent. It does not generate text. This guide
> is enough to integrate an application with the \`/v1\` API without reading anything else.

Every path below is relative to the address this file came from: with the service at
\`https://your-host\` you would call \`https://your-host/v1/documents\`. The service adds no base path.

## Authentication

Every \`/v1\` route needs the header \`x-api-key\` carrying your key. The key and the tenant id come from
whoever runs the service. A key reaches only the tenants it was granted: asking for a tenant it does
not own gives \`403\`, and a missing or unknown key gives \`401\`. A key may be read-only: it may then
search and list, but adding, replacing or deleting gives \`403\` with the code \`read_only_key\`, before
the body is read. For an application that only searches, ask for a read-only key: a key leaked from
it cannot change the knowledge base. Inside a tenant there is no further filter, no collection,
project or tag. ${rateLimit} The key is a secret: send it only from your
application's server, never from a browser or a mobile app, where anyone can read it.

## Field formats

- \`tenant_id\`: 1 to 64 characters — letters, digits, \`_\` and \`-\`, starting with a letter or digit.
- \`doc_id\` and \`cursor\`: UUIDs. The service generates the \`doc_id\`; you cannot choose it. An id
  that is not a UUID gives \`400\`; a \`doc_id\` that is a UUID but unknown gives \`404\`.
- \`url\`: http or https, without credentials, and a public address by default; otherwise \`400\` or
  \`422\`.
- \`file\`: PDF, TXT, Markdown or HTML; anything else gives \`415\`.
- \`top_k\` is a JSON integer and \`score_threshold\` a JSON number, not strings.
- The minimum and maximum of the text fields are counted in characters.

## Indexing a document

### POST /v1/documents

Indexes a document. Send exactly one of \`content\`, \`url\` or a \`file\`; any other combination, and
any unknown field, gives \`400\`. A \`file\` travels as \`multipart/form-data\` in the field \`file\`,
with the other fields as form fields; \`content\` and \`url\` travel as JSON.

| field | in | required | min | max | default |
| --- | --- | --- | --- | --- | --- |
| tenant_id | body | yes | — | — | — |
| title | body | no | 1 | 500 | — |
| source | body | no | 1 | 2000 | — |
| content | body | no | 1 | — | — |
| url | body | no | — | — | — |
| file | file | no | — | — | — |

Without \`title\`, the page title, file name or URL is used; a \`content\` document without \`title\`
becomes \`Untitled\`. Without \`source\`, the file name or URL, or \`inline\` for \`content\`.
The upload limit applies to a file, a fetched page, a JSON body and a form field alike:
over ${maxUploadMb} MB gives \`413\`; a form field over it is refused, never cut and indexed. Request:

\`\`\`json
{ "tenant_id": "my-app", "title": "Fees", "source": "manual-2026",
  "content": "The withdrawal abroad costs BRL 25.00." }
\`\`\`

Answer, \`201\`:

\`\`\`json
{ "doc_id": "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a", "tenant_id": "my-app", "title": "Fees",
  "source": "manual-2026", "chunk_count": 1, "created_at": "2026-12-22T12:00:00.000Z",
  "updated_at": "2026-12-22T12:00:00.000Z" }
\`\`\`

The document can be searched as soon as this answer arrives.

### PUT /v1/documents/:doc_id

Replaces a document and keeps its \`doc_id\`. The body is the same as \`POST\`, plus the \`doc_id\` in the
path; the content is always replaced as a whole. A \`doc_id\` that does not exist in this tenant gives
\`404\`. Answer, \`200\`, with the shape shown above. An omitted \`title\` or \`source\` keeps the
current value with \`content\`; with \`url\` or \`file\` they are taken from the new page or file
instead, so an omitted \`source\` becomes the URL or the file name. Send your own \`source\` every
time if it must stay the one you chose.

| field | in | required | min | max | default |
| --- | --- | --- | --- | --- | --- |
| doc_id | path | yes | — | — | — |
| tenant_id | body | yes | — | — | — |
| title | body | no | 1 | 500 | — |
| source | body | no | 1 | 2000 | — |
| content | body | no | 1 | — | — |
| url | body | no | — | — | — |
| file | file | no | — | — | — |

### GET /v1/documents

Lists the documents of a tenant.

| field | in | required | min | max | default |
| --- | --- | --- | --- | --- | --- |
| tenant_id | query | yes | — | — | — |
| limit | query | no | 1 | 100 | 50 |
| cursor | query | no | — | — | — |

Answer, \`200\`: \`{ "documents": [ ... ], "next_cursor": null }\`. Each document has the fields of the
\`POST\` answer. \`next_cursor\` is the \`cursor\` of the next page, or \`null\` at the end.

### DELETE /v1/documents/:doc_id

Deletes a document and all its chunks.

| field | in | required | min | max | default |
| --- | --- | --- | --- | --- | --- |
| doc_id | path | yes | — | — | — |
| tenant_id | query | yes | — | — | — |

Answer, \`200\`: \`{ "doc_id": "...", "deleted": true }\`. A \`doc_id\` of another tenant gives \`404\`.

## Asking a question

### POST /v1/retrieve

Finds the chunks that best match a question.

| field | in | required | min | max | default |
| --- | --- | --- | --- | --- | --- |
| tenant_id | body | yes | — | — | — |
| query | body | yes | 1 | 4000 | — |
| top_k | body | no | 1 | 50 | 5 |
| score_threshold | body | no | -1 | 1 | 0.5 |

Request:

\`\`\`json
{ "tenant_id": "my-app", "query": "how much does a withdrawal abroad cost?" }
\`\`\`

Answer, \`200\`, best score first:

\`\`\`json
{ "results": [ { "text": "The withdrawal abroad costs BRL 25.00.", "score": 0.71,
    "doc_id": "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a", "title": "Fees", "source": "manual-2026",
    "chunk_index": 0 } ] }
\`\`\`

\`results: []\` means nothing reached \`score_threshold\`. Do not invent an answer: say the knowledge
base does not have it, or try a lower threshold. \`score\` is a similarity whose range depends on the
embedding model, so test your threshold with real questions of your own.

## Keeping documents in sync

\`POST /v1/documents\` always creates a new document, so sending the same content again duplicates it.
Keep the \`doc_id\` you get back and use \`PUT /v1/documents/:doc_id\` to replace the whole content. A
stable \`source\` value helps you find a lost \`doc_id\` in the list.

## Chunking

Chunking is automatic; no field takes ready-made chunks. This service splits each document into
chunks of up to ${chunkMaxChars} characters, with up to ${chunkOverlapChars} characters of overlap.

## Errors and retries

Errors have the shape \`{ "error": { "code": "...", "message": "..." } }\`.

- \`429\` (\`rate_limited\`) and \`503\` (\`extractor_busy\`): wait the seconds of the \`retry-after\`
  header, then try again.
- Other \`502\` and \`503\` may be tried again, except \`embedding_provider_mismatch\`, which is a wrong
  setting and will not fix itself.

## Your client

Set a timeout on your HTTP client and keep working when a search fails: a failed search must not
bring your application down. Use a longer timeout for indexing than for searching: indexing
extracts and embeds the whole document. After a timeout on a POST the document may have been
indexed all the same: look for its \`source\` in \`GET /v1/documents\` before repeating it, or the
retry makes a duplicate.

## Full reference

The complete reference for this version is at
\`https://raw.githubusercontent.com/wpdas/full-rag/v${version}/docs/API_REFERENCE.md\`.
`;
}

export const llmsRoutes: FastifyPluginAsyncZod<GuideValues> = async (app, values) => {
	// Built once when the app starts and served as the same string: nothing from the request goes
	// into it, so the Host header is never used and no request data can reach the text.
	const guide = buildGuide(values);
	app.get("/llms.txt", { schema: { hide: true } }, async (_request, reply) => {
		return reply.header("content-type", "text/plain; charset=utf-8").send(guide);
	});
};
