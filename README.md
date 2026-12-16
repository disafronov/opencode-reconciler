# opencode-reconciler

Automation for an [OpenCode](https://opencode.ai) integration worker: one
reconciler service and the three native automations it keeps registered, all
developed and tested here. The reconciler is published as a standalone Docker
image, `ghcr.io/disafronov/opencode-reconciler`, so a deployment only mounts
configuration and consumes the image.

No dispatcher plugin is required: the desired state is a system session plus
automation payloads, managed externally through the OpenCode CLI/API.

## Control loops

| Component | Interval | Purpose |
|---|---|---|
| Reconciler | 60 seconds (`RECONCILE_INTERVAL`) | Converges the system session and automation definitions. |
| GitHub poller | 5 minutes | Detects GitHub activity and queues work. |
| Runner | 1 minute | Delivers queued work, provisions worktrees and performs cleanup. |
| Nudger | 10 minutes | Nudges recently stopped ticket sessions without a detected result or conclusion. |

The reconciler runs in its own service. The other three loops use native
OpenCode automations, registered by the reconciler from the payloads in
[`dispatch/`](dispatch/README.md). That directory documents the session
identity, failure reporting, queue and delivery guarantees.

## Layout

| Path | Purpose |
|---|---|
| `dispatch/reconciler.js` | One reconciliation pass (supports `--dry-run`, `--once`, `--rebuild-session`). |
| `dispatch/*.automation.json` | Generated automation payloads (build artifacts, not committed; generated into the image and by the test targets). |
| `poller/github/` | Source of the GitHub work poller (`code.js`) and its task policy (`instructions.txt`); poller backends live in their own subdirectories. |
| `runner/` | Source of the queue runner (`code.js`) and its final-response contract (`instructions.txt`). |
| `nudger/` | Source of the session nudger (`code.js`) and its recovery texts. |
| `lib/` | Shared automation helpers (logging, API, ledger). |
| `build-payload.js` | Generates the payloads in `dispatch/` from the sources. |
| `poller-harness.js` | Mock-based poller scenarios (loop avoidance, queueing). |
| `test/` | Regression tests for the payloads, the reconciler and github-extra. |
| `test/integration/` | Black-box tests against a real OpenCode server and CLI (see its [README](test/integration/README.md)). |
| `github-extra/` | Generator and OpenAPI subset of the optional invitations MCP backend. |

## Build and test

```sh
make test          # the poller harness and every node --test suite
make test-integration  # black-box tests against a real OpenCode 2.5.0 on PATH
make payload       # regenerate dispatch/*.automation.json after editing a source
```

The payloads are build artifacts: edit the source and regenerate, never the
JSON by hand. They are not committed: the Docker build generates them in a
builder stage, and the test targets regenerate them before running.

## Docker image

```sh
docker build -t opencode-reconciler .
docker run --rm \
  -e OPENCODE_SERVER=http://opencode:4096 \
  -e OPENCODE_PASSWORD=... \
  -e BOT_LOGIN=... -e BOT_EMAIL=... -e MAINTAINER_LOGIN=... \
  opencode-reconciler
```

The image is built in two stages: a builder generates the automation payloads
from the sources, and the runtime stage carries only `reconciler.js` and those
payloads on top of Node; it runs as the unprivileged `node` user. The
[`Docker`](.github/workflows/docker.yml) workflow publishes it to GHCR on pull
requests and release tags.

The reconciler needs `OPENCODE_PASSWORD` plus the identity parameters
(`BOT_LOGIN`, `BOT_EMAIL`, `MAINTAINER_LOGIN`); `SYSTEM_SESSION_*` and
`DISPATCH_*` variables have defaults and are documented in
[`dispatch/README.md`](dispatch/README.md).

## Release

Commits follow [Conventional Commits](https://www.conventionalcommits.org/);
the `Semantic` workflow derives the version and the changelog, and the `Docker`
workflow publishes the matching image tags.
