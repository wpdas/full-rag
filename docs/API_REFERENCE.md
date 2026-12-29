# API reference

Base URL: `http://localhost:3333`. The interactive version is at `/docs`, the OpenAPI document at
`/docs/json`, and a short integration guide at `/llms.txt`.

## Authentication

Every `/v1` route needs the `x-api-key` header. Keys are kept as hashes in the keys file
(`KEYS_FILE`, `data/keys.json` by default), which the service rereads without a restart:
`fullrag keys create` makes them, and `fullrag keys migrate` moves the keys of `API_KEYS` — the
deprecated setting, which still works and will be removed in a future version — into it. A key may
be read-only — `key:tenants:read` in `API_KEYS`, or `access: "read"` in the keys file — it may then
search and list, and adding, replacing or deleting gives 403 `read_only_key`, before the body is
read. An unknown key gets 401; a known key asking for another tenant gets 403.

## Rate limit

Each key has `RATE_LIMIT_PER_MINUTE` requests per minute (default 300; 0 turns it off). The limit is per
key, not per IP. A response with 429 has a `retry-after` header (seconds until the next window) and
`x-ratelimit-*` headers. Calls with a missing or unknown key share one separate counter: they get 401
until it is used up, then 429. The counter is in memory and resets on restart.

Every `/v1` answer that passes through the limit, not only a 429, has the headers
`x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`; only a 429 has `retry-after`.

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `POST /v1/documents` | Index a document |
| `PUT /v1/documents/:doc_id` | Replace a document, keeping its id |
| `GET /v1/documents?tenant_id=` | List documents |
| `DELETE /v1/documents/:doc_id?tenant_id=` | Delete a document |
| `POST /v1/retrieve` | Find passages for a question |
| `GET /health` | Is the process up? No key needed |
| `GET /ready` | Is Qdrant reachable? No key needed; 503 if not |
| `GET /llms.txt` | A short integration guide, as plain text. No key needed |

`GET /llms.txt` serves a short, exact Markdown guide — enough to integrate an application with `/v1`
— as `text/plain; charset=utf-8`. It needs no key, is hidden from the OpenAPI document, and is built
from only the rate limit, the upload size, the chunk sizes and the version. It is always served,
whatever `ENABLE_API_DOCS` says: the guide holds no secrets, so it has no switch. It is safe to
publish through a proxy or tunnel; `/admin` never is.

### `POST /v1/documents`

```ts
z.strictObject({
	tenant_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
	title: z.string().trim().min(1).max(500).optional(),
	source: z.string().trim().min(1).max(2000).optional(),
	content: z.string().min(1).optional(),
	url: z.url({ protocol: /^https?$/ }).optional(),
});
```

Send **exactly one** of `content`, `url` or a file. A file goes as `multipart/form-data` in the field
`file`, with the other fields as form fields. Limit: `MAX_UPLOAD_MB`, 20 MB by default, counted in
bytes and applied to the file, the JSON body and every form field alike: a form field over it is
refused, never cut and indexed.

Without `title`, the page title, file name or URL is used, cut to the same 500 characters when it
is longer. Without `source`, the file name or URL, or `inline` for `content`.

Answer, `201`:

```json
{
	"doc_id": "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a",
	"tenant_id": "app-financeiro",
	"title": "Tarifas",
	"source": "manual-2026",
	"chunk_count": 1,
	"created_at": "2026-12-22T12:00:00.000Z",
	"updated_at": "2026-12-22T12:00:00.000Z"
}
```

The document can be searched as soon as the answer arrives.

### `PUT /v1/documents/:doc_id`

Same body and answer, with status `200`. The content is always replaced as a whole. `title` and `source`
that are neither sent nor found in the new file or page keep their values. If it fails, the previous
version stays.

### `GET /v1/documents`

| Parameter | Default | |
| --- | --- | --- |
| `tenant_id` | required | |
| `limit` | 50 | 1 to 100 |
| `cursor` | | `next_cursor` of the previous page |

```json
{ "documents": [{ "doc_id": "...", "title": "...", "chunk_count": 1 }], "next_cursor": null }
```

Each document has the same fields as in the answer of `POST`. The order is stable but arbitrary. `null`
means there are no more pages.

### `DELETE /v1/documents/:doc_id`

Answer, `200`: `{ "doc_id": "...", "deleted": true }`.

### `POST /v1/retrieve`

```ts
z.strictObject({
	tenant_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
	query: z.string().trim().min(1).max(4000),
	top_k: z.number().int().min(1).max(50).default(5),
	score_threshold: z.number().min(-1).max(1).default(0.5),
});
```

Answer, `200`, best score first:

```json
{
	"results": [
		{
			"text": "O saque internacional custa R$ 25,00.",
			"score": 0.71,
			"doc_id": "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a",
			"title": "Tarifas",
			"source": "manual-2026",
			"chunk_index": 0
		}
	]
}
```

