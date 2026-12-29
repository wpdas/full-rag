# System design

Keep this document in step with the code: any change to the architecture updates it.

## Components

```mermaid
flowchart LR
    client["Client app or<br/>agent harness"]
    operator["Panel operator<br/>(browser)"]
    subgraph api["Fastify API (rag-api)"]
        auth["API key and<br/>tenant check"]
        admin["Admin session<br/>and tenant check"]
        pages["Panel pages<br/>(built files)"]
        ingestion["Ingestion service"]
        retrieval["Retrieval service"]
        extractors["Extractors<br/>PDF, HTML, text"]
        chunker["Chunker"]
        store["Vector store"]
    end
    web["Public web"]
    provider["Embedding provider<br/>(OpenAI-compatible)"]
    qdrant[("Qdrant")]
    keys[("Keys file<br/>(hashes)")]

    keys -.->|"rereads, at most 1/s"| auth
    client -->|"HTTP + x-api-key"| auth
    operator -->|"HTTP + session cookie"| admin
    operator -->|"GET /admin"| pages
    auth --> ingestion
    auth --> retrieval
    auth -->|list| store
    admin --> ingestion
    admin --> retrieval
    admin -->|list and count| store
    ingestion --> extractors
    ingestion -->|"safeFetch"| web
    ingestion --> chunker
    ingestion --> provider
    ingestion --> store
    retrieval --> provider
    retrieval --> store
    store --> qdrant
```

The embedding model runs outside the Compose file, usually on a machine with a GPU, and is reached
through `EMBEDDING_BASE_URL`.

## Ingestion and update

```mermaid
sequenceDiagram
    actor C as Client
    participant A as API
    participant E as Extractor
    participant P as Embedding provider
    participant Q as Qdrant

    C->>A: POST /v1/documents or PUT /v1/documents/:doc_id
    A->>A: Check key, tenant and body
    opt PUT
        A->>Q: Does the document exist in this tenant?
        Q-->>A: No: answer 404
    end
    opt url
        A->>A: Download with SSRF protection
    end
    A->>E: File or page
    E-->>A: Text or Markdown
    A->>A: Clean and split into chunks
    loop Each batch of chunks
        A->>P: POST /embeddings
        P-->>A: Vectors
    end
    Note over A,Q: Nothing was written so far
    A->>Q: Upsert the chunks with a new revision
    opt PUT
        A->>Q: Delete the chunks of the previous revisions
    end
    A-->>C: 201 or 200 with doc_id and chunk_count
```

## Retrieval

```mermaid
sequenceDiagram
    actor C as Client
    participant A as API
    participant P as Embedding provider
    participant Q as Qdrant

    C->>A: POST /v1/retrieve (tenant_id, query, top_k, score_threshold)
    A->>A: Check key, tenant and body
    A->>P: Embed the query with the same model
    P-->>A: Query vector
    A->>Q: Nearest vectors with tenant_id = X and score >= threshold
    Q-->>A: Chunks with payload and score
    A-->>C: Passages in descending order of score, with their origin
```

## Data model

One Qdrant point is one chunk. Its id is a random UUID.

| Payload field | Index | Notes |
| --- | --- | --- |
| `tenant_id` | keyword, `is_tenant` | Isolation; also groups the vectors of a tenant on disk |
| `doc_id` | keyword | Stable across updates |
| `revision` | keyword | One indexing of the document |
| `chunk_index` | integer | Position, from 0 |
| `chunk_count`, `title`, `source` | | Repeated in every chunk, so a search needs no second read |
| `text` | | The chunk itself |
| `created_at`, `updated_at` | | ISO 8601, UTC |

The collection keeps the name of the embedding model in its metadata.

## Decisions

**One collection for all tenants.** Each collection has a fixed cost in memory, and Qdrant recommends
sharing one and filtering by payload when there are many tenants. The filter applies during the vector
search, so `top_k` counts only results of the tenant.

**Isolation in three layers.** Forgetting a filter is the typical flaw of a shared collection:

1. Services accept only the `AuthorizedTenant` type, and only three functions produce it, one per kind
   of caller: `authorizeTenant` for the API keys of `/v1`, `authorizeAdminTenant` for the sessions of
   the panel, and `authorizeOperator` for the `fullrag` command, which runs on the machine that runs
   the service and is no HTTP route. A route that skips the check does not compile, and no route in
   `src/routes` or `src/app.ts` imports `authorizeOperator` — a test checks that.
