// Single source of truth for the sandbox identities shared by the tests and
// the poller harness.
//
// These are test values, not deployment credentials: the suites render them
// into the automation payloads or start a loopback server with them. Change a
// value here once and every suite follows.
"use strict";

const BOT_LOGIN = "disafronov-bot";
const BOT_EMAIL = "367550453+disafronov-bot@users.noreply.github.com";
const MAINTAINER_LOGIN = "disafronov";
const OPENCODE_PASSWORD = "test-password";

// Mandatory deployment parameters in the shape the payload renderers expect.
// The sandbox runs the dispatcher against the CLI stand-in, never HTTP.
const TEST_PARAMETERS = { BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN, API_TRANSPORT: "cli" };

module.exports = { BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN, OPENCODE_PASSWORD, TEST_PARAMETERS };
