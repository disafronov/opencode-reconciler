# Integration tests against real OpenCode

Black-box integration tests for the dispatch automations. Every scenario
starts a real OpenCode server, drives it with the real CLI, and runs the exact
automation payload that is deployed. Only the external model provider is
mocked, so no credential, paid request or network access is involved.

## Requirements

- Node.js 24 or newer (the version in the runtime image).
- OpenCode **2.5.0** on `PATH`, the pinned baseline:

  ```sh
  npm install -g @opencode/cli@2.5.0
  opencode --version
  ```

## Run

```sh
make test-integration          # node --test test/integration/*.test.js
```

The fast regression suite (`make test`) does not need OpenCode and stays
unchanged.

## Architecture

| Piece | What it is |
|---|---|
| `opencode-harness.js` | Reusable sandbox: isolated `HOME` and XDG roots, a real server handle (start/stop/crash/restart), an OpenAI-compatible mock provider, API and CLI helpers. |
| `nudger.test.js` | Nudger scenarios: completion, verification, persistence, exhaustion, new assignments, native wake, interruption, crash/restart, failed execution, ambiguous admission, pagination and the SSE log contract. |
| `runner.test.js` | Runner scenarios: explicit-ID session creation in a dedicated worktree, prompt delivery with the embedded execution contract, existing legacy worktree reuse, rolling v1 to v2 queue migration and recovery of an inactive session from the shared checkout. |

Design decisions:

- **Full isolation.** Each test gets a temporary `HOME`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` and workspace. Every
  inherited `OPENCODE_*` variable (password, session, terminal) is dropped, so
  the test never talks to the OpenCode installation that runs it.
- **Real server, loopback only.** `opencode serve --hostname 127.0.0.1 --port
  <free port>` with a throwaway `OPENCODE_PASSWORD`. Readiness is polled through
  the HTTP API, never a fixed sleep.
- **Mock only the provider.** A small `node:http` server answers
  `/v1/chat/completions` (streaming and non-streaming) with scripted replies,
  configured as an ordinary `@ai-sdk/openai-compatible` provider in
  `opencode.json`.
- **The deployed payload is the test subject.** The shell command is extracted
  from `dispatch/nudger.automation.json` exactly like the runtime would run it,
  with `{{NAME}}` parameters rendered for the sandbox. Its `opencode --server
  ... api ...` calls therefore exercise the real CLI and API.
- **Assertions on real state.** Tests read the server's session messages,
  inbox, session outcome and the on-disk Nudger and report ledgers, not just
  process exit codes or mock call counts.
- **Bounded and clean.** Every test has a timeout; teardown kills the server,
  the mock and the sandbox even after a failure.

Future Runner or Reconciler integration tests should reuse the same harness:
`sandbox(t)`, `mockProvider(t)`, `startServer(t, box)`, then render the payload
under test instead of the Nudger's.

## Pinned-version findings

These are limitations of OpenCode 2.5.0 as observed through the black box, not
test shortcuts:

- **No durable execution events are retained.** `Bus` persistence defaults to
  false and `opencode serve` never enables the server's `events.persist`
  option, so the session log endpoint replays only its `log.synced` watermark.
  The Nudger's guard against overriding a deliberate stop reads
  `session.execution.interrupted` with reason `user` from that log and cannot
  fire; after a user interrupt the next pass sends a recovery prompt. The
  `a deliberate user interrupt is recovered ...` test pins this behavior and
  the `the durable session log speaks SSE ...` test pins the empty log.
- **Inbox delivery updates reject a no-op.** Patching an inbox item to its
  current delivery returns `409 Conflict`. A pending `steer` item is therefore
  not woken by the Nudger's patch, while a queued item is woken by changing it
  to `steer` (the native-wake test covers that path).
- **Upstream restart recovery did not resume the crashed turn** in this
  setup; the Nudger's own recovery fallback is what ran after the restart. The
  crash/restart test asserts the durable ledger and attempt count, not an
  upstream path that never executed.