2. One function builds all the filters, and the tenant is not optional in it.
3. The collection uses Qdrant's strict mode with `require_tenant_filter`, so the database refuses
   searches and listings without a tenant. It does not cover writes or reads by point id; the service
   does not read by point id.

**Updates by revision.** Replacing chunks in place would mix versions if something failed halfway. The
new revision is written completely before the previous one is removed, so a failure leaves the old
version available.

**Listing through chunk 0.** Qdrant has no `GROUP BY` for listings. As every document has exactly one
chunk with index 0, filtering by it gives one point per document at the cost of an indexed filter.

**Own chunker.** It is about a hundred lines, has no dependencies and can be explained. It slides a
window over the text and cuts at the best boundary in its second half: paragraph, sentence, line, word.

**HTML is parsed in worker threads.** Hostile HTML can burn CPU, memory or stack for a long time,
and the extractor must not be the reason the service stops answering. Each app owns a pool of
workers: one worker per document parses it, at most two at a time, under a 10-second limit — over
it the worker is terminated and the document is refused with `document_too_complex` — plus a memory
limit, a bound on the Markdown sent back, and the default stack size, so an overflow is a
`RangeError` refused the same way. The other documents wait in line, up to a bound; over it the
request is refused with `extractor_busy`, which may be tried again. The main thread only waits for
the answer, so `/health` keeps answering; the wait in line does not count against the limit. Closing
an app refuses its line from the start of closing — a shutdown must not wait for the line to be
read — and ends only its own workers. The limits and the dependency advisories they
bound are in [EXTRACTORS.md](EXTRACTORS.md).

**The boot fails on a model mismatch.** The alternative is a service that is up and returns wrong
results. See [MODELS.md](MODELS.md).

**Snapshots for backups.** Copying the storage folder while Qdrant writes to it may give a corrupted
copy. Its snapshot API does not have that problem.

**Rate limit per API key.** Behind a proxy every request comes from the same IP, so the counter is the
key, never the IP. Four `onRequest` hooks in this order: identify (hash the key, set the counter id),
rate limit (reject with 429 when over the budget), require (reject with 401 when the key is unknown),
access (reject with 403 `read_only_key` when a read-only key calls a route that writes). All four run
before the body is read. Unknown keys share one counter (`invalid`) so they cannot create counters or
use up the budget of a valid key. The hooks are added to the whole `/v1` scope, not to each route, so
a new route cannot be left without a limit.

**API keys live in a file of hashes; `API_KEYS` is deprecated.** The service reads the keys from a
JSON file (`KEYS_FILE`, `data/keys.json` by default) that keeps only SHA-256 hashes, never the keys: a
leak of the file does not leak a key. `API_KEYS` still works — with one warning at the boot, with the
number of entries at most, never a key, a tenant or a name — and will be removed in a future version:
`fullrag keys migrate` moves the keys set there into the file, in one change, the applications changing
nothing. Unsalted SHA-256 is enough for the keys `fullrag` makes, which have 256 random bits; a short
key written by hand could be guessed from its hash, so rotate one after moving it. One
class, the key store, is the only writer of the file: every change takes a lock (`<file>.lock`, a
random token inside, retried for 5 s, taken over by rename when older than 30 s — the rename removes
the lock only while the token read before it is still the one at the lock, putting back any other,
so a lock created in between is never stolen), reads the file again, writes a temp file with mode
0600, fsyncs it and renames it over the file — the rename
commits only while the lock still holds the change's token, so concurrent changes lose nothing, a
failed write leaves the previous file intact, an invalid file is never overwritten, and a change
whose lock was taken over stops instead of overwriting the taker's work. The service notices changes
without a restart: the identify hook refreshes at most once per second with one `stat`, on a
monotonic clock so a clock moved back cannot delay a revocation, loading the file when its inode,
mtime or size changed, and requests that arrive during a refresh wait for the same promise; a missing
file means no keys, an invalid one keeps the last good keys with one error per change of the file, and
one that cannot be read is read again at the next refresh, so a revoked key stops as soon as the read
works. A stored key lists the tenants it may use — never `*` — and may be read-only like an `API_KEYS`
key; rotating it lets both values work until the rotation is finished (`--finish`) or cancelled
(`--cancel`, the way out when the new value was lost), and both share one rate limit counter
(`stored-<id>`).

