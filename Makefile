.DEFAULT_GOAL := help
.PHONY: help up down restart build logs ps db-only dev dev-admin check typecheck lint test test-integration backup restore release release-notes

help: ## Show this list
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  %-18s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

.env:
	@echo "Missing .env. Run: cp .env.example .env, then set API_KEYS and EMBEDDING_BASE_URL."
	@exit 1

##@ Service

up: .env ## Start the API and Qdrant in the background
	docker compose up -d --build --wait

down: ## Stop the containers (the data stays in the volume)
	docker compose down

restart: .env ## Rebuild and restart only the API
	docker compose up -d --build --wait rag-api

build: ## Build the API image
	docker compose build rag-api

logs: ## Follow the logs
	docker compose logs -f

ps: ## Show the state of the containers
	docker compose ps

##@ Development

db-only: ## Start only Qdrant
	docker compose up -d --wait qdrant

dev: .env db-only ## Run the API on this machine, with reload
	pnpm dev

dev-admin: ## Run the panel dev server (vite); the API must run too (`make dev`)
	pnpm dev:admin

check: ## Typecheck, lint and unit tests, in parallel
	@$(MAKE) -j3 typecheck lint test

typecheck:
	pnpm typecheck

lint:
	pnpm lint

test: ## Unit tests
	pnpm test

test-integration: db-only ## Tests against a real Qdrant, in temporary collections
	pnpm test:integration

##@ Release

release: ## Publish a version: make release VERSION=0.2.0 [TITLE="..."] [NOTES=file.md] [YES=1]
	@# make exports the variables given on its command line, so quotes in a title are safe.
	@scripts/release.sh publish

release-notes: ## Show the notes that would be generated from the commits
	@scripts/release.sh notes

##@ Data

backup: ## Save a snapshot of the collection to backups/
	@scripts/snapshot.sh backup

restore: ## Replace the collection with a snapshot: make restore FILE=backups/<name>
	@scripts/snapshot.sh restore "$(FILE)"
