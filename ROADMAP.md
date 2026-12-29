# Roadmap

Update this file whenever a phase advances or the architecture changes.

## Current phase: core REST API

- [x] Multi-tenant ingestion of PDF, HTML, Markdown and text, by file, URL or content
- [x] Own chunker with overlap
- [x] List, update and delete documents
- [x] Retrieval with score and origin of each passage
- [x] API keys limited to tenants
- [x] Read-only API keys: search and list only, every write refused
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
- [x] **Self-update on the host** ([#20](https://github.com/wpdas/full-rag/issues/20)): the `fullrag` menu offers
  a new release — the launcher checks once a day, in the background, from the redirect of the releases
  page, with nothing about the installation leaving the machine — and `fullrag update` takes the
  installation to the tag: a strict backup of the collection and the keys before, the releases in between
  shown with their notes and the new settings, the image rebuilt while the old service runs, `/ready`
  waited for with a bound, and the previous version back if anything fails.
  - follow releases, not every commit;
  - save a snapshot (`make backup`) before updating;
  - check `/ready` afterwards, and go back to the previous version if it fails;
  - never touch `.env` or the data volume, and warn when a release needs new settings or reindexing.
- [x] **Open the panel from the menu** ([#19](https://github.com/wpdas/full-rag/issues/19)): `fullrag` lists the
  addresses the service really publishes and opens the chosen one in the browser
- [x] **Logo**, at the top of the README

## Next: connecting applications

- [x] **Integration guide**, always served at `/llms.txt` and linked from the README: authentication, the
  `/v1` routes and their limits, keeping documents in sync, and calls made from the application's
  server so that the key never reaches a browser or a mobile app. Deploying it safely — an HTTPS
  address with TLS in front of the API and Qdrant kept private with `QDRANT_API_KEY` set — is covered
  in the README and the system design
- [ ] **Method to evaluate the answers**: real questions with the passages expected for each one, including
  questions that the documents do not answer, used to choose `score_threshold` and `top_k`

## Next: security audit

- [ ] Install [`cloudflare/security-audit-skill`](https://github.com/cloudflare/security-audit-skill), after
  reading what it runs, and use it to look for security holes in the whole service. Best done after the
  rate limit and the admin panel, so that it covers them. The repository is public: report a hole in
  private and fix it before describing it in an issue

## Next: command line

- [x] **`fullrag` command** ([#17](https://github.com/wpdas/full-rag/issues/17)): create, list, rotate and revoke API keys, and list the tenants, on the
  machine that runs the service. No editing of `.env` and no restart; the keys are stored as hashes
- [x] **Import the keys of `API_KEYS`, and deprecate it** ([#26](https://github.com/wpdas/full-rag/issues/26)):
  `fullrag keys migrate` moves the keys set in `API_KEYS` into the file of hashes — the same keys, the
  same tenants and access, in one change, and the applications change nothing — and the service warns
  at the boot that `API_KEYS` is deprecated. Removing `API_KEYS` is a later, breaking change

## Next: admin panel

A panel for whoever runs the service to feed and check the knowledge base without `curl`. It signs in
with its own key, `ADMIN_KEY`, exchanged for a session cookie, and its routes live outside `/v1`, so
a proxy or tunnel that publishes only `/v1`, `/health` and, optionally, `/llms.txt` never exposes it.
It is not a product for end users: no accounts and no chat.

- [x] **Backend and tests**: the login with its own key and a session cookie, and the routes of the
  documents, the chunks and the search, one tenant per request; the tenants route counts each named
  tenant on its own read; off by default behind `ENABLE_ADMIN`
- [x] **Pages**: React and TypeScript, built with Vite into static files that the API serves; React,
  Vite and their plugins are development dependencies only, the image gains no runtime package
- [x] **Documents**: choose a tenant, list its documents, add a file, a text or several URLs, replace,
  and delete with confirmation
- [x] **Search test**: ask a question and see the passages with their scores, to choose `score_threshold`
  and `top_k` with real questions
- [x] **Help page and list of keys** ([#18](https://github.com/wpdas/full-rag/issues/18)): what a tenant and each kind of key are, how to use the
  command below, and how to connect an application. The keys are listed for reference only
- [ ] Optional: create and revoke API keys in the panel. The command below covers it with less risk, because a
  stolen session of the panel cannot create a key that outlives it

## Future

- [ ] **Hybrid search**: BM25 plus vectors, for names, codes and exact terms
- [ ] **Reranking**: a cross-encoder over the best candidates
- [ ] **Observability**: metrics, traces, and a set of questions to measure retrieval quality
- [ ] Background ingestion with a queue, for large documents
- [ ] Quotas per key and per day
- [ ] To evaluate: **organizations and users**, with email and password to sign in to the panel and a list of who may
  open each organization. It only makes sense when more than one person runs the service: it needs a
  database, password recovery and permissions. Applications would go on using API keys
- [ ] More extractors: DOCX, CSV, Notion, and OCR for scanned PDFs
- [ ] **Optional rendering of JavaScript pages**, once real pages that come out empty today justify it.
  Crawl4AI is the candidate: off by default and asked for per document, in its own container with no
  public port and no access to Qdrant or the local network. It would only return the finished HTML, which
  goes through the same cleaning. The cost is a browser (they ask for 4 GB of memory) and frequent
  security updates
- [ ] Optional generation endpoint, using the reserved `LLM_*` settings
- [ ] **MCP server** for agents such as Claude Code, possibly in Code Mode. The design is ready in
  [docs/plans/MCP_DESIGN.md](docs/plans/MCP_DESIGN.md)