**The `fullrag` command manages the keys from the machine that runs the service.** It is two pieces:
a launcher, `scripts/fullrag`, a bash script that works with bash 3.2 and Linux, and the program, in
TypeScript, that runs inside the rag-api container (`src/cli/`, built to `dist/cli/main.js`). The
launcher finds the repository by following its own symlink, checks the service is running, and runs
the program with `docker compose exec`, so the machine needs only Docker. `fullrag` alone on a
terminal is a session: the launcher loops, each round running itself again as a child process, so
the one-shot path — the service check, the handoff, the traps, the delivery — is fresh every round
and the parent holds no key; the menu round answers reserved exit codes for the quit and for the
way back, and Ctrl+C ends the session only after the child has said what it has to say. The menu also
offers **Open the admin panel** in a session: the launcher reads the binding the container really
publishes with one `docker port` of its port — never `.env` — and offers the addresses this machine
can open, `localhost` or an IPv4; the program validates and lists them, and choosing one answers a
reserved exit code the round uses to open the address in a browser; the admin key is never read,
printed or put in the address. A new key never appears on the screen or in a log: the launcher
passes the program a random handoff file in the container's `/dev/shm`, the program claims it
before its first change — a failure there creates nothing — and writes `name<TAB>key` lines there
with mode 0600; if the write fails afterwards the program takes back the keys it created — in one
change, leaving a record another change owns. With no key stored it removes the file, so an empty one
means that a key may exist, and the launcher warns. The launcher reads and removes the file,
keeping it and saying how to replace the key when the read itself fails. The key only ever lives in
a shell variable and in pipes — never in an argument, an environment variable, a file on the host
or a log — and is copied to the clipboard (`pbcopy`, `wl-copy`, `xclip`, `xsel`, or the OSC 52
sequence over SSH) without being shown; `s` shows
it if the copy failed, and keys interrupted before being copied are named with how to replace them.
`--show` prints the keys as `name<TAB>key` lines instead, which is required when there is no terminal.
`keys migrate` moves the keys of `API_KEYS` into the file — it delivers no key, so there is no
handoff and the launcher says nothing of a new key — and the menu offers it only when `API_KEYS` has
a key the store does not keep. The keys commands read only the keys file and `API_KEYS`, never Qdrant
or the rest of the configuration; `tenants list` counts documents through Qdrant and still shows the
tenants with `?` if it fails. `make backup` also saves the keys file, and `make restore-keys` puts
one back through the hidden `keys import` / `keys export`, run with `docker compose run` so it works
while the service restarts, validated and written with the lock and rename of the key store. The
full reference is in [CLI.md](CLI.md).

**The service updates itself from the host, and the menu offers it.** `fullrag update` is one script
of functions, `scripts/update.sh`, shared with the launcher through `scripts/check-update.sh`: it
takes the repository to a release tag by a fast-forward merge — HEAD must be an ancestor of the tag,
tracked files clean (a `git status` that fails is not a clean tree), a lock in the git dir against a
second update — taken over from a dead or unrelated owner, never from one whose state cannot be
judged — after a strict backup of the collection and the keys. Just before the merge, the image of
the running service gets its second name — the containerd image store loses the old image's id once
the build gives the name to the new one — and a marker of the swap is written, the old commit and
the target tag in `fullrag-update.unfinished`; the next run finds it before "Already up to date"
could say otherwise and prints the way out by the real state of the repository. Then the image is
rebuilt while the old service runs and the new one is brought up with a bounded wait on `/ready`.
Any failure or signal after the merge goes back to the old version (`git reset --keep`, never
`--hard`: the script prints pasteable blocks — the cd, the commands, the rm of the marker — when
the operator must finish by hand), with the service up again: the way back's commands run in their
own process group, where the terminal's signals do not reach — a second Ctrl+C cannot cancel the
compose that brings the service back — a signal during the merge only records, and the way back
starts after the merge ended; the old image keeps its second name through the build — whatever the
update had reached, the build may have moved the name already — so the way back puts the name back
through it and the service comes up without the registry; without the saved image it builds
instead, and when the name could not be put back and the service had not been brought up again it
says so and keeps the marker and the second name; the marker is removed only at a full success,
after a way back that is verified, or when git refused the merge cleanly and the swap never began.
`.env` and the volumes are never written. It needs git and curl besides Docker. The check for a new release is the redirect of the
GitHub releases page — published releases only, no API, no token, nothing about the installation
leaving the machine, and no check at all from an origin whose address holds a token — made at most
once a day by the menu session alone, one request even with several sessions open at once (an
`mkdir` lock beside the cache), in the background with every descriptor on `/dev/null`, and cached in
the git dir; `UPDATE_CHECK=false` turns it off, and hides the cached item too. When the cached tag
is newer than the installed one, the menu shows the Update item first — choosing it answers a
reserved exit code the session reads — and the session runs the update, then execs the new launcher
in place of itself.
The script and the launcher are read before the update replaces them: the script is functions with
its call last, and the session's post-update code is a function parsed before its loop.

