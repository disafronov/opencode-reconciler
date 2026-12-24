.PHONY: test test-suite test-integration test-integration-general test-integration-findings harness dist

dist: ## Assemble the deployment bundle in dist/ from the sources
	node build-payload.js

test: dist ## Run every test suite
	node poller-harness.js
	node --test test/*.test.js

test-suite: dist ## Run the regression test suite only
	node --test test/*.test.js

test-integration: dist ## Run every black-box integration suite against a real OpenCode on PATH
	node --test test/integration/*.test.js test/integration/findings/*.test.js

test-integration-general: dist ## Run the general integration suite (current OpenCode major line)
	node --test test/integration/*.test.js

test-integration-findings: dist ## Run the pinned-version findings (documented OpenCode minor line)
	node --test test/integration/findings/*.test.js

harness: dist ## Run the poller scenario harness only
	node poller-harness.js