`score` is the cosine similarity; its usual range depends on the model. An empty list means that nothing
reached `score_threshold`: say that the answer is not in the knowledge base, or try a lower threshold.

## Admin panel API

The panel lives at `/admin/api` and exists only when `ENABLE_ADMIN=true`. Its pages live at `/admin`:
built files, not an API, and none of their routes is in the OpenAPI document. The API itself is
**not a public API**: it may change without notice, and none of its routes are in the OpenAPI
document. It manages the documents of any tenant with a session, in place of the API keys of `/v1`:
the `x-api-key` header opens nothing here, and a session opens nothing on `/v1`.

Login exchanges the `ADMIN_KEY` for the session cookie:

| Method and path | Purpose |
| --- | --- |
| `POST /admin/api/session` | Body `{ "key": "..." }`; `204` with the cookie, `401` for a wrong key |
| `GET /admin/api/session` | Is the session valid? `204` yes, `401` no |
| `DELETE /admin/api/session` | Logout, `204` |

The cookie is host-only, `Path=/admin`, `HttpOnly`, `SameSite=Strict`, for 8 hours, and `Secure` when
the panel is opened over https. More than 10 failed logins in a minute give `429` with `retry-after`.
Every route needs the cookie, or `401`, the login `POST /session` alone excepted: `GET` and
`DELETE /session` need it too. State-changing calls also need an `Origin` that matches the host the
service was reached on, and a `sec-fetch-site` that, when a browser sends it, says `same-origin`; any
other is refused with `403` `origin_not_allowed`.

| Method and path | Purpose |
| --- | --- |
| `GET /admin/api/tenants` | The tenants the service knows, from `API_KEYS` and the keys file, sorted, with their document count |
| `GET /admin/api/keys` | The API keys, the entries of `API_KEYS` and the keys of the file, without the keys themselves |
| `GET /admin/api/limits` | The upload limit and the rate limit of the running configuration, and nothing else of it |
| `GET /admin/api/documents?tenant_id=` | List the documents of a tenant, as `GET /v1/documents` |
| `GET /admin/api/documents/:doc_id/chunks?tenant_id=` | The chunks of the newest revision, in pages |
| `POST /admin/api/documents` | Index a document, as `POST /v1/documents` |
| `PUT /admin/api/documents/:doc_id` | Replace a document, as `PUT /v1/documents/:doc_id` |
| `DELETE /admin/api/documents/:doc_id?tenant_id=` | Delete a document, as in `/v1` |
| `POST /admin/api/search` | Search as `POST /v1/retrieve`, with its limits and defaults |

Every call carries one tenant, in the `tenant_id` query or body field; the tenants list, the keys
list and the limits alone excepted, for they are about the service and not about one tenant. A
`doc_id` of another tenant gives `404`, as in `/v1`. Add, replace and delete accept the same
bodies, files and error codes as their `/v1` counterparts.

### `GET /admin/api/documents/:doc_id/chunks`

| Parameter | Default | |
| --- | --- | --- |
| `tenant_id` | required | |
| `from` | 0 | the first `chunk_index` of the page |
| `limit` | 20 | 1 to 100 |

```json
{
	"document": {
		"doc_id": "0b9f4c1e-5a57-4a3e-9a0e-3f0f5d1c2b7a",
		"tenant_id": "app-financeiro",
		"title": "Tarifas",
		"source": "manual-2026",
		"chunk_count": 3,
		"created_at": "2026-12-22T12:00:00.000Z",
		"updated_at": "2026-12-22T12:00:00.000Z",
		"revision": "7c1a..."
	},
	"chunks": [{ "chunk_index": 0, "text": "..." }],
	"next_from": null
}
```

`document` has the fields of the answer of `POST /v1/documents` plus the `revision` the chunks come
from, always the newest one. `next_from` is the `from` of the next page, and `null` at the end.

### `GET /admin/api/keys`

Every key without the key itself: the entries of `API_KEYS`, named `.env entry <n>` as
`fullrag keys list` names them, first, and the keys of the file after, in the order of the file.

```json
{
	"keys": [
		{
			"name": ".env entry 1",
			"tenants": ["app-financeiro"],
			"access": "write",
			"origin": "env",
			"rotating": false,
			"created_at": null
		},
		{
			"name": "app-help-index",
			"tenants": ["app-help"],
			"access": "write",
			"origin": "file",
			"rotating": false,
			"created_at": "2026-12-29T12:00:00.000Z"
		}
	]
}
```