**Every /v1 route declares the access it needs.** A key may be read-only: the third part of an
`API_KEYS` entry, `key:tenants:read`, limits it to searching and listing. Each /v1 route declares what
it needs in its Fastify `config` (`{ access: "read" }` or `{ access: "write" }`), never by HTTP method —
retrieve is a POST that reads. An `onRoute` hook added to the `/v1` scope before any route refuses a
route without a valid declaration, so the service does not start with an undeclared route; at request
time a missing declaration is refused too, fail closed. The access check is the fourth `onRequest`
hook, after the rate limit, so a refused call still counts toward the budget of its key, and before the
body is read, so a refused write never parses a byte. It answers before the tenant check: a read-only
key writing to any tenant gets `read_only_key`; reading another tenant still gets `tenant_forbidden`.
The HEAD routes that Fastify adds for a GET inherit the declaration.

**Separate admin key and session.** The panel signs in with `ADMIN_KEY`, a setting apart from
`API_KEYS`, and exchanges it for a session token in a cookie. The two credentials never mix: an API
key opens nothing on `/admin/api`, and a session opens nothing on `/v1`. The session is a random
token kept in memory as a hash, so a restart ends it and the store leaks nothing.

**The integration guide is a fixed string.** `GET /llms.txt` is built once when the app starts, from
only the rate limit, the upload size, the chunk sizes and the version, and served as the same
`text/plain` string. Nothing from the request goes into it and no other setting reaches it, so no
key, tenant name or internal address can. It is hidden from the OpenAPI document. It is always
served, whatever `ENABLE_API_DOCS` says: the guide holds no secrets, so it has no switch. It shows
the version and the limits in use, and a proxy that forwards the whole host publishes it too, so
block the path there if that is not wanted.

**The panel lives outside `/v1`.** It reuses the services and schemas of `/v1`, but not its routes:
`documentRoutes` and `retrieveRoutes` authorize with `authorizeTenant`, the panel authorizes with
`authorizeAdminTenant`. Keeping them apart means a proxy that publishes only the public routes —
`/v1`, `/health` and, if the operator wishes, `/llms.txt` — never exposes the panel, and the
credentials and the authorization of the two surfaces are separate.

**The panel pages are built files, served by exact name.** The panel is a React app that Vite builds
into `dist/admin-panel` (`pnpm build` builds the API and the panel; `make dev-admin` runs the panel
dev server, whose proxy keeps the Host of the page, so the same-origin check is not relaxed for
development). The API reads the folder once at the start and serves the index and the assets from
memory by exact name: a request never becomes a path on disk, and an encoded traversal like
`..%2f..%2fpackage.json` is only a name the memory does not hold, so it answers the normal 404.
There is no fallback to index.html: the panel keeps its place in the URL hash — the documents,
search and add pages of a tenant (`#/t/<tenant>/documents|search|add`), the pages of one document
(`#/t/<tenant>/d/<doc_id>` and its `/replace`) and the pages without a tenant: the keys (`#/keys`)
and the sections of the help (`#/help` and `#/help/<section>`) — and `/admin/api` keeps its own
JSON 404 and 401. Every answer of the pages carries a strict CSP — `default-src 'none'`, with
script, style, image and connections only from the panel itself, and `frame-ancestors 'none'` —
plus `nosniff`,
`referrer-policy: same-origin` and `x-frame-options: DENY`; the index is `no-cache` and the hashed
assets are immutable. The folder is a parameter of `buildApp`, resolved from the code by default, so
it works from `src/` and from `dist/` alike. When it is missing the service still starts and `/admin`
answers 503 `panel_not_built`, with a warning at the start. A single file that cannot be read is
left out the same way, with a warning naming it, and the rest of the panel is still served.

**The tenant list comes from `API_KEYS` and the keys file, not from Qdrant.** Reading the tenants from
the collection would need a query without a tenant, which the collection refuses on purpose. The names
in the configuration and in the stored keys are the ones the operator set up; the list is evaluated
per request, after a refresh, so a new key shows without a restart; each count is still its own read
of one tenant.

