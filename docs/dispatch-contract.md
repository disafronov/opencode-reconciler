# Dispatch contract and invariants

Status: agreed requirements and invariants, implemented by the dispatcher
automation, pollers, reconciler and the session result contract.

## Scope

- Primary requirement: work on tickets from external hostings (GitHub, GitLab
  and similar), with a source adapter per hosting.
- No external dispatcher service: dispatch state and logic stay inside
  OpenCode. The reconciler only converges the system session and automation
  definitions.
- No business-logic plugin that owns queues or session state. Any OpenCode
  plugin is at most a thin local hook/tool layer.
- Ownership stays with OpenCode-native components:
  - `reconciler` converges desired state only;
  - `poller-<forge>` turns external events into queued work;
  - `dispatcher` is the dispatcher: sessions, worktrees, delivery, recovery,
    cleanup and block-watch automations;
  - sessions execute ticket work and report a structured result.

## Dispatcher state machine

For a dispatcher-owned session there are exactly three states:

1. **active** (present in `/api/session/active`) -> skip. Never touch it.
2. **completed** (valid `dispatcher` result with `status: "completed"`) ->
   accept and stop touching the session for this assignment. The dispatcher
   does not verify whether the work is actually complete: the session/model is
   responsible for verifying its own work before emitting `completed`;
   acceptance is structural only.
3. **blocked** (valid `dispatcher` result with `status: "blocked"` and a
   non-empty machine blocker list) -> the dispatcher itself creates and owns the
   watchers; recovery pauses until a wake, then the state machine runs again.

Anything else is not a state: no result, malformed JSON, validation failure,
empty/invalid blocker list, failed or interrupted run without a valid result,
or any other unacceptable outcome -> the model is nudged with a recovery
prompt naming the problem and showing the expected JSON. Repeated failures
consume the recovery budget and end in exhaustion/reporting. A `completed`,
exhausted or `blocked` record remembers the session's `time.updated` revision
(`observedUpdated`); while the session inventory reports the same revision the
dispatcher does not read the session again. A wake prompt clears that mark so
the woken session is inspected next pass; delivery of a new assignment drops
the record, and new session activity reopens it for inspection.

There is no fourth state. `failed`, `interrupted`, waiting for a human,
unfinished work and invalid output are not dispatcher states: an inactive
session without a valid `dispatcher` result is simply nudged.

## Active-session invariant (hard)

- The dispatcher never touches an active session.
- A session is active when it is present in `GET /api/session/active`.
- The reason for activity does not matter: running turn, tool calls, retry,
  pending permission, or a pending human question/form.
- While a session is active, the dispatcher performs none of:
  - recovery nudges;
  - accepting or rejecting a result;
  - ledger status transitions;
  - creating or deleting block-watch automations;
  - prompt delivery, relocation, worktree or session cleanup.
- Active state is checked immediately before any mutation, not only from the
  start-of-pass snapshot. If a session became active, it is deferred.
- Dispatcher work happens only on inactive sessions (absent from
  `/api/session/active`).

### Human questions are OpenCode-native

- Waiting for a human is not a dispatcher status and has no blocker object.
- The session uses OpenCode's own question/form mechanism. A pending question
  keeps the session active; the dispatcher simply ignores it until the human
  answers or cancels and the session becomes inactive again.

### Observed runtime behavior (OpenCode 2.6.6)

- Settled session outcomes are exactly `succeeded`, `failed`, `interrupted`
  (no `completed` outcome in OpenCode; `completed` is the dispatcher result
  status).
- A pending `question` leaves the session in `/api/session/active` as
  `{"type":"running"}`, with no `outcome`, no idle message, and a pending form
  at `GET /api/session/{sessionID}/form` (`metadata.kind: "question"`). The
  outcome appears only after the question is answered or cancelled and the
  turn settles.

### Inactive state and machine-readable result

"Inactive" is defined by absence from `GET /api/session/active`. The
dispatcher only works with inactive sessions; active sessions are never
touched.

For an inactive session the dispatcher does not branch on why it stopped
(`succeeded`, `failed`, `interrupted` are informational only). The only rule
that matters:

- If the session produced a valid machine-readable `dispatcher` JSON result,
  apply it (`completed`, or `blocked` with machine blockers).
- If it did not produce one (missing, invalid, or no result at all),
  regardless of the OpenCode turn outcome (succeeded, failed, interrupted,
  crash), the session is nudged again through the normal recovery prompt,
  bounded by the existing recovery budget/exhaustion rules.

