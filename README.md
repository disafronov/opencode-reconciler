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
| Dispatcher | 1 minute | Delivers queued work, recovers unfinished sessions and manages worktrees. |

The reconciler runs in its own service. The other two loops use native
OpenCode automations, registered by the reconciler from the payloads in `dist/`.

Each reconciliation pass:

1. Ensures the system session exists and converges its title, agent, model and
   directory to the configured values. A session moved to another project is
   moved back to `SYSTEM_SESSION_DIRECTORY` (`/home/node/opencode-automations`
   by default) with a `steer` delivery: the move lands on the next safe step
   boundary, never mid-execution.
2. For each automation payload: creates it when missing; deletes duplicates
   with the same name; replaces it when its action, trigger, anchor session or
   automation directory differs, creating the replacement before deleting the
   old automation and carrying live state (or the existing bootstrap seed)
   forward; resumes it when not active. The automation directory check waits
   until the session is actually in the new location, so a pending move does
   not churn the registration.

On upgrade, the reconciler retires the generated standalone `nudger` on the
system session only after the combined Dispatcher is active. Dispatcher leaves
recovery to the old job until it disappears. Existing recovery ledgers and
prompt IDs remain valid. `NUDGER_INTERVAL` is obsolete. Other removed payloads
do not cause automatic deletion.

## Layout

| Path | Purpose |
|---|---|
| `reconciler.js` | One reconciliation pass (supports `--dry-run`, `--once`, `--rebuild-session`). |
| `dist/` | The assembled automation payloads (build artifact, not committed; `reconciler.js` is deployed as it is). |
| `poller/github/` | Source of the GitHub work poller (`code.js`) and its task policy (`instructions.txt`); poller backends live in their own subdirectories. |
| `dispatcher/` | Source of the queue dispatcher (`code.js`), its common execution contract (`instructions.txt`), per-event-source guidance (`sources.json`), nudge and wake prompts (`nudge.txt`, `exhausted.txt`, `wake.txt`) and the backend-specific mechanical block-watch templates (`watcher.github.js`, selected by MCP namespace prefix). |
| `lib/` | Shared automation helpers (logging, API, ledger, queue protocol). |
| `build-payload.js` | Assembles `dist/` from the sources. |
| `poller-harness.js` | Mock-based poller scenarios (loop avoidance, queueing). |
| `test/` | Regression tests for the payloads and the reconciler. |
| `test/integration/` | Black-box tests against a real OpenCode server and CLI (see its [README](test/integration/README.md)). |

## Build and test

```sh
make test                       # the poller harness and every node --test suite
make test-integration           # every black-box suite against a real OpenCode on PATH
make test-integration-general   # general suite: current OpenCode major line
make test-integration-findings  # pinned-version findings: documented minor line
make dist                       # assemble dist/ after editing a source
```

The payloads in `dist/` are build artifacts: edit the source and rebuild,
never the JSON by hand. They are not committed: the Docker build assembles
them in a builder stage, and the test targets rebuild them before running. The
reconciler picks a change up on its next pass and reseeds the automation from
its live state.

`make test` runs the poller scenario harness and the regression suite in
`test/`: it extracts the automation code from the payloads, so it covers
exactly what is deployed.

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
(`BOT_LOGIN`, `BOT_EMAIL`, `MAINTAINER_LOGIN`); everything else has a default.
It talks to the server over plain HTTP with Basic auth (user `opencode`): in
Compose the single password value lives in `.reconciler.env`, and the
reconciler receives no other credential and needs no OpenCode runtime.

## Deployment configuration

Set these in the reconciler environment (`.reconciler.env`); recreate the
reconciler to apply changed values.

### System session

The session is the execution context for the automations, so the reconciler
owns its identity and keeps it marked as untouchable. All four values have a
self-contained default and none is required:

| Variable | Default |
|---|---|
| `SYSTEM_SESSION_ID` | `ses_system` |
| `SYSTEM_SESSION_TITLE` | `System (DO NOT TOUCH)` |
| `SYSTEM_SESSION_AGENT` | `build` |
| `SYSTEM_SESSION_DIRECTORY` | `/home/node/opencode-automations` |

