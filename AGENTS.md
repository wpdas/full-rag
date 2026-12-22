# Full RAG: instructions for coding agents

White-label, multi-tenant RAG microservice. Applications send documents and ask questions; the
service returns the passages that answer them, with their origin. It does not generate text.

`CLAUDE.md` only imports this file. Edit this one.

## Architecture

`routes` -> `services` -> `providers` / `extractors` / Qdrant. Diagrams and the reasons behind the
decisions are in [docs/SYSTEM_DESIGN.md](docs/SYSTEM_DESIGN.md).

| Path | Role |
| --- | --- |
| `src/server.ts` | Reads the configuration, checks the collection, starts listening |
| `src/app.ts` | Wires everything; dependencies are parameters so tests can replace them |
| `src/config.ts` | The only reader of environment variables |
| `src/routes/` | HTTP: schemas, authorization, status codes. No business rules |
| `src/services/ingestion.ts` | extract -> clean -> chunk -> embed -> store |
| `src/services/chunker.ts` | Pure chunking functions |
| `src/services/vector-store.ts` | The only module that talks to Qdrant |
| `src/providers/embedding.ts` | `EmbeddingProvider` and its OpenAI-compatible implementation |
| `src/extractors/` | One strategy per file format, found through the registry |
| `src/utils/safe-fetch.ts` | Downloads URLs given by callers, with SSRF protection |

## Commands

| Command | Use |
| --- | --- |
| `make check` | Typecheck, lint and unit tests, in parallel. Run it before finishing any change |
| `make test-integration` | Tests against a real Qdrant (needs Docker) |
| `make dev` | API on this machine with reload, Qdrant in Docker |
| `make up` / `make down` | Everything in Docker / stop, keeping the data |
| `make release VERSION=x.y.z` | Publish a version. Only when the user asks; prefer the `release` skill |
| `pnpm format` | Fix formatting and import order |

`make` alone lists the rest.

## Critical rules

1. **Tenant isolation.** Every read and write is limited to one `tenant_id`.
   - Call `authorizeTenant` in every `/v1` handler. Never cast a string to `AuthorizedTenant`.
   - Build Qdrant filters only with `tenantFilter`, and never call Qdrant outside `vector-store.ts`.
   - Answer 404, not 403, for a `doc_id` of another tenant: its existence is not revealed.
   - A new route needs an isolation test in `test/integration/api.test.ts`.
2. **One model per collection.** `EMBEDDING_MODEL` and `EMBEDDING_DIMENSIONS` must match what the
   collection was built with. The boot check in `ensureCollection` must not be weakened: vectors of
   two models with the same size mix without any error and ruin the search.
   See [docs/MODELS.md](docs/MODELS.md).
3. **Updates never lose data.** Embed first, write the new revision, delete the old ones last.
4. **URLs from callers go through `safeFetch`.** Never use `fetch` on them.
5. **Secrets and document text stay out of logs and error messages.** Expected failures are
   `AppError`s; anything else becomes an opaque 500.

## Conventions

- Everything in the repository is in English: code, comments, docs and commits. Test data may be in
  Portuguese, which is the main language of the documents.
- Strict TypeScript, ESM, relative imports ending in `.js`. Biome formats with tabs.
- API and payload fields are `snake_case`; TypeScript names are `camelCase`.
- Comments explain why, and the RAG concepts where they appear: this code is also study material.
- No LangChain or similar frameworks. Ask before adding a dependency.

## Living documentation (mandatory)

In the same change:

- architecture, data flow or payload changes -> `docs/SYSTEM_DESIGN.md` and `ROADMAP.md`;
- endpoints, schemas or error codes -> `docs/API_REFERENCE.md`;
- extractors or cleaning -> `docs/EXTRACTORS.md`;
- models or embedding settings -> `docs/MODELS.md`;
- environment variables -> `.env.example`.

## Commits and releases

- Commit subjects follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`...), with `!` for a
  breaking change. The release notes are generated from them.
- `package.json` is the only place that holds the version, and only `make release` changes it.