The turn outcome, settlement state and structured error may be stored in the
ledger for diagnostics, but they do not change the decision: no
machine-readable result on an inactive session means a nudge.

## Session result contract

- Only when the dispatcher explicitly asks for a result, the final assistant
  reply is one JSON object.
- The root object has exactly one key: `dispatcher`.
- Allowed statuses: `completed` and `blocked` only.
- `completed` has no `blocked` field:

```json
{ "dispatcher": { "status": "completed" } }
```

- `blocked` requires a non-empty `blocked` array. An empty list or a missing
  field is invalid. Each element has exactly four required fields:

```json
{
  "dispatcher": {
    "status": "blocked",
    "blocked": [
      { "mcp": "github", "path": "disafronov/pitlane", "type": "issue", "number": 4 }
    ]
  }
}
```

- Field rules:
  - `mcp`: configured MCP server namespace, as used in `tools["<mcp>"]`;
    unknown adapters are rejected.
  - `path`: project path in that hosting (GitHub `owner/repo`, GitLab nested
    path allowed).
  - `type`: opaque non-empty string; the dispatcher does not normalize or
    interpret it, the MCP/adapter decides what it means. No enum.
  - `number`: positive integer.
- The list contains machine-checkable blockers only. There is no human
  blocker type and no prose parsing.
- Several blockers use AND semantics: the block clears when every item
  matches its closing condition after the result acceptance time.
- Invalid results (including a `blocked` that fails validation: malformed
  JSON, missing/empty `blocked`, unknown `mcp`, bad `path`/`number`, etc.) are
  not accepted. The inactive session is nudged again with the validation error
  and the contract example shown in a markdown code block, so it can correct
  its result. Repeated invalid results consume the normal recovery budget and
  end in exhaustion/report.
- The dispatcher's goal is to drive the session to consciously emit
  `completed`. Once a valid `completed` result is accepted for the assignment,
  the dispatcher leaves the session alone: no further nudges, no watcher, no
  recovery for that assignment. A `blocked` result only pauses recovery while
  its machine watchers wait; after a wake the same rule applies again.

## Blocker watching

- The dispatcher owns all `block-watch-*` automations. Sessions do not
  generate automation code.
- From validated `blocked` records the dispatcher creates one central watcher
  automation per MCP server, named `block-watch-<mcp>`, anchored to the system
  session so it runs in the permanently loaded automation location and never
  boots a blocked session's Location. The blocked items (session id, baseline
  block time, blockers) are passed in the automation args; the code is a
  backend-specific static mechanical code-action template (no model call),
  selected by the blocker's MCP namespace prefix.
- Template parameters come from deployment rendering: MCP server name
  (`POLLER_GITHUB_MCP_SERVER`, etc.), watch interval
  (`BLOCK_WATCH_INTERVAL`, default `10 minutes`), expiry. Each backend template
  knows how to read its item state.
- The watcher reads item state through the named MCP adapter and records the
  sessions whose every item is closed after the baseline time in its state. It
  never sends a prompt.
- The dispatcher reads those resolutions and wakes the blocked session with one
  prompt (`metadata.blockWatch`), recording the durable wake message id in the
  ledger; the wake is retried with the same id and deferred while the session
  is active or skipped. The wake starts a normal session turn that must return
  a new dispatcher JSON result. The dispatcher validates it again; an unchanged
  blocked result keeps the record blocked and waiting, a new blocker list
  replaces the watcher and clears the wake marker, and `completed` stops
  recovery and removes the watcher. Automation failures are reported to the
  system session.
- Cleanup deletes watchers with no blocked items and removes legacy per-session
  `block-watch-<sessionID>` automations. Cleanup never deletes a matching
  active watcher merely because the record is tracking or the session is
  active.

## Anti-requirements

- No external dispatcher service or second state owner.
- No plugin that owns queues, sessions or dispatch state.
- No `blocked` status without machine-checkable blockers.
- No human/external blocker objects or separate waiting status in the
  dispatcher contract.
- No parsing of prose or free-form markers for dispatch decisions; the
  structured `dispatcher` JSON is the only result input.
- No session-generated watcher code and no watcher deletion based only on
  `status == tracking`.
- The dispatcher does not verify completion evidence (git/worktree/PR); the
  model verifies its own work and the dispatcher only validates the result
  shape.
