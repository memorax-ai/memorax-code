.PHONY: lint test test-ts test-adapter-common test-shared-skill test-marketplace test-codex-adapter test-claude-adapter test-claude-e2e test-dsh-adapter test-dsh-e2e test-opencode-adapter test-opencode-e2e test-codebuddy-adapter test-codebuddy-e2e test-trae-adapter test-cursor-adapter test-qoder-adapter test-antigravity-adapter test-pi-adapter test-npm-package docs-check npm-package-build npm-package-check npm-publish-dry-run release-version-check clean

NPM ?= npm

# Several npm test files install real packages and stage complete Hook trees.
# On macOS, running one copy per CPU can exhaust the fixture deadlines.
ifeq ($(shell uname -s),Darwin)
NPM_TEST_OPTIONS := --test-concurrency=2
endif

test: release-version-check test-ts test-npm-package

test-ts:
	$(NPM) ci --prefix packages/ts/memorax-code-backend
	$(NPM) run typecheck --prefix packages/ts/memorax-code-backend
	$(NPM) test --prefix packages/ts/memorax-code-backend
	$(MAKE) test-adapter-common
	$(MAKE) test-shared-skill
	$(MAKE) test-marketplace
	$(MAKE) test-codex-adapter
	$(MAKE) test-claude-adapter
	$(MAKE) test-dsh-adapter
	$(MAKE) test-opencode-adapter
	$(MAKE) test-codebuddy-adapter
	$(MAKE) test-trae-adapter
	$(MAKE) test-cursor-adapter
	$(MAKE) test-qoder-adapter
	$(MAKE) test-antigravity-adapter
	$(MAKE) test-pi-adapter

test-adapter-common:
	node --test "packages/ts/memorax-code-adapter-common/test/**/*.test.mjs"

test-shared-skill:
	node --test "test/shared-skill/**/*.test.mjs"

test-marketplace:
	node --test "test/marketplace/**/*.test.mjs"

test-codex-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-codex-adapter

test-claude-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-claude-adapter

test-claude-e2e: npm-package-check
	node scripts/ci/claude/claude-e2e.mjs

test-dsh-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-dsh-adapter

test-dsh-e2e:
	node scripts/dsh-npm-package-e2e.mjs

test-opencode-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-opencode-adapter

test-codebuddy-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-codebuddy-adapter

test-codebuddy-e2e: npm-package-check
	node scripts/ci/codebuddy-workbuddy/codebuddy-e2e.mjs

test-trae-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-trae-adapter

test-cursor-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-cursor-adapter

test-qoder-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-qoder-adapter

test-antigravity-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-antigravity-adapter

test-pi-adapter:
	$(NPM) test --prefix packages/ts/memorax-code-pi-adapter

test-opencode-e2e: npm-package-check
	node scripts/ci/opencode/opencode-e2e.mjs

test-npm-package:
	$(NPM) ci --prefix packages/ts/memorax-code-backend
	node --test $(NPM_TEST_OPTIONS) packages/npm/memorax-code/test/*.test.mjs scripts/check-local-trace-only.test.mjs scripts/ci/dsh/*.test.mjs
	node scripts/check-local-trace-only.mjs

lint:
	$(NPM) run build --prefix packages/ts/memorax-code-backend
	node --test packages/ts/memorax-code-backend/test/architecture/floating-promises.test.mjs packages/ts/memorax-code-backend/test/architecture/source-boundaries.test.mjs
	@if [ -x packages/ts/memorax-code-backend/node_modules/.bin/eslint ]; then \
		packages/ts/memorax-code-backend/node_modules/.bin/eslint .; \
	elif command -v eslint >/dev/null 2>&1; then eslint .; fi

docs-check:
	node --test scripts/check-docs.test.mjs
	node scripts/check-docs.mjs
	scripts/check-readme-sync.sh
	@if command -v typos >/dev/null 2>&1; then typos; fi

npm-package-build: release-version-check
	scripts/npm-package-build.sh

npm-package-check: release-version-check
	scripts/npm-package-check.sh

release-version-check:
	node scripts/sync-release-version.mjs --check

npm-publish-dry-run:
	scripts/npm-publish-dry-run.sh

clean:
	rm -rf packages/ts/memorax-code-backend/node_modules packages/ts/memorax-code-backend/dist
	find . -name '__pycache__' -type d -prune -exec rm -rf {} +
