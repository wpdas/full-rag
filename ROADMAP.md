# Roadmap

Update this file whenever a phase advances or the architecture changes.

## Current phase: white-label core REST API

- [x] Multi-tenant ingestion of PDF, HTML, Markdown and text, by file, URL or content
- [x] Own chunker with overlap
- [x] List, update and delete documents
- [x] Retrieval with score and origin of each passage
- [x] API keys limited to tenants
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

- [ ] **Versioned releases**
  - decide the trigger: a release made by hand, or one for every change that reaches `main`;
  - semantic versions, with a Git tag, a GitHub release and its notes;
  - one source for the version: today it is repeated in `package.json`, the OpenAPI document and the
    user agent of `safeFetch`.
- [ ] **Self-update on the host**: a script that checks for a new version, downloads it and restarts the
  service. Depends on the releases above.
  - follow releases, not every commit;
  - save a snapshot (`make backup`) before updating;
  - check `/ready` afterwards, and go back to the previous version if it fails;
  - never touch `.env` or the data volume, and warn when a release needs new settings or reindexing.
- [ ] **Logo**, at the top of the README

## Next: agent integration through MCP (Code Mode)

An MCP server for agents to search and manage the knowledge base. A conventional server describes every
operation as a tool, and all those schemas occupy the context on every turn. In **Code Mode** the server
exposes a couple of small tools, and the agent writes code against a typed SDK. It loads only the
definitions it needs, and can filter or combine results in the code instead of in the conversation.

The first consumer is planned to be **Finnu**, a personal finance assistant.

1. [ ] **Design the interface** before any code, in `docs/MCP_DESIGN.md`:
   - the tools: likely `search_api` (find SDK definitions) and `execute` (run a script);
   - the SDK the scripts see: `retrieve`, `documents.list`, `documents.create`, ...;
   - the sandbox: no network or file access except the SDK, with limits of time, memory and output;
   - identity: the tenant comes from the credential, never from the script;
   - safety: reading and writing as separate permissions, and confirmation before deleting;
   - how it fits Finnu: a separate MCP server next to the one of the app, or a retrieval service that
     the app calls;
   - how to measure the gain: tokens per task compared with one tool per endpoint.
2. [ ] Implement the server over the existing services, without duplicating rules
3. [ ] Optional traditional function calling, for clients that cannot run code
4. [ ] Connect Finnu

## Future

- [ ] **Hybrid search**: BM25 plus vectors, for names, codes and exact terms
- [ ] **Reranking**: a cross-encoder over the best candidates
- [ ] **Observability**: metrics, traces, and a set of questions to measure retrieval quality
- [ ] Background ingestion with a queue, for large documents
- [ ] Rate limits and quotas per key
- [ ] More extractors: DOCX, CSV, Notion, and OCR for scanned PDFs
- [ ] Optional generation endpoint, using the reserved `LLM_*` settings