The title is converged through `PATCH /api/session/{id}`; the agent, model and
directory use their dedicated endpoints. The automation directory is a
dedicated location outside the workspace so project sessions can unload when
idle while the automations stay loaded; it must already exist and be writable
on the OpenCode server. After upgrading from the old dispatcher identity, the
old `ses_dispatcher` session may remain in the workspace: it is neither
migrated nor deleted. The reconciler manages only the system session.

### API transport

| Variable | Default | Purpose |
|---|---|---|
| `API_TRANSPORT` | `auto` | How the dispatcher calls the server: `auto` uses the persistent HTTP connection when `OPENCODE_PASSWORD` and worker threads exist, `cli` forces the `opencode api` CLI per call (the unit harness), `http` requires the HTTP path. |

### Block watching

| Variable | Default | Purpose |
|---|---|---|
| `BLOCK_WATCH_INTERVAL` | `10 minutes` | Interval of a dispatcher-owned `block-watch-*` automation, rendered into the dispatcher payload by the reconciler. |

### Poller work limits

| Variable | Default | Purpose |
|---|---|---:|
| `POLLER_GITHUB_MCP_SERVER` | `github` | Name of the GitHub MCP server used by the poller. |
| `POLLER_NOTIFICATION_PAGE_SIZE` | 50 | Threads requested per notification page. |
| `POLLER_MAX_NOTIFICATION_PAGES` | 2 | Notification pages listed per pass. |
| `POLLER_RUN_BUDGET_MS` | 15000 | Soft run budget in milliseconds (max 25000; the runtime hard-caps a pass at 30 seconds). |
| `POLLER_IGNORE_SEMANTIC_RELEASE_COMMENTS` | 0 | Ignore semantic-release resolution comments on completed items (`1` enables the filter). |

Optional search fallback: set `POLLER_SEARCH_ON_EMPTY_NOTIFICATIONS=1` to run
ordinary search polling when a successful notification listing returns zero
threads. The default is `0` (disabled). A nonempty listing never triggers this
fallback, even if all threads are irrelevant. Listing errors still trigger the
existing search fallback regardless of this setting.

Increasing these limits increases sequential MCP work and can reintroduce
execution timeouts. Each listing page beyond the first is only requested while
enough of the run budget remains for the sweep, so a large limit cannot spend
the whole pass on listing.

