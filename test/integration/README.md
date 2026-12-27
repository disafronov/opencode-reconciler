# Integration tests against real OpenCode

Black-box integration tests for the dispatch automations. Every scenario
starts a real OpenCode server, drives it with the real CLI, and runs the exact
automation payload that is deployed. Only the external model provider is
mocked, so no credential, paid request or network access is involved.

## Requirements

- Node.js 26 or newer (the version in the runtime image).
- OpenCode on `PATH`: the general suite follows the current major line, and
  the pinned-version findings follow the documented minor line. Install the
  range under test:

  ```sh
  npm install -g '@opencode/cli@^2'      # general suite, latest 2.x
  npm install -g '@opencode/cli@~2.6'    # pinned-version findings, latest 2.6.x
  opencode --version
  ```

## Run

```sh
make test-integration           # every integration suite: both groups below
make test-integration-general   # general suite: current major line
make test-integration-findings  # pinned-version findings: documented minor line
```

The fast regression suite (`make test`) does not need OpenCode and stays
unchanged.

## Architecture

| Piece | What it is |
|---|---|
| `opencode-harness.js` | Reusable sandbox: isolated `HOME` and XDG roots, a real server handle (start/stop/crash/restart), an OpenAI-compatible mock provider, API and CLI helpers. |
| `nudger.test.js` | Dispatcher recovery scenarios: completion, verification, persistence, exhaustion, new assignments, native wake, failed execution, ambiguous admission and pagination. |
| `dispatcher.test.js` | Dispatcher scenarios: explicit-ID session creation in a dedicated worktree, prompt delivery with the embedded execution contract, existing legacy worktree reuse, rolling v1 to v2 queue migration and recovery of an inactive session from the shared checkout. |
| `dispatcher-upgrade.test.js` | Reconciles a legacy Dispatcher and Nudger into one active Dispatcher twice against the real API. |
| `automation-output.test.js` | Automation state retention: a terminal `done` without new state keeps the previous state. |
| `findings/pinned-version.test.js` | Pinned-version findings: the output boundary and the 32000-byte poller budget, the inbox no-op, the deliberate interrupt, crash/restart recovery and the empty execution log. |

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
  from `dist/dispatcher.automation.json` exactly like the runtime would run it,
  with `{{NAME}}` parameters rendered for the sandbox. Its `opencode --server
  ... api ...` calls therefore exercise the real CLI and API.
- **Assertions on real state.** Tests read the server's session messages,
  inbox, session outcome and the on-disk recovery and report ledgers, not just
  process exit codes or mock call counts.
- **Bounded and clean.** Every test has a timeout; teardown kills the server,
  the mock and the sandbox even after a failure.

Future Dispatcher or Reconciler integration tests should reuse the same harness:
`sandbox(t)`, `mockProvider(t)`, `startServer(t, box)`, then render the payload
under test.

## Pinned-version findings

These are limitations of the OpenCode server as observed through the black
box, not test shortcuts. The findings tests live in
`findings/pinned-version.test.js` and run against the documented minor line
(`2.6.x`); the general suite runs against the current major line (`2.x`). The
findings held identically across the tested 2.5.1 and 2.6.6 releases.

- **No durable execution events are retained.** `Bus` persistence defaults to
  false and `opencode serve` never enables the server's `events.persist`
  option, so the session log endpoint replays only its `log.synced` watermark.
  Dispatcher's guard against overriding a deliberate stop reads
  `session.execution.interrupted` with reason `user` from that log and cannot
  fire. What remains observable is settlement: the interrupt endpoint settles
  the turn (idle newer than busy, outcome `interrupted`), while a crash or
  shutdown leaves the execution claim unsettled (busy newer than idle, no idle
  marker). Dispatcher therefore preserves a settled interrupt as a deliberate
  stop and still recovers an unsettled one. The
  `a deliberate user interrupt is preserved ...` and
  `a turn killed mid-execution is recovered ...` tests pin this behavior, and
  the `the durable session log speaks SSE ...` test pins the empty log.
- **Inbox delivery updates reject a no-op.** Patching an inbox item to its
  current delivery returns `409 Conflict`. A pending `steer` item is therefore
  not woken by a patch at all, while a queued item is woken by changing it to
  `steer` (the native-wake test covers that path). Dispatcher skips the
  rejected mutation for an already-steering item and leaves the item to its
  own delivery.
- **`opencode serve` does not run upstream restart recovery.** The server has
  a boot sweep that resumes sessions whose execution claim was never released
  (`SessionRestart.resumeSuspendedSessions`), but it is installed only when the
  process runs with the managed-server lifecycle: plain `opencode serve` (and
  the `--standalone` client) skip it, while `opencode serve --service` enables
  it. In this harness, a turn killed by a crash stays interrupted until the
  Dispatcher prompts it again; the crash/restart tests assert the durable ledger
  and attempt count, not an upstream path that did not execute. A deployment
  that wants native restart continuity must run the server in service mode.
- **A code automation's output is capped at 32768 UTF-8 bytes.** The complete
  JSON return value is measured, state wrapper and `send` included: exactly
  32768 is accepted, 32769 is rejected, and multibyte text is rejected on bytes,
  not UTF-16 code units. `findings/pinned-version.test.js` pins the boundary
  and the 32000-byte poller budget. The scheduler's minimum `every` interval is
  15 seconds, so an automation scenario needs at least one such period.

