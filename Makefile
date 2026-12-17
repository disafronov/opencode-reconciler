.PHONY: test test-suite test-integration harness dist

dist: ## Assemble the deployment bundle in dist/ from the sources
	node build-payload.js

test: dist ## Run every test suite
	node poller-harness.js
	node --test test/*.test.js

test-suite: dist ## Run the regression test suite only
	node --test test/*.test.js

test-integration: dist ## Run the black-box integration suite against a real OpenCode (v2.5.0 pinned in CI)
	node --test test/integration/*.test.js

harness: dist ## Run the poller scenario harness only
	node poller-harness.js