Semantic-release notes: set `POLLER_IGNORE_SEMANTIC_RELEASE_COMMENTS=1` to keep
a semantic-release resolution comment ("This issue has been resolved in
version ..." / "This PR is included in version ...") from waking a worker. The
filter matches the explicit release template only and applies only to closed
items, so an open item, a human comment, a review comment or an unknown bot
comment still triggers work; the default `0` keeps the previous behavior.

The limits bound the work, they cannot guarantee it fits the runtime's hard
30 second cap on a code action (a timed-out run persists nothing). The poller
therefore also enforces a soft run budget: once it is spent, the pass stops
starting new work and returns its progress instead - inspected items are
queued and acknowledged, uninspected notification threads stay unread for the
next run, the queue is not pruned, an unobserved review epoch or scan cursor
is kept, and a thread is never acknowledged or marked read before its work is
durable. An activity read is only started when the remaining budget can
plausibly pay for all of its calls; it is then deferred whole, never
classified from a partial view, and every skipped eyes reaction is remembered
in the state's marker list and retried. Discovery rotates across passes - the search
channels resume where the previous pass stopped - so sustained latency cannot
starve one channel forever. When a pass leaves work deferred, it records an
explicit `state.incomplete` marker (`reason`, readable `message`, `at`,
`elapsedMs`, `budgetMs`) and reports the same reason in its log and status
document; the next complete pass clears the marker. A complete pass carries no
marker at all. Every run also records bounded timing fields in the state:
`lastRunStartedAt` (epoch milliseconds), `lastRunDurationMs`, `runBudgetMs` and
`budgetExhausted` (true when the pass was cut short). They are a few small
numbers with no history, and a cut-short run reports `budgetExhausted=true` in
its `incomplete` marker, status document and failure-report prompt.

Comment mentions are found by an incremental scan with one `updated_at`
cursor per searched user scope, instead of a wall-clock overlap window. Each
processed item advances its scope cursor, so a backlog drains across passes
within the run budget, and an item at the cursor boundary is skipped without
another MCP read unless its comment count changed. Retained state migrates a
legacy `lastPoll` watermark into the per-scope cursors without dropping queued
or cached work.

### Acknowledgement markers

The eyes reaction is the only GitHub-visible sign that the poller picked a
maintainer's activity up; the Dispatcher adds none, and there is no webhook, so
the marker appears on a poller pass (every five minutes), not immediately.

The marker goes on the comment that caused the wake - a conversation comment by
its `comment_id`, an inline review comment by the id in its
`#discussion_r<id>` anchor - and on every conversation comment written since
the previous pass, so several comments between two passes are all
acknowledged. When the trigger is a review, a commit, a review request or an
item without activity yet, the marker goes on the item itself. The bot's own
activity is never acknowledged.

The trigger is the newest activity, but the bot's own reply must not swallow a
human comment that arrived before it (an active worker answers before the next
pass runs). The poller therefore keeps the newest event it handled as a
watermark in `seen` and looks back for human activity after it: a comment
hidden behind the bot's own reply still wakes the work and is acknowledged on
that comment. A state written before the watermark existed behaves like a
first sighting.

Review-thread comments come back with a string `author` and no `id`/`user`
fields (`pull_request_read` `get_review_comments`), unlike issue comments; both
shapes are normalized here and in the comment scan. Without that the bot's own
inline replies looked human and an inline mention had no comment to react to.

Markers are kept in `state.reactions` (bounded to 50, oldest dropped), not on
the queue entry: the Dispatcher may acknowledge and prune the entry before the
next pass applies a marker the budget skipped. An entry left with
`reactionPending` by an older build is migrated into the list once.

Residual limitation: a single MCP call has no timeout of its own and cannot be
cancelled from Code Mode, so the hard cap can still kill a pass inside one
call; that pass persists nothing and is simply repeated. A read whose calls
cost more than the budget keeps being deferred while latency stays that high,
but it never corrupts state, and short reads keep progressing.

A GitHub MCP rate limit (HTTP 429 or a secondary/abuse limit, whether thrown or
returned as an MCP error envelope) is an expected transient condition, not a
failure: the pass stops issuing GitHub MCP calls, keeps its progress and
persists a bounded backoff state (`rateLimit`: attempts, nextAttemptAt,
lastError). Later passes skip every GitHub MCP call until `nextAttemptAt`; the
delay doubles from 5 minutes up to 1 hour and the attempt counter is capped,
and a successful pass clears the state. No failure report is queued for a rate
limit.

## Failure reporting

The system session is the self-diagnosis console. Each automation reports its
own genuine failures directly: one actionable notification per distinct
failure, with the automation name, the failing operation, sanitized diagnostic
context and an instruction to investigate and fix or report. There is no
central collector and no cross-automation reporting. Expected conditions (lock
contention, backoff retries, normal skips) are only logged.

Dispatcher posts each notification through the OpenCode API and keeps undelivered
reports pending in separate dispatch and recovery ledgers
(`runner-reports.json`, `nudger-reports.json` in `$DISPATCH_STATE_DIR`). A
pending report is retried on later passes, even healthy ones, and moves to the
delivered fingerprints only after the delivery succeeded; identical failures
are deduplicated.

The dispatcher reaches the API over one persistent keep-alive HTTP connection
authenticated with `OPENCODE_PASSWORD`; a worker thread bridges the socket I/O
while the program stays synchronous. This replaces one `opencode` CLI process
per call (about 250 ms each): `API_TRANSPORT` selects `auto` (default, HTTP
when the password and worker threads exist), `cli` (spawn `opencode api` per
call, used by the unit harness's fake binary) or `http` (require HTTP; the
integration suite renders this so the real path is exercised).

A request that never reached the server is retried before it counts as a
failure: with the CLI, a busy server misses its short health probe or answers
it with 503; with HTTP, connection-refused/reset (a reset socket is only
retried for a read) does the same, and a 503 answer to a read is retried too.
`API_RETRY_DELAYS_MS` (default `2000,4000`) lists the waits in milliseconds
between attempts. An answered error (for example an HTTP 500) is never retried.

The GitHub poller is a code automation: a run returns at most one `send`, so
distinct failures are queued in the automation state and handed off one per
run. Unsent entries are never evicted; only the delivered fingerprints are
bounded. The runtime commits the state only after the handoff is durable: in
`anomalyco/opencode` v2.6.6, `packages/core/src/automation.ts` chains the
state-writing `complete` callback after the `sessions.synthetic` handoff is
admitted, so it runs only once the prompt is admitted. An undelivered
notification therefore stays queued and is retried instead of being marked as
reported.

## Queue and delivery

The poller queues one self-contained entry per activity: its own stamp, the
event that caused it (identity and author) and an explicit dispatch intent.
The dispatcher never re-classifies a queued entry with the newer mutable `seen`
cache - a newer bot event must not acknowledge older human work.

The dispatcher drains the queue by the age of the queued activity, not by the
order the entries were discovered: the work list starts the oldest `stamp`
first (equal stamps keep the poller and queue order), so the bounded number of
sessions started per pass goes to the oldest work even when a poller detected
newer activity first.

The poller resolves actionable notifications through the same queue when the
GitHub MCP exposes the notification tools. The phase is optional: without
those tools it falls back to search polling, and a notification is marked read
only after the run that queued its work persisted its state and only when the
listing shows no newer activity in that thread. The GitHub notifications API
has no ascending order and always answers newest first, so the poller lists a
bounded window (each page stops at a short page, the page cap ends the window)
and orders it locally: actionable threads before the ones that only need a
read marker, oldest activity first within each group. A backlog of
subscription noise therefore never spends the run budget ahead of an older
task, and the oldest unread work is queued - and dispatched - before newer
activity. Processed threads are marked read, so the window slides towards the
older threads whenever the inbox does not fit it. A pull request the bot
authored or commented in is tracked from its `author`/`comment` notification,
so a later human review or comment there wakes the worker instead of being
swept as subscription noise. Tool results are validated:
the unwrapped payload and the raw MCP result are both understood, and an
`isError` envelope is an error, never an empty list or a success. Work queued
from a notification alone stays in the queue for a bounded time (7 days) even
after the thread was marked read and while the search does not see the item
yet, so the dispatcher can still deliver it.

The dispatcher keeps a ledger (`$DISPATCH_STATE_DIR/runner.json`, by default
`/home/node/.local/state/runner.json`) mapping `<poller>|<item>` to the last
delivered stamp. Delivery is **at-least-once**: the stamp is committed only
after the prompt was accepted, so a crash in between re-delivers that activity
on the next pass (the API has no idempotency key). A missing ledger is a fresh
start; a corrupt, unreadable or wrongly shaped one aborts the pass instead of
being silently replaced. The ledger root also records the last pass timing
(`lastPassStartedAt` in epoch milliseconds and `lastPassDurationMs`) and caches
the last published acknowledgement document (`lastAck`) without per-session
duration data; an existing ledger keeps its delivered stamps while these
fields are added on the next pass. A lock-busy trigger republishes the cached
`lastAck`, so a long pass overlapping the automation interval does not hide the
previous pass's protocol line from the poller.

The same bounded retention that keeps notification-origin work also keeps any
queued work the current pass did not inspect - for example search-origin work
during a notification-only pass.

### Queue acknowledgement

Both automations keep their own state and exchange the other's automation
output to synchronize it. Each publishes one JSON protocol line as its last
output line. The runtime wraps the output itself (an exit code for a shell
automation, the delivery target for a code automation) and diagnostics may
follow, so a consumer always reads the last valid JSON line, never the whole
string.

The dispatcher is the only writer of the delivery ledger, so it publishes the
acknowledgements:

```json
{ "version": 1, "ack": { "poller-github": { "<owner>/<repo>#<n>": "<stamp>" } } }
```

Only entries that are still present in a poller queue and whose exact stamp
the ledger records as delivered are acknowledged. Each poller reads the
dispatcher's last output at the start of its next run and drops exactly the
acknowledged entries; a lock-busy dispatcher run republishes the cached
`lastAck` from the ledger so an overlapping long pass does not replace the
protocol line with an output-free run. A missing dispatcher, an unavailable
automation namespace, a truncated or stale acknowledgement all keep the
queue - an entry is never dropped without an exact key and stamp match.

The poller publishes the status of its pass:

```json
{ "version": 1, "ok": true, "stopped": false, "queueBudget": 20000 }
```

It carries only what the dispatcher needs from the poller: `ok` describes the pass
itself (a deliberate stop is not a failure), `stopped` means the poller
stopped itself, and `queueBudget` is its queue admission budget. A pass that
left work deferred also carries `incomplete` with the reason (for example
`"run budget exhausted"` or `"queue admission budget full"`) and
`budgetExhausted: true`, so the pressure report explains why the backlog was
not drained; a normal complete pass omits both fields. The dispatcher reads it
for the budget and the health of the
poller's last pass (a failed, stopped or incomplete pass is noted in the
pressure report context); the poller's state stays authoritative for the queue
itself.

