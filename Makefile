.PHONY: test test-suite harness payload

test: ## Run every test suite
	node poller-harness.js
	node --test test/*.test.js

test-suite: ## Run the regression test suite only
	node --test test/*.test.js

harness: ## Run the poller scenario harness only
	node poller-harness.js

payload: ## Regenerate the automation payloads in dispatch/
	node build-payload.js
