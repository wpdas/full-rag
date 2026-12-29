# Full RAG: instructions for coding agents

Self-hosted, multi-tenant RAG microservice. Applications send documents and ask questions; the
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
| `src/routes/admin-data.ts` | The panel's data routes: tenants, documents, chunks and search |
| `src/routes/admin-pages.ts` | Serves the built panel under `/admin`, by exact name |
| `src/routes/multipart.ts` | The multipart reading and body parsing shared by `/v1` and the panel |
| `src/services/ingestion.ts` | extract -> clean -> chunk -> embed -> store |
| `src/services/chunker.ts` | Pure chunking functions |
| `src/services/vector-store.ts` | The only module that talks to Qdrant |
| `src/providers/embedding.ts` | `EmbeddingProvider` and its OpenAI-compatible implementation |
| `src/extractors/` | One strategy per file format, found through the registry |
| `src/utils/safe-fetch.ts` | Downloads URLs given by callers, with SSRF protection |
| `src/cli/` | The `fullrag` command: manages the API keys, built to `dist/cli/main.js` |
| `admin/` | The panel pages: a React app that Vite builds into `dist/admin-panel` |

## Commands

| Command | Use |
| --- | --- |
| `make check` | Typecheck, lint and unit tests, in parallel. Run it before finishing any change |
| `make test-integration` | Tests against a real Qdrant (needs Docker) |
| `make dev` | API on this machine with reload, Qdrant in Docker |
| `make dev-admin` | The panel dev server (Vite); the API must run too |
| `make up` / `make down` | Everything in Docker / stop, keeping the data |
| `make install-cli` / `make uninstall-cli` | Link / unlink the `fullrag` command into `~/.local/bin` |
| `make release VERSION=x.y.z` | Publish a version. Only when the user asks; prefer the `release` skill |
| `pnpm format` | Fix formatting and import order |

`make` alone lists the rest.

## Critical rules

1. **Tenant isolation.** Every read and write is limited to one `tenant_id`.
   - Three functions produce an `AuthorizedTenant`, one per kind of caller: `authorizeTenant` in
     every `/v1` handler, `authorizeAdminTenant` in every `/admin/api` handler that touches the data
     of a tenant (the others need only the session of the panel), and `authorizeOperator` for the
     `fullrag` command, which runs on the machine that runs the service. No HTTP route may use
     `authorizeOperator`; a test checks that nothing in `src/routes` or `src/app.ts` imports it. Never
     cast a string to `AuthorizedTenant`.
   - Build Qdrant filters only with `tenantFilter`, and never call Qdrant outside `vector-store.ts`.
   - Answer 404, not 403, for a `doc_id` of another tenant: its existence is not revealed.
   - A new route needs an isolation test: in `test/integration/api.test.ts` for `/v1`, in
     `test/integration/admin.test.ts` for the panel.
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
- environment variables -> `.env.example`;
- anything a person who runs or evaluates the service would notice (a feature, a default, a limit, a
  setup step or a command) -> `README.md`.

Before finishing any change, read `README.md` against what the repository delivers now and correct what is
missing or no longer true, even when the change did not cause it. Keep it short: details go to `docs/`.

## Commits and releases

- Commit subjects follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`...), with `!` for a
  breaking change. The release notes are generated from them.
- `package.json` is the only place that holds the version, and only `make release` changes it.

## The squad's local model

`basalt`, in the agent squad below, is the name of a provider in the maintainer's OpenCode configuration,
not a requirement. Any OpenAI-compatible server works, such as llama.cpp, Ollama, LM Studio or vLLM: set
your own `provider/model` in `.squad/squad.json` and render the squad again with the `agent-squad` skill.

<!-- agent-squad:start -->
## Agent squad

This project is worked on by an agent squad (rigor: **light**). The human is the **operator** and talks to the **coordinator**. You are the coordinator only if this session was started as `coordinator`, or when the operator asks for the squad ("start task X", "use the squad"): then read `.squad/roles/coordinator.md` before acting. In any other main session, ignore this section and work normally.

| Role | Does | Model |
| --- | --- | --- |
| `coordinator` | Coordinates the squad: turns operator requests and tracker issues into specs with acceptance criteria, dispatches work to the other roles, checks gates, and reports to the operator. | claude-code: opus; opencode: basalt/qwen4-512k#high |
| `analyst` | Turns loose requests into well-written tasks: drafts issues with context and verifiable acceptance criteria, splits big requests into several tasks, lists open questions for the operator, and maps the code a change touches into a spec. | claude-code: sonnet; opencode: sonnet via claude-code |
| `developer` | Implements a refined spec (goal, files, acceptance criteria) and nothing beyond it, runs the existing tests, and hands off to QA. | claude-code: basalt/qwen4-512k#high via opencode; opencode: basalt/qwen4-512k#high |
| `qa` | Verifies a delivery against its acceptance criteria by running and writing tests. | claude-code: sonnet; opencode: sonnet via claude-code |
| `reviewer` | Reviews a finished diff against its spec for bugs, security risks, contract breaks and weak tests. | claude-code: opus; opencode: opus via claude-code |

- Workflow, task states, handoff format and gates: `.squad/workflow.md`. Role instructions: `.squad/roles/`. Configuration: `.squad/squad.json`.
- Tasks come from **github** (`wpdas/full-rag`). When the operator asks to start a task, the coordinator reads it from there; a request with no issue becomes a new issue (title, context, acceptance criteria) before any work starts.
- Work moves through the coordinator. Roles may consult each other with questions, but hand finished work back to the coordinator.
- Run state lives in `.squad/runs/<task>/` and is not committed.
- Anything that publishes, pushes, deploys, deletes or posts outside the repository needs the operator's confirmation.
<!-- agent-squad:end -->