The automation output is capped (32 KiB), so a large acknowledgement set is
published in rotating slices (30 000-byte budget): the rotation cursor is kept
in the dispatcher ledger, so every poller is served across runs and none starves.
The poller publishes its admission budget as `state.queueBudget` (and in its
status); the dispatcher reports queue pressure to the system session at 80%
(warning) and 90% (critical) of it, deduplicated by level and the oldest
delivered entry so a changing queue size does not wake the session every
minute.

### Queue contract versions

Pollers own external-system event interpretation, assignment policy, task
context, and source-specific reporting. GitHub policy (including PR closing
keywords) lives in `poller/github/instructions.txt`. Dispatcher owns generic
execution and isolation; its common execution contract lives in
`dispatcher/instructions.txt` and the per-event-source guidance in
`dispatcher/sources.json`. The texts are embedded at build time. The dispatcher's final verification prompt asks for a single machine-readable
JSON result with the root key `dispatcher`. Only two statuses exist:
`completed` and `blocked`. A `completed` result is structurally accepted and
ends automatic recovery for that assignment; the dispatcher does not verify
worktree or forge evidence (the session verifies its own work). A `blocked`
result must carry a non-empty `blocked` list of machine-checkable items, each
object `{ mcp, path, type, number }`, with `type` kept opaque for the MCP
adapter. Waiting for a human keeps the session active through OpenCode's own
question/form mechanism, so it never reaches the inactive-session result path. Missing or invalid results on inactive sessions are
nudged with the validation error and the contract example, regardless of the
turn outcome (`succeeded`, `failed`, `interrupted`).

