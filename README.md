# opencode-reconciler

Automation for an [OpenCode](https://opencode.ai) integration worker: one
reconciler service and the two native automations it keeps registered, all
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
| Runner | 1 minute | Delivers queued work, recovers unfinished sessions and manages worktrees. |

The reconciler runs in its own service. The other two loops use native
OpenCode automations, registered by the reconciler from the payloads it finds
next to itself in `/srv` (the bundle in `dist/`). [`dispatch/README.md`](dispatch/README.md)
documents the session identity, failure reporting, queue and delivery guarantees.

## Layout

| Path | Purpose |
|---|---|
| `reconciler.js` | One reconciliation pass (supports `--dry-run`, `--once`, `--rebuild-session`). |
| `dist/` | The assembled automation payloads (build artifact, not committed; `reconciler.js` is deployed as it is). |
| `poller/github/` | Source of the GitHub work poller (`code.js`) and its task policy (`instructions.txt`); poller backends live in their own subdirectories. |
| `runner/` | Source of the queue runner (`code.js`) and its execution and recovery templates. |
| `lib/` | Shared automation helpers (logging, API, ledger, queue protocol). |
| `build-payload.js` | Assembles `dist/` from the sources. |
| `poller-harness.js` | Mock-based poller scenarios (loop avoidance, queueing). |
| `test/` | Regression tests for the payloads and the reconciler. |
| `test/integration/` | Black-box tests against a real OpenCode server and CLI (see its [README](test/integration/README.md)). |

## Build and test

```sh
make test          # the poller harness and every node --test suite
make test-integration  # black-box tests against a real OpenCode 2.5.0 on PATH
make dist          # assemble dist/ after editing a source
```

The payloads in `dist/` are build artifacts: edit the source and rebuild, never
the JSON by hand. They are not committed: the Docker build assembles them in a
builder stage, and the test targets rebuild them before running.

## Docker image

```sh
docker build -t opencode-reconciler .
docker run --rm \
  -e OPENCODE_SERVER=http://opencode:4096 \
  -e OPENCODE_PASSWORD=... \
  -e BOT_LOGIN=... -e BOT_EMAIL=... -e MAINTAINER_LOGIN=... \
  opencode-reconciler
```

The image is built in two stages: a builder assembles the automation payloads
in `dist/` from the sources, and the runtime stage installs the reconciler
separately in `/app` and the payloads in `/srv`, with the reconciler as its
entrypoint, on top of Node; it runs as the unprivileged `node` user. The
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