`tenants` is the list of the ids, or `"*"` for a key of every tenant. `created_at` is the date of
the key, or `null` for an entry of `API_KEYS`, which has none. `rotating` is true while a rotation
is pending. The list is evaluated per request, so a new key shows without a restart. A keys file
that cannot be read — or that is invalid — answers `200` with the last good keys, as the tenants
list does; a missing file means no stored keys, and the answer holds only the entries of
`API_KEYS`.

### `GET /admin/api/limits`

The two limits of the running configuration the panel may name, and nothing else of it:

```json
{ "max_upload_mb": 20, "rate_limit_per_minute": 300 }
```

`max_upload_mb` is the upload limit (`MAX_UPLOAD_MB`), and may be a fraction.
`rate_limit_per_minute` is the rate limit (`RATE_LIMIT_PER_MINUTE`): `0` means that the limit is
off in this service.

## Errors

```json
{ "error": { "code": "validation_error", "message": "...", "details": [] } }
```

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `validation_error` | A field is missing or invalid; `details` says which when known |
| 400 | `bad_request` | The body could not be read, for example malformed JSON |
| 401 | `unauthorized` | Missing or unknown key, or a missing or expired panel session |
| 403 | `tenant_forbidden` | The key has no access to the tenant |
| 403 | `read_only_key` | A read-only key tried to add, replace or delete |
| 403 | `origin_not_allowed` | Panel only: the Origin of a state-changing call is not the host |
| 404 | `document_not_found` | No such document **in this tenant** |
| 404 | `route_not_found` | No such route |
| 413 | `payload_too_large` | The body, file, page or form field is over the limit |
| 415 | `unsupported_media_type` | No extractor for this format |
| 422 | `no_text_found` | Nothing to index, for example a scanned PDF |
| 422 | `extraction_failed` | The file is corrupted or protected |
| 422 | `document_too_complex` | The HTML is too large or too deeply nested to be read |
| 422 | `url_not_allowed` | Not http(s), with credentials, or not a public address |
| 422 | `url_fetch_failed` | The URL failed or took too long |
| 429 | `rate_limited` | Too many requests; see `retry-after` header |
| 502 | `embedding_provider_error` | The embedding server failed or is unreachable |
| 502 | `embedding_provider_mismatch` | It returned vectors of another size or number |
| 503 | `extractor_busy` | Every HTML reader is busy and the line is full; see `retry-after` header |
| 503 | `vector_store_unavailable` | Qdrant failed or is unreachable |
| 503 | `panel_not_built` | The admin panel is not built; run `pnpm build` |
| 500 | `internal_error` | Unexpected; see the logs |

502 and 503 may be tried again, except `embedding_provider_mismatch`, which is a wrong setting, and
`panel_not_built`, which needs a build. `extractor_busy` means the HTML readers were all busy and
the line of waiting documents was full, or the service is stopping: it may be tried again after the seconds in `retry-after`.
A 429 may be tried again after the seconds in `retry-after`; scripts that send or delete many
documents should expect it.

## Example: an agent looking after a knowledge base

Needs `curl` and `jq`, and a key with access to `app-financeiro`.

```bash
export API=http://localhost:3333 TENANT=app-financeiro
export API_KEY=<your key>
rag() { curl -sS -H "x-api-key: $API_KEY" "$@"; }
json() { rag -H 'content-type: application/json' "$@"; }
```

**1. See what is already there**, to avoid duplicates:

```bash
rag "$API/v1/documents?tenant_id=$TENANT" | jq
```

**2. Add a text** and keep its id:

```bash
DOC_ID=$(json "$API/v1/documents" -d '{
  "tenant_id": "app-financeiro",
  "title": "Tarifas do cartão",
  "source": "manual-2026",
  "content": "O saque internacional custa R$ 25,00 por operação.\n\nA anuidade é gratuita para gastos acima de R$ 1.000,00 por mês."
}' | jq -r .doc_id)
```

**3. Add a file and a page:**

```bash
printf '# Contestação\n\nUma compra pode ser contestada em até 90 dias pelo aplicativo.\n' > contestacao.md
rag "$API/v1/documents" -F "tenant_id=$TENANT" -F "file=@contestacao.md" | jq
json "$API/v1/documents" -d '{"tenant_id":"app-financeiro","url":"https://example.com"}' | jq
```

**4. Ask a question:**

```bash
json "$API/v1/retrieve" -d '{
  "tenant_id": "app-financeiro",
  "query": "quanto pago para sacar dinheiro fora do Brasil?",
  "top_k": 3
}' | jq
```

**5. Correct the document** when the fee changes:

```bash
json -X PUT "$API/v1/documents/$DOC_ID" -d '{
  "tenant_id": "app-financeiro",
  "content": "O saque internacional custa R$ 30,00 por operação a partir de janeiro."
}' | jq
```

**6. Remove it** when it no longer applies:

```bash
rag -X DELETE "$API/v1/documents/$DOC_ID?tenant_id=$TENANT" | jq
```