**The keys list is a view, and the limits are two numbers.** `GET /admin/api/keys` answers with the
entries of `API_KEYS` — named by their position, the name `fullrag keys list` gives them, one pure
function shared with the command, so the two never differ — and the records of the keys file, each
built field by field from a view that holds no key and no hash, under a strict schema. Like the
tenant list it is evaluated per request, so a new key shows without a restart, and a file that
cannot be read keeps the last good keys. `GET /admin/api/limits` names the upload and the rate
limits of the running configuration, and nothing else of it.

**The help and the keys pages show what already is, and never duplicate it.** The keys page lists
the keys in words — "Search only", "Every tenant", "Not recorded" — and creating, rotating and
revoking keys stays with the `fullrag` command. The help has four sections, each at its own hash, and a
test keeps its examples honest: every `fullrag` command it names is compared with the help of the
command — the program's for the keys and the tenants, the launcher's for the update — and every
`curl` with the routes and the fields of `/v1`. The copy buttons take the clipboard when it exists —
over plain http on other addresses it does not, and the copy command of the browser over a hidden
textarea takes its place — and otherwise select the text and say so through the live region of the
page, so the readers hear it too. The limits the errors section names come from `GET /admin/api/limits`,
and without them the text names no number: the panel never invents a limit.

**Chunk pages are a range, not a cursor.** An ordered scroll of Qdrant returns no page cursor, and
the `chunk_index` of a document are consecutive, so `[from, from + limit)` is exactly one page. The
points come back unordered, so the page is sorted in the store.

## Security

- API keys come from a file of hashes (`KEYS_FILE`), are compared in constant time and are limited to
  tenants. `API_KEYS` in the environment is deprecated and will be removed; `fullrag keys migrate`
  moves those keys into the file, and an entry with `*` names its tenants in the move. The file keeps
  only SHA-256 hashes, never keys, and is written with mode 0600; a leak of it does not leak a
  key made by `fullrag`.
  A key with `*` reaches all of them and is meant for administration — the file never lists `*`.
  A key may be read-only (`key:tenants:read` in `API_KEYS`, `access: "read"` in the file): it may
  search and list, and every write is refused with `read_only_key` before the body is read.
  Rotating a key lets the old value work until the rotation is finished.
- The panel is off by default, and it does not keep `/admin` out of the public proxies and tunnels:
  whoever runs the service must publish only `/v1`, `/health` and, if they wish, `/llms.txt` —
  optional and safe to publish; to offer it publicly, add it to the paths the proxy or tunnel
  lets through — and never `/admin`. Over plain http the admin key and the session cookie travel
  unencrypted, so it is for a trusted network only. Failed logins share one limit for everyone, so
  someone on that network can delay the login of the operator with guesses of their own.
- The built files of the panel are public: they hold no key, tenant or configuration. Their answers
  carry the strict CSP of the decisions above, and the panel can never be framed.
- The session cookie is host-only, so other subdomains do not receive it. Browsers do not separate
  cookies by port, though: another service on the same host name and another port receives it for
  the paths under `/admin`. Give the panel a host name of its own, or share it only with services
  you trust.
- URLs are only fetched from public addresses. The check happens in the DNS lookup of the connection
  itself and again on each redirect. Size and time are limited, also after decompression.
- Qdrant is published only on `127.0.0.1`. The API is too, unless `API_BIND` says otherwise.
- Retrieved text is **untrusted input** for whoever puts it in a prompt: a document may contain
  instructions aimed at the model. Applications should present it as data.

## Known limits

- **Ingestion is synchronous.** A large document keeps the request open while it is embedded.
- **Simultaneous updates.** A lock in memory orders the updates of a document within one instance. With
  several instances, two updates at the same moment may leave both versions; the next update or a
  delete cleans them up. Neither can lose the document.
- **Brief overlap in a `PUT`.** Between writing the new revision and deleting the previous one, a search
  may return both, and the listing may show the document twice.
- **A crash while writing** a document may leave part of its chunks. For a new document, delete the
  `doc_id` shown by the listing and send it again. A crash in the middle of writing an update leaves
  an incomplete newest revision; the chunks page returns what there is, and the document must be
  sent again to replace it.
- **Tables and columns in PDFs** come out as lines of text, and scanned PDFs need OCR first.
- **Rate limit is in memory.** The counter is per instance and resets on restart. With several
  instances, each has its own counter; the limit is not shared.
- **Admin sessions are in memory.** A restart ends every session, and with several instances each
  one has its own: a session created on one instance is not valid on another.
- **Keys change within a second.** The service rereads the keys file at most once per second, so a key
  created, rotated or revoked takes up to one second to take effect. The lock of the file is on the
  local filesystem: sharing the file between machines would need a lock that is shared.