Contract v2 adds `contractVersion: 2` and `ticketType: "issue" | "pr"`. The
existing key, stamp, event, repo, number, directory, title and text remain.
GitHub Poller rebuilds v1 generated prompts in its retained queue (including
old review entries without text), preserving all activity identity and
delivery stamps, even on a search failure. Dispatcher leaves unversioned work
pending until its producer migrates it; no legacy policy parsing or
acknowledgement occurs in Dispatcher. Explicit no-dispatch entries keep their
previous acknowledgement semantics. During rollout prefer replacing Dispatcher
before Poller, or pausing Dispatcher while both payloads are replaced; the old
Dispatcher does not enforce v2.

Contract v3 (`contractVersion: 3`) addresses the automation output limit: the
repeated GitHub policy leaves every entry. `entry.text` is the ticket-specific
prompt and `entry.policyId` names the policy version it was queued under;
`state.policy` holds the current text and `state.policies` keeps an older
version while a queued entry still references it, so a policy update never
rewrites the prompt of already queued work. The Dispatcher resolves the policy per
entry and appends it, then its execution contract, at delivery; an explicit
`policyId` that cannot be resolved is reported and the entry stays pending
instead of silently using a different policy. The Poller migrates a v2 entry
only when its text ends with exactly the current policy, preserving the key,
stamp, event, reaction metadata and the prompt itself; an entry carrying a
different policy stays v2 and is delivered unchanged. Replace the Dispatcher
(which accepts both v2 and v3) before deploying this Poller: an old Dispatcher
leaves v3 entries pending, so nothing is delivered twice or lost, and a new
Dispatcher still delivers v2.

## Automation output budget

OpenCode rejects a code automation whose returned value exceeds 32768 UTF-8
bytes of JSON (the state wrapper, the queue and the optional failure handoff
all count). The GitHub Poller therefore fits its complete result into 32000
bytes:

