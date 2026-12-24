# Roadmap

Update this file whenever a phase advances or the architecture changes.

## Current phase: core REST API

- [x] Multi-tenant ingestion of PDF, HTML, Markdown and text, by file, URL or content
- [x] Own chunker with overlap
- [x] List, update and delete documents
- [x] Retrieval with score and origin of each passage
- [x] API keys limited to tenants
- [x] Rate limit per API key
- [x] Docker, Makefile, snapshots and documentation
- [ ] Tune the default `score_threshold` with real questions and documents

## Next: code deep dive

Review the generated code until every decision can be explained without looking at it. The questions
are a guide; the answers are in the code and in [the system design](docs/SYSTEM_DESIGN.md).

- [ ] **Chunker** (`src/services/chunker.ts`)
  - Why 800 characters and 150 of overlap? What gets worse with 200, or with 4000?
  - Why does the search for a boundary ignore the first half of the window?
  - What guarantees that the loop always ends?
  - When would chunking by tokens, by headings or by meaning be better?
- [ ] **Embedding flow** (`src/providers/embedding.ts`, `src/services/ingestion.ts`)
  - What does a vector represent, and why must documents and queries use the same model?
  - Why check the order and the size of what the provider returns?
  - Why are the batches sequential? When would that be wrong?
  - Why do some models need different prefixes for documents and queries?
- [ ] **Qdrant client** (`src/services/vector-store.ts`)
  - Why cosine distance? When is it the same as the dot product?
  - One collection for all tenants, or one for each: what are the trade-offs?
  - Why filter during the vector search instead of after it? What does HNSW have to do with it?
  - Why does listing documents read only chunk 0?
  - What happens if the process dies in the middle of an update?
- [ ] Write down what was learned and turn weak spots into issues

## Next: releases and distribution

- [x] **Versioned releases**, made on request with `make release` or the `/release` skill: semantic
  version, Git tag and GitHub release with notes. `package.json` is the only source of the version
- [ ] **Self-update on the host**: a script that checks for a new version, downloads it and restarts the
  service. Depends on the releases above.
  - follow releases, not every commit;
  - save a snapshot (`make backup`) before updating;
  - check `/ready` afterwards, and go back to the previous version if it fails;
  - never touch `.env` or the data volume, and warn when a release needs new settings or reindexing.
- [x] **Logo**, at the top of the README

## Next: connecting applications

- [ ] **Integration guide**, linked from the README: an HTTPS address with TLS in front of the API, Qdrant
  kept private with `QDRANT_API_KEY` set, one key limited to the tenant of each application, and calls
  made from the application's server so that the key never reaches a browser or a mobile app
- [ ] **Method to evaluate the answers**: real questions with the passages expected for each one, including
  questions that the documents do not answer, used to choose `score_threshold` and `top_k`

## Next: security audit

- [ ] Install [`cloudflare/security-audit-skill`](https://github.com/cloudflare/security-audit-skill), after
  reading what it runs, and use it to look for security holes in the whole service. Best done after the
  rate limit and the admin panel, so that it covers them. The repository is public: report a hole in
  private and fix it before describing it in an issue

## Next: admin panel

A simple page for whoever runs the service to feed and check the knowledge base without `curl`. It
manages documents. It is not a product for end users: no accounts, no login of its own and no chat.

- [ ] **Design** before any code:
  - a static page at `/admin`, served by the API and **off by default**, behind a setting;
  - it calls the existing `/v1` endpoints with the key the operator types, so there is no second path to
    the data. Decide where the page keeps the key, if anywhere;
  - it shows text of documents written by others: escape it, and set a strict Content Security Policy;
  - it stays out of the public address: a proxy or tunnel in front of the API publishes only `/v1` and
    `/health`;
  - keys are still created in `.env`, not in the panel.
- [ ] **Documents**: choose a tenant, list its documents, add a file, a text or a URL, replace, and delete
  with confirmation
- [ ] **Search test**: ask a question and see the passages with their scores, to choose `score_threshold`
  and `top_k` with real questions
- [ ] **List of tenants**: needs a new endpoint, only for the admin key. It is an exception to the rule that
  every read belongs to one tenant, and the collection refuses reads without a tenant filter, so it needs
  its own design. Until then the operator types the tenant

## Future

- [ ] **Hybrid search**: BM25 plus vectors, for names, codes and exact terms
- [ ] **Reranking**: a cross-encoder over the best candidates
- [ ] **Observability**: metrics, traces, and a set of questions to measure retrieval quality
- [ ] Background ingestion with a queue, for large documents
- [ ] Quotas per key and per day
- [ ] More extractors: DOCX, CSV, Notion, and OCR for scanned PDFs
- [ ] Optional generation endpoint, using the reserved `LLM_*` settings
- [ ] **MCP server** for agents such as Claude Code, possibly in Code Mode. The design is ready in
  [docs/plans/MCP_DESIGN.md](docs/plans/MCP_DESIGN.md)
