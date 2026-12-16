.PHONY: test test-suite test-integration harness payload

payload: ## Regenerate the automation payloads in dispatch/ from the sources
	node build-payload.js

test: payload ## Run every test suite
	node poller-harness.js
	node --test test/*.test.js

test-suite: payload ## Run the regression test suite only
	node --test test/*.test.js

test-integration: payload ## Run the black-box integration suite against a real OpenCode (v2.5.0 pinned in CI)
	node --test test/integration/*.test.js

harness: payload ## Run the poller scenario harness only
	node poller-harness.js
