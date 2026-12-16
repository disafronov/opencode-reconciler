.PHONY: test test-suite test-integration harness payload

test: ## Run every test suite
	node poller-harness.js
	node --test test/*.test.js

test-suite: ## Run the regression test suite only
	node --test test/*.test.js

test-integration: ## Run the black-box integration suite against a real OpenCode (v2.5.0 pinned in CI)
	node --test test/integration/*.test.js

harness: ## Run the poller scenario harness only
	node poller-harness.js

payload: ## Regenerate the automation payloads in dispatch/
	node build-payload.js
