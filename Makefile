SHELL := /bin/bash
.SHELLFLAGS := -Eeuo pipefail -c

.DEFAULT_GOAL := help

PNPM := pnpm

BIOME_SCOPE ?= package.json biome.json knip.json tsconfig.json $(wildcard vitest.config.*.ts) $(wildcard src) $(wildcard __tests__)

.PHONY: help
help: ## Show available targets
	@awk '/^[a-zA-Z0-9_-]+:.*##/ { \
		printf "%-25s # %s\n", \
		substr($$1, 1, length($$1) - 1), \
		substr($$0, index($$0, "##") + 3) \
	}' $(MAKEFILE_LIST)

.PHONY: init
init: ## Install locked development dependencies
	$(PNPM) install --frozen-lockfile

.PHONY: format
format: ## Format project files with Biome
	$(PNPM) exec biome check --write $(BIOME_SCOPE)

.PHONY: check-biome
check-biome:
	$(PNPM) exec biome check $(BIOME_SCOPE)

.PHONY: check-typescript
check-typescript:
	$(PNPM) exec tsc --noEmit -p tsconfig.json

.PHONY: check-knip
check-knip:
	$(PNPM) exec knip

.PHONY: check
check: check-biome check-typescript check-knip ## Run formatting, TypeScript, and Knip checks

.PHONY: test-unit
test-unit:
	$(PNPM) exec vitest run --config vitest.config.unit.ts

.PHONY: test-integration
test-integration:
	$(PNPM) exec vitest run --config vitest.config.integration.ts

.PHONY: test
test: test-unit ## Run deterministic unit then integration suites
	@$(MAKE) test-integration

# [tag:exa_live_opt_in] Require explicit intent and inherited credentials before
# invoking the isolated, potentially billable live suite.
.PHONY: test-live
test-live: ## Run one opt-in live Exa acceptance request
	@if [[ "$${PI_EXA_LIVE:-}" != "1" ]]; then printf '%s\n' "Set PI_EXA_LIVE=1 to run live Exa acceptance." >&2; exit 1; fi
	@key="$${EXA_API_KEY:-}"; if [[ -z "$${key//[[:space:]]/}" ]]; then printf '%s\n' "Set a nonblank EXA_API_KEY to run live Exa acceptance." >&2; exit 1; fi
	$(PNPM) exec vitest run --config vitest.config.live.ts

# [tag:exa_live_opt_in] Contents acceptance has its own dual-guarded target so
# it cannot run with deterministic or search-live suites.
.PHONY: test-live-contents
test-live-contents: ## Run one opt-in live Exa contents acceptance request
	@if [[ "$${PI_EXA_LIVE:-}" != "1" ]]; then printf '%s\n' "Set PI_EXA_LIVE=1 to run live Exa contents acceptance." >&2; exit 1; fi
	@key="$${EXA_API_KEY:-}"; if [[ -z "$${key//[[:space:]]/}" ]]; then printf '%s\n' "Set a nonblank EXA_API_KEY to run live Exa contents acceptance." >&2; exit 1; fi
	$(PNPM) exec vitest run --config vitest.config.live-contents.ts
