<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo-light.svg" alt="Full RAG" width="420">
  </picture>
</h1>

A self-hosted, multi-tenant RAG (Retrieval-Augmented Generation) microservice. Several applications share one
deployment, each with its own isolated knowledge base. They send documents as files, URLs or text, and
ask questions; the service returns the most relevant passages with their origin, ready to be cited by
an LLM or an agent.

- **Multi-tenant**: each API key is limited to its tenants and may be read-only, and Qdrant itself
  refuses reads without one
- **Keys from the command line**: `fullrag` creates, rotates and revokes API keys without a restart, and
  copies a new key to your clipboard without showing it. The service keeps only hashes of them
- **Bring your own model**: any OpenAI-compatible embedding server; `bge-m3` by default, chosen for Portuguese
- **Files, URLs or plain text**: PDF, HTML, Markdown and text, uploaded or fetched from a public URL, with a
  registry to add more formats. Pages are read without running their JavaScript
- **Safe updates**: the previous version of a document stays until the new one is indexed
- **Admin panel**, off by default: manage the documents of every tenant, test searches in the
  browser, list the API keys and read the built-in help
- **Built for shared use**: a rate limit per API key, and one hostile or huge HTML page does not stop the
  service for the others

Stack: Node.js 22+, TypeScript, Fastify, Zod, Qdrant, Docker.

## Getting started

You need Docker and an embedding server. With [llama.cpp](https://github.com/ggml-org/llama.cpp):

```bash
llama-server -m bge-m3-Q8_0.gguf --embedding --pooling cls \
  -c 8192 -b 8192 -ub 8192 --host 0.0.0.0 --port 8081
```

Other servers and models are in [docs/MODELS.md](docs/MODELS.md). Then:

```bash
cp .env.example .env
# Set EMBEDDING_BASE_URL. If the model runs on this same machine, use
# http://host.docker.internal:8081/v1 for `make up` and http://localhost:8081/v1 for `make dev`.
make up            # the API and Qdrant in the background
make install-cli   # link the `fullrag` command into ~/.local/bin
fullrag keys create --tenant app-financeiro --access write
```

`fullrag keys create` creates a key for the tenant you give and copies it to your clipboard, without
showing it. A `--access write` key adds, replaces, deletes and searches, so the calls below work with
it. The API is at `http://localhost:3333`, its interactive reference at `http://localhost:3333/docs`,
and a short integration guide for people and coding agents at `http://localhost:3333/llms.txt`. With
the key it copied:

```bash
export API_KEY=<paste the key>

curl -s localhost:3333/v1/documents -H "x-api-key: $API_KEY" -H 'content-type: application/json' \
  -d '{"tenant_id":"app-financeiro","title":"Tarifas","content":"O saque internacional custa R$ 25,00."}'

curl -s localhost:3333/v1/retrieve -H "x-api-key: $API_KEY" -H 'content-type: application/json' \
  -d '{"tenant_id":"app-financeiro","query":"quanto custa sacar no exterior?"}'
```

**Connecting an application.** Give its developer, or coding agent, the address of `/llms.txt`, a
tenant id and a key. `fullrag keys create` without `--access` asks what the key should do: the
recommended choice makes a pair — `<name>-search` to search and `<name>-index` to add, replace and
delete — which suits an application that indexes documents and answers from them; an application
that only searches takes `Search only`, which is read-only. Keep keys on the application's server.
`API_KEYS` in `.env` is deprecated: it still works, but `fullrag keys migrate` moves the keys set
there into the file of hashes and a future version removes it. See the [command reference](docs/CLI.md).

## Admin panel

To turn the panel on, set `ENABLE_ADMIN=true` and an `ADMIN_KEY` of at least 24 characters, different
from the application keys, and restart. It lives at `http://localhost:3333/admin` and
signs in with that key — the application keys do not work there. From it you list the tenants, add a
file, a text or several URLs, replace and delete documents, and test a search with its scores. It
lists the API keys for reference only — they are created, replaced and revoked with `fullrag` — and
its help covers what a tenant and each kind of key are, the command, the calls of an application
and its errors. In a session, the `fullrag` menu opens it for you: it reads the address the service
really publishes and opens it in the browser, or only shows it over SSH.

Keep it on a trusted, private network: over plain http the admin key and the session cookie travel
unencrypted, and the panel does not keep `/admin` out of public proxies and tunnels. Publish `/v1`
and `/health`, never `/admin`. The service always serves `/llms.txt`, which holds no secrets and is
safe to publish: a proxy or tunnel that filters by path has to let it through, and one that forwards the
whole host already publishes it, so block that path there if it is not wanted.
See the [system design](docs/SYSTEM_DESIGN.md) and the [API reference](docs/API_REFERENCE.md).

## Development

`pnpm install`, then `make dev`. The admin panel has its own dev server: `make dev-admin`, next to
the API. Run `make check` and `make test-integration` before finishing a change; `make` lists every
command.

**Releases.** `make release VERSION=x.y.z` runs all checks, updates the version, tags it and publishes the
release on GitHub, with notes made from the commits. With Claude Code, `/release` also suggests the
version and writes better notes. It needs the [GitHub CLI](https://cli.github.com).

**Backups.** `make backup` saves a consistent snapshot in `backups/` without stopping the service, and
the keys file beside it; `make restore FILE=backups/<name>.snapshot` puts the collection back and
`make restore-keys FILE=backups/keys_<date>.json` puts the keys back. The documents and the keys are
backed up and restored apart.

**Updating.** `fullrag update` takes the installation to a new release: it shows the releases in between
with their notes and the new settings, asks (the default is no), backs up the collection and the keys,
merges to the tag, rebuilds the image while the old service runs, and brings the new one up; the
previous version is back if anything fails — the way back runs apart from the terminal's signals, so a
second Ctrl+C cannot stop it, and a power loss mid-update is reported by the next run, with the ways
out. It needs git and curl besides Docker, and the service running. The `fullrag` menu offers the update when a new release is
out; the check is one request a day, in the background, from the origin remote — an origin whose
address holds a token gets no check — and `UPDATE_CHECK=false` in `.env` turns it off. See the
[command reference](docs/CLI.md).

**Production.** Each API key may make 300 requests per minute; change it with `RATE_LIMIT_PER_MINUTE`, and
make bulk scripts wait when they get a 429. The `fullrag` command manages the API keys kept as hashes
in a file — `KEYS_FILE`, `data/keys.json` by default — that the service rereads without a restart;
`API_KEYS` is deprecated: `fullrag keys migrate` moves the keys set there into the file. The documents
live in Qdrant, but see [the limits of running several instances](docs/SYSTEM_DESIGN.md#known-limits).
Put TLS in front of it, set `QDRANT_API_KEY`, and turn off `ENABLE_API_DOCS` if the reference should
not be public.

## Documentation

| Document | Content |
| --- | --- |
| [System design](docs/SYSTEM_DESIGN.md) | Components, flows and decisions |
| [API reference](docs/API_REFERENCE.md) | Endpoints, schemas, errors and `curl` examples |
| [CLI](docs/CLI.md) | The `fullrag` command: keys, tenants and backups |
| [Models](docs/MODELS.md) | Embedding models and how to change them |
| [Extractors](docs/EXTRACTORS.md) | File formats and how to add one |
| [Roadmap](ROADMAP.md) | What comes next |
| [AGENTS.md](AGENTS.md) | Rules for coding agents and contributors |
