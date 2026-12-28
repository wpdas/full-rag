.DEFAULT_GOAL := help
.PHONY: help up down restart build logs ps db-only dev dev-admin check typecheck lint test test-integration backup restore restore-keys install-cli uninstall-cli release release-notes

help: ## Show this list
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  %-18s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

.env:
	@echo "Missing .env. Run: cp .env.example .env, then set EMBEDDING_BASE_URL."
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

backup: ## Save a snapshot of the collection, and the keys file, to backups/
	@scripts/snapshot.sh backup

restore: ## Replace the collection with a snapshot (the keys are not changed): make restore FILE=backups/<name>
	@scripts/snapshot.sh restore "$(FILE)"

restore-keys: ## Replace the API keys with a backup: make restore-keys FILE=backups/keys_<date>.json
	@scripts/snapshot.sh restore-keys "$(FILE)"

##@ Command

install-cli: ## Link the fullrag command into ~/.local/bin (BIN_DIR to choose the folder)
	@scripts/install-cli.sh install

uninstall-cli: ## Remove the fullrag link
	@scripts/install-cli.sh uninstall