- the policy is stored once, not once per entry (v3);
- carried discovery candidates keep only the fields `trackItem` reads back;
- delivered-report fingerprints, the dedup/notification caches and the
  acknowledgement marker list are bounded (oldest activity first) and a failure
  backlog is handed off in combined prompts instead of being dropped;
- the queue applies backpressure: a pass that cannot persist a new entry
  defers the item (no seen stamp, no queue entry, no notification
  acknowledgement) and retries it after the Dispatcher drained work.

Undelivered queue entries and failure reports are never discarded to fit.
When a legacy persisted state still exceeds the budget after every reduction,
the Poller returns no state at all - the runtime keeps the previous one
untouched, so nothing is dropped or acknowledged - and stops the automation
(`done`) with a report to the system session. The Dispatcher keeps draining the
stopped automation's durable queue; once it fits, the operator recreates the
automation with that live state as the bootstrap seed, and the Dispatcher ledger
prevents a second delivery of an already delivered stamp. The runtime never
receives an oversized value.

## Session and worktree lifecycle

The dispatcher owns both provisioning and cleanup. It uses Linux abstract-namespace
socket locks to serialize passes and coordinate worktree operations. The
kernel releases the locks when the holder exits; there is no stale-lock
takeover.

Every pass also converges the automation location project config,
`<SYSTEM_SESSION_DIRECTORY>/opencode.jsonc` (default
`/home/node/opencode-automations`). It sets
`experimental.location_idle_timeout: false`: both automations execute their
code actions in that location, and an idle unload closes the location's
permission service, so a code action that overlaps the unload fails its next
nested tool call with `Permission.DeclinedError`. The workspace project config
is not touched, so sessions in workspace projects follow the normal idle
timeout. A missing or differing config file is replaced atomically, a current
file is left untouched, and a write failure is reported to the system session
without failing the pass.

On upgrade from a dispatcher that pinned the workspace project config, remove the
previously generated `<workspace>/opencode.jsonc` once the new Dispatcher is
active; otherwise workspace projects keep the disabled idle timeout.

Before delivering to an existing inactive session, the dispatcher switches the
session to the current default model when its stored model differs. A session
keeps the model it was created with, and an unavailable model otherwise makes
every later turn fail with `provider.no-route`.

Dispatcher uses the source-scoped deterministic session ID, not a display title,
for active-session ownership. It validates a real linked worktree against the
repository, managed roots and complete session inventory before delivery. An
existing session keeps its verified legacy worktree. New worktrees use a
source-scoped branch and directory derived from session identity. A session's
own source-scoped worktree stays its own even when another root session (for
example a plugin's auxiliary capture session) shares the directory; any other
shared directory still belongs to its other root session. An existing
session whose directory is not a dedicated worktree is recovered by moving it
into one; an active session is never moved and recovers after it idles. A
legacy worktree without its session is never discarded blindly: unfinished
work (dirty files or unpushed commits) is adopted by the new session, live
processes or unknown safety defer the item, and only a provably clean, fully
pushed worktree is removed. A legacy worktree owned by another session is
neither adopted nor removed: it is left untouched and the ticket proceeds in
its own source-scoped worktree. The old directory is always left untouched,
and a failed checkout/worktree validation never falls back to the shared
checkout or acknowledges the activity. Failures are reported to the system
session; pending work remains retryable.

At the start of a pass, the dispatcher lists sessions, cleans orphan worktrees
under its managed roots and removes inactive dispatcher-owned ticket sessions
older than seven days. Cleanup reads the complete cursor-paginated session
inventory and fails closed on a failed or malformed page, an invalid cursor or
a malformed session entry; a complete listing without the system session is
treated the same way. Ownership is compared on canonical (`realpath`)
directories and revalidated right before a removal. A worktree that is dirty,
has unpushed commits or has live processes inside it is kept - processes are
never killed - and removal uses `git worktree remove` without `--force`, so git
itself refuses a worktree that changed after the check. Git also refuses any
worktree that ever initialised a submodule, even a clean one; for that refusal
only, the dispatcher re-runs the keep checks and retries the removal with
`--force`, so a clean submodule worktree does not leak forever.

Dispatcher checks for recovery on every pass, even without a poller. It skips
sessions removed or dispatched in the same pass. It inspects dispatcher-owned
sessions page by page, newest message first, and stops at the newest dispatched
task message: nothing older can change a recovery decision, so a long history
does not cost one API call per page. Assignments delivered by the dispatcher carry
a `metadata.dispatch` tag; prompts delivered before the tag existed are
recognized by the embedded execution-contract heading. A newer direct user
message is interactive human conversation, not an assignment: recovery pauses
for that session until a new dispatched assignment arrives, without consuming
the recovery budget. Active sessions (present in `/api/session/active`,
including pending human questions/forms) are never touched. For inactive
sessions the turn outcome is ignored: a valid `completed` JSON result stops
recovery for the assignment, a valid `blocked` result creates dispatcher-owned
watchers, and any missing or invalid result is nudged. A settled assignment
(`completed` or `exhausted`) or a blocked one records the session's
`time.updated` revision (`observedUpdated`) and is not read again while the
inventory - whose listing does not boot a Location - shows the same revision,
so the pass does not reread every waiting or historical session forever. A wake
prompt clears that mark so the woken session is inspected on the next pass; a
newly dispatched assignment drops the previous recovery record, and any newer
session activity reopens the session for one inspection. Each inspection asks
for active sessions once before acting and once before applying a result
instead of on every step.

### Dispatcher-owned block watching

The dispatcher creates and owns the `block-watch-*` automations from the
validated `dispatcher.blocked` list; sessions only return data and never
generate automation code. One central watcher is created per MCP server, named
`block-watch-<mcp>` and anchored to the system session so its code action runs
in the always-loaded automation location - never in a blocked session's
Location, which would boot that worktree's plugins, LSP and MCP servers on
every tick. The blocked items (session id, baseline block time and blockers)
travel in the automation `args`, and a backend-specific static mechanical
code-action template is selected by the blocker's MCP namespace prefix. The
template is bound to the configured MCP server name
(`POLLER_GITHUB_MCP_SERVER`, default `github`); the watch interval
(`BLOCK_WATCH_INTERVAL`, default `10 minutes`) and expiry are deployment
parameters. The GitHub template (`dispatcher/watcher.github.js`) runs with no
model: it derives `owner`/`repo` from each blocker, reads each item through
the GitHub MCP `issue_read` tool and records the sessions whose every item is
`state: "closed"` with `closed_at` at or after the baseline in its `state`. A
merged pull request is closed; a closure before the block is ignored, so
re-blocking on an already resolved item cannot loop. Adding another MCP
backend requires only its watcher template file and one entry in the
dispatcher's prefix mapping.

The watcher never sends a prompt. The dispatcher reads the reported
resolutions and delivers one wake prompt per blocked record itself
(`metadata.blockWatch`), so resuming a session stays an explicit dispatcher
action. The session re-reads the assignment and returns the next dispatcher
JSON result. The ledger records the wake message id and clears it when a new
blocked result arrives. The dispatcher converges watcher automations against
the recovery ledger: it keeps a matching active watcher, replaces mismatched
or finished ones, deletes watchers with no blocked items (including legacy
per-session `block-watch-<sessionID>` automations), defers a wake while the
session is active or skipped, and reuses the durable wake prompt id on retry.
Watcher errors are reported to the system session and retried on the next
pass. The dispatcher never inspects GitHub itself.
`NUDGER_MAX_RECOVERY_PROMPTS` defaults to 3; set it in the reconciler
environment, with 0 disabling extra prompts. Exhaustion is persisted per
assignment in `nudger.json` and reported once to the system session; new
assignments get a fresh budget. Text templates live in `dispatcher/` and are
embedded only during payload generation.

## Tool registration

The GitHub poller registers its core tools by default. Set
`DISPATCH_GITHUB_NOTIFICATIONS=1` when the GitHub MCP server exposes both
`list_notifications` and `dismiss_notification`. Set this flag in the Compose
project environment and recreate the reconciler. OpenCode validates all
referenced tools when it registers an automation; a dispatcher-created
`block-watch-*` automation references the GitHub MCP `issue_read` tool under
`POLLER_GITHUB_MCP_SERVER` (default `github`) and a creation failure is
reported to the system session and retried on the next pass.

## Release

Commits follow [Conventional Commits](https://www.conventionalcommits.org/);
the `Semantic` workflow derives the version and the changelog, and the `Docker`
workflow publishes the matching image tags.
