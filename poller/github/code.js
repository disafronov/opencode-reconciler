// Deployment parameters: {{NAME}} (mandatory) and {{NAME:default}} (optional)
// are substituted by the reconciler from its environment before the
// automation is published. The GitHub MCP server name is one of them and is
// written as a static tool reference (tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].<tool>):
// the automation API rejects dynamic bracket access like tools[name].<tool>.
const BOT_LOGIN = "{{BOT_LOGIN}}";
const BOT_EMAIL = "{{BOT_EMAIL}}";
// The maintainer whose repositories are scanned for comment mentions.
const MAINTAINER_LOGIN = "{{MAINTAINER_LOGIN}}";
// Page size and per-run bound of the incremental comment scan.
const MAX_SCAN = 20;
// Lookback for the incremental comment scan on a fresh state (no cursor yet).
const INITIAL_SCAN_LOOKBACK_MS = 15 * 60 * 1000;
// Notification channel (declared early: the listing runs before the search).
const ACTIONABLE_REASONS = ["assign", "mention", "review_requested", "team_mention"];
// Reasons that do not ask for work by themselves but mark a pull request the
// bot takes part in: it authored the PR or commented in it. A review or a
// comment by someone else there still wakes the worker through trackItem;
// subscription noise on unrelated items stays swept.
const PARTICIPATING_REASONS = ["author", "comment"];
// The GitHub notifications API has no ascending order and always answers newest
// first, so a pass lists a bounded window (page size and page cap) and orders
// it locally. A page beyond the first is only requested while this much of the
// run budget remains for the sweep that will inspect the window.
const NOTIFICATION_PAGE_SIZE = {{POLLER_NOTIFICATION_PAGE_SIZE:50}};
const MAX_NOTIFICATION_PAGES = {{POLLER_MAX_NOTIFICATION_PAGES:2}};
const NOTIFICATION_LISTING_RESERVE_MS = 6000;
const MAX_NOTIFICATION_ACK_ATTEMPTS = 10;
const SEARCH_ON_EMPTY_NOTIFICATIONS = {{POLLER_SEARCH_ON_EMPTY_NOTIFICATIONS:0}} === 1;
// Automated semantic-release notes on completed items are release bookkeeping,
// not human activity. Opt-in and narrow: the explicit release template only,
// and only on closed items so a live trigger is never lost.
const IGNORE_SEMANTIC_RELEASE_COMMENTS = {{POLLER_IGNORE_SEMANTIC_RELEASE_COMMENTS:0}} === 1;
// Upper bound of discovered candidates carried across runs.
const MAX_DISCOVERED = 50;
// Failure reporting to the system session: a code automation returns at most
// one `send`, so distinct failures are queued in the state and handed off one
// per run (see takeReport).
const AUTOMATION = "poller-github";
const REPORT_LIMIT = 100;
// The runtime caps one code action at 30 seconds and discards a timed-out run
// without persisting anything. The poller therefore stops starting new work
// after this budget and returns its progress: a backlog is drained across runs
// instead of livelocking the automation forever.
const RUN_BUDGET_MS = {{POLLER_RUN_BUDGET_MS:15000}};
// A tool call has no timeout of its own; this allowance only decides whether a
// multi-call read is started, never how long a started call may take.
const CALL_ALLOWANCE_MS = 2000;
const RUN_STARTED_AT = Date.now();
// Whether the run was cut short by the budget. A cut run leaves the work it
// did not inspect untouched: it never prunes or acknowledges it.
let runIncomplete = false;
// Why the pass stopped early. The reason is persisted in state and published
// in the pass report so deferred work is explicit instead of looking like an
// empty pass.
const RUN_BUDGET_REASON = "run budget exhausted";
const QUEUE_BUDGET_REASON = "queue admission budget full";
let incompleteReason = null;
function markIncomplete(reason) {
  runIncomplete = true;
  if (!incompleteReason) incompleteReason = reason;
}
// The persisted/reported marker of a pass that left work deferred. A normal
// complete pass has no marker at all.
function incompleteMarker() {
  if (!runIncomplete) return null;
  const elapsedMs = Date.now() - RUN_STARTED_AT;
  const reason = incompleteReason || RUN_BUDGET_REASON;
  const message = reason === RUN_BUDGET_REASON
    ? "run budget exhausted after " + elapsedMs + "ms of " + RUN_BUDGET_MS + "ms; remaining work is deferred to the next run"
    : reason + "; remaining work is deferred to the next run";
  return { reason, message, at: new Date().toISOString(), elapsedMs, budgetMs: RUN_BUDGET_MS, budgetExhausted: true };
}
// Bounded per-run timing telemetry kept in the state (no history): it tells
// whether the run budget fits real passes without competing with queued work
// for the output budget.
function runMetrics() {
  return {
    lastRunStartedAt: RUN_STARTED_AT,
    lastRunDurationMs: Math.max(0, Date.now() - RUN_STARTED_AT),
    runBudgetMs: RUN_BUDGET_MS,
    budgetExhausted: runIncomplete
  };
}
// The first GitHub rate limit detected in this pass, or null. Detected limits
// stop the pass from making more calls and schedule a bounded backoff.
let rateLimitHit = null;
const failures = [];
// GitHub rate limits (HTTP 429 and secondary/abuse limits) are transient: back
// off across runs instead of queueing a failure report. The delay doubles per
// consecutive limit up to one hour and the attempt counter is bounded.
const RATE_LIMIT_BASE_DELAY_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_DELAY_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 6;

// ---- output budget ---------------------------------------------------------
// The automation runtime serializes the returned value and rejects it above
// 32768 UTF-8 bytes (OpenCode 2.6.x: packages/core/src/automation/code.ts).
// The state wrapper, every queued ticket, the dedup caches and the optional
// failure handoff all share that one budget.
// Headroom below the hard limit for the runtime wrapper and a handoff that
// grows while the state is fitted.
const OUTPUT_BUDGET_BYTES = 32000;
// Per-section caps applied while the state is built and again by fitOutput.
// Work-bearing sections are never discarded to fit: pending entries are
// admission-controlled (PollerQueue, lib/queue.js), and queued failure reports
// are handed off instead.
const SEEN_BUDGET_BYTES = 6000;
const DISCOVERED_BUDGET_BYTES = 3000;
const REPORTED_BUDGET_BYTES = 2500;
const NOTIFICATION_BUDGET_BYTES = 4000;
// Upper bound of acknowledgement markers kept across passes. A marker is
// best-effort: the oldest one is dropped when a backlog of skipped passes
// grows past this cap.
const MAX_PENDING_REACTIONS = 50;

// How much of the run budget is left, and whether anything may still start.
function remainingBudgetMs() {
  return RUN_BUDGET_MS - (Date.now() - RUN_STARTED_AT);
}
function hasBudget() {
  return remainingBudgetMs() > 0;
}
// A read is never resumed: starting one that the remaining budget cannot
// plausibly pay for would only waste calls that are then discarded. `calls` is
// how many sequential calls the read may need.
function canStartRead(calls) {
  return remainingBudgetMs() >= calls * CALL_ALLOWANCE_MS;
}
// A read that cannot start for that reason: the caller defers the whole item
// instead of classifying it from a partial view.
const WORK_DEFERRED = { deferred: true };

// Only GitHub policy belongs here. Dispatcher supplies the execution contract.
const GITHUB_INSTRUCTIONS = /* POLLER_TEXT:instructions */ null;

// The ticket-specific part of the task prompt. The GitHub policy is stored
// once per state (`policy`) and appended by the dispatcher at delivery time, so it
// is not repeated inside every queued entry.
function itemText(entry) {
  return "- [" + entry.kind + "] " + entry.title + ": " + entry.url +
    (entry.author ? " [opened by " + entry.author + "]" : "");
}

// The queue contract this poller produces. Version 3 moved the repeated GitHub
// policy out of each entry into the state; the dispatcher appends it.
const CONTRACT_VERSION = 3;
const POLICY_SUFFIX = "\n\n" + GITHUB_INSTRUCTIONS;
// The policy a v3 entry was queued under is referenced by its fingerprint, so
// a policy update never rewrites the prompt of already queued work.
const CURRENT_POLICY_ID = fingerprint(GITHUB_INSTRUCTIONS);

// The ticket type an MCP payload reports itself: the `pull_request` field of
// an issue-shaped result, or an explicit type label when a server provides
// one. Returns null when the payload carries no type information, so the
// caller can fall back to the historical URL/kind heuristic.
function mcpTicketType(item) {
  if (!item || typeof item !== "object") return null;
  if (item.pull_request) return "pr";
  for (const field of ["type", "issue_type"]) {
    const value = item[field];
    if (typeof value !== "string" || !value) continue;
    const normalized = value.toLowerCase().replace(/[_\s-]+/g, "");
    if (normalized === "pullrequest" || normalized === "pr") return "pr";
    if (normalized === "issue") return "issue";
  }
  // An explicit null or false is the API saying "not a pull request".
  if (item.pull_request === null || item.pull_request === false) return "issue";
  return null;
}

// Ticket type for an item or a retained entry: prefer its own MCP field, and
// fall back to the URL shape or `PR` kind prefix for entries whose item is not
// available. Hosts and URL templates are never assumed in the contract.
function ticketTypeOf(subject, fallback) {
  const fromField = mcpTicketType(subject);
  if (fromField) return fromField;
  const source = subject || {};
  const hint = fallback || source;
  const url = hint.url !== undefined ? hint.url : source.html_url;
  const kind = hint.kind !== undefined ? hint.kind : source.kind;
  return /\/pull\/\d+/.test(url || "") || /^PR\b/.test(kind || "") ? "pr" : "issue";
}

function isPullRequest(item) {
  return ticketTypeOf(item) === "pr";
}

// Upgrade a retained entry without changing its identity, stamp or event.
// A v2 entry whose text carries exactly the current policy becomes v3; one
// carrying different text keeps its complete prompt and stays v2 (the dispatcher
// still delivers v2), so a rolling policy change never rewrites a prompt.
// The v1 queue contained only generated prompts: rebuild those.
// `previousPolicyId` is the policy the state was last written with; an
// existing v3 entry without an id was queued under it.
function versionEntry(entry, previousPolicyId) {
  if (!entry) return entry;
  const migrated = { ...entry };
  if (!migrated.ticketType) {
    migrated.ticketType = ticketTypeOf(migrated);
  }
  if (migrated.contractVersion === CONTRACT_VERSION) {
    // A v3 entry always carries its ticket text and the policy it was
    // queued under; the text is appended by the dispatcher at delivery.
    if (typeof migrated.text !== "string" || !migrated.text) migrated.text = itemText(migrated);
    if (!migrated.policyId) migrated.policyId = previousPolicyId || CURRENT_POLICY_ID;
    return migrated;
  }
  if (migrated.contractVersion === 2 && typeof migrated.text === "string" && migrated.text.endsWith(POLICY_SUFFIX)) {
    migrated.text = migrated.text.slice(0, -POLICY_SUFFIX.length);
    migrated.contractVersion = CONTRACT_VERSION;
    migrated.policyId = CURRENT_POLICY_ID;
    return migrated;
  }
  if (migrated.contractVersion === 2) return migrated;
  migrated.contractVersion = CONTRACT_VERSION;
  migrated.policyId = CURRENT_POLICY_ID;
  migrated.text = itemText(migrated);
  return migrated;
}

function repoOf(item) {
  const url = item.repository_url || "";
  const marker = "/repos/";
  if (url.indexOf(marker) !== -1) return url.split(marker)[1];
  const html = item.html_url || "";
  const parts = html.split("/");
  if (parts.length >= 5) return parts[3] + "/" + parts[4];
  return "unknown/unknown";
}

function keyOf(item) {
  return repoOf(item) + "#" + item.number;
}

// ---- MCP tool results ------------------------------------------------------
// Code Mode usually unwraps an MCP result already (structured content as an
// object, a single text block as a string), but the raw CallToolResult shape
// is still possible. Both are normalized here. An error envelope (isError) is
// always an error - never an empty list or a silent success.

// The text blocks of a raw MCP result, joined.
function mcpText(result) {
  return (Array.isArray(result && result.content) ? result.content : [])
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .join("\n")
    .trim();
}

// The usable payload of a tool result; throws on an MCP error envelope.
function mcpPayload(result) {
  if (result === undefined || result === null) return "";
  if (typeof result === "string" || Array.isArray(result)) return result;
  if (typeof result === "object") {
    if (result.isError) throw new Error(mcpText(result) || "MCP tool error");
    if (result.structuredContent !== undefined) return result.structuredContent;
    if (Array.isArray(result.content)) return mcpText(result);
  }
  return result;
}

// The text blocks of the OpenAPI-backed tools carry JSON; parse when possible.
function mcpJson(result) {
  const value = mcpPayload(result);
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text) return "";
  try {
    return JSON.parse(text);
  } catch (err) {
    return value;
  }
}

// A mutation that answers 204 No Content resolves with an empty result: that
// is success. An MCP error envelope is not, even though the call resolved.
function checkToolSuccess(result) {
  mcpPayload(result);
}

// A short bounded rendering for error messages (never the whole body).
function describeResult(result) {
  let text;
  try {
    text = typeof result === "string" ? result : JSON.stringify(result);
  } catch (err) {
    text = String(result);
  }
  text = String(text || "").replace(/\s+/g, " ").trim();
  return text.length > 200 ? text.slice(0, 197) + "..." : text;
}

// Remove credentials and collapse whitespace before a diagnostic leaves the
// process. The report is read by an agent, never by a machine.
function sanitize(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, "<redacted>")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "<redacted>")
    .replace(/((?:authorization|token|password|secret|api[_-]?key)\s*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

// Genuine failures are queued and handed off one per run by fitOutput: a code
// action returns at most one `send`, and the state wrapper shares the same
// output budget, so a large backlog is handed off in one combined prompt
// instead of being dropped. The runtime commits the state only after the
// handoff is durable, so an undelivered report stays queued for the next run.
function reportFailure(operation, err, context) {
  const message = sanitize(err && err.message ? err.message : err);
  const key = operation + "|" + message;
  if (failures.some((failure) => failure.key === key)) return;
  failures.push({ key, operation, message, context: sanitize(context) });
  console.error(operation + " failed: " + message + (context ? " (" + sanitize(context) + ")" : ""));
}

// A bounded, stable fingerprint (64-bit FNV-1a pair). It identifies failure
// keys in the report caches and policy versions in the queue without storing
// the long text again.
function fingerprint(text) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return first.toString(16).padStart(8, "0") + second.toString(16).padStart(8, "0");
}

// Kept short enough that a long backlog of reports still fits: the operation
// and the first line of the diagnostic are what an investigator needs.
const REPORT_MESSAGE_LIMIT = 240;
const REPORT_CONTEXT_LIMIT = 160;
function clip(text, limit) {
  const value = String(text === undefined || text === null ? "" : text);
  return value.length > limit ? value.slice(0, Math.max(0, limit - 3)) + "..." : value;
}

// ---- GitHub rate limits ----------------------------------------------------
// A rate-limited call must not be treated as an ordinary failure: the pass
// stops issuing GitHub MCP calls, preserves its progress and persists a bounded
// backoff state for the next runs.
const RATE_LIMIT_PATTERN = /\b429\b|too many requests|rate[\s-]*limit|secondary rate|abuse detection/i;
const RATE_LIMITED = { rateLimited: true };

function responseHeader(err, name) {
  const headers = err && err.response && err.response.headers;
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key];
  }
  return null;
}

function isRateLimitError(err) {
  if (err === undefined || err === null) return false;
  if (typeof err === "string") return RATE_LIMIT_PATTERN.test(err);
  const status = Number(err.status || err.statusCode || (err.response && err.response.status));
  if (status === 429) return true;
  if (String(responseHeader(err, "x-ratelimit-remaining") || "") === "0") return true;
  const data = err.response && err.response.data ? describeResult(err.response.data) : "";
  const message = [err.message, err.code, data].filter(Boolean).join(" ") || describeResult(err);
  return RATE_LIMIT_PATTERN.test(message);
}

function rateLimitMessage(err) {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err;
  const status = err.status || err.statusCode || (err.response && err.response.status);
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (status) parts.push("status " + status);
  if (err.response && err.response.data) parts.push(describeResult(err.response.data));
  return parts.length ? parts.join(" ") : describeResult(err);
}

function noteRateLimit(err) {
  if (rateLimitHit) return;
  rateLimitHit = { message: clip(sanitize(rateLimitMessage(err)), REPORT_MESSAGE_LIMIT) };
  console.error("GitHub rate limit detected: " + rateLimitHit.message + "; backing off");
}

// Run one GitHub MCP call through the rate-limit gate. Once a limit is seen
// the pass makes no further calls at all; an error envelope is normalized into
// an error so every call path detects a 429/secondary limit the same way.
async function githubCall(call) {
  if (rateLimitHit) return RATE_LIMITED;
  let result;
  try {
    result = await call();
  } catch (err) {
    if (isRateLimitError(err)) {
      noteRateLimit(err);
      return RATE_LIMITED;
    }
    throw err;
  }
  if (result && typeof result === "object" && result.isError) {
    const err = new Error(mcpText(result) || "MCP tool error");
    if (isRateLimitError(err)) {
      noteRateLimit(err);
      return RATE_LIMITED;
    }
    throw err;
  }
  return result;
}

function rateLimitStateFor(previousState, hit) {
  if (!hit) return null;
  const previousAttempts = previousState && Number.isInteger(previousState.attempts) && previousState.attempts > 0
    ? previousState.attempts
    : 0;
  const attempts = Math.min(previousAttempts + 1, RATE_LIMIT_MAX_ATTEMPTS);
  const delayMs = Math.min(RATE_LIMIT_BASE_DELAY_MS * Math.pow(2, attempts - 1), RATE_LIMIT_MAX_DELAY_MS);
  return {
    attempts,
    nextAttemptAt: new Date(Date.now() + delayMs).toISOString(),
    lastError: hit.message
  };
}

// Merge this run's failures into the queue kept in the state. Nothing is
// handed off here: fitOutput decides how many reports the output can carry
// (one normally, more when the state would otherwise exceed the limit).
function takeReport(previousState) {
  const source = previousState.reported && typeof previousState.reported === "object" && !Array.isArray(previousState.reported)
    ? previousState.reported
    : {};
  const reported = {};
  for (const [key, at] of Object.entries(source)) {
    // v2 stored the raw failure key, v3 its fingerprint.
    reported[/^[0-9a-f]{16}$/.test(key) ? key : fingerprint(key)] = at;
  }
  const queued = Array.isArray(previousState.pendingReports) ? previousState.pendingReports : [];
  const pendingReports = [];
  const pendingKeys = new Set();
  const keep = (entry) => {
    if (!entry || pendingKeys.has(entry.h) || reported[entry.h]) return;
    pendingKeys.add(entry.h);
    pendingReports.push(entry);
  };
  for (const entry of queued) {
    if (!entry || typeof entry !== "object") continue;
    const operation = typeof entry.operation === "string" ? entry.operation : String(entry.key || "").split("|")[0];
    const message = typeof entry.message === "string" ? entry.message : String(entry.key || "").split("|").slice(1).join("|");
    const h = typeof entry.h === "string" && /^[0-9a-f]{16}$/.test(entry.h) ? entry.h : fingerprint(entry.key || operation + "|" + message);
    keep({ h, operation, message: clip(message, REPORT_MESSAGE_LIMIT), context: clip(entry.context, REPORT_CONTEXT_LIMIT) });
  }
  for (const failure of failures) {
    keep({
      h: fingerprint(failure.key),
      operation: failure.operation,
      message: clip(failure.message, REPORT_MESSAGE_LIMIT),
      context: clip(failure.context, REPORT_CONTEXT_LIMIT)
    });
  }
  // Bound the delivered fingerprints by count; the fitter bounds them by bytes.
  const reportedKeys = Object.keys(reported);
  for (const key of reportedKeys.slice(0, Math.max(0, reportedKeys.length - REPORT_LIMIT))) delete reported[key];
  return { reported, pendingReports };
}

// The prompt for one or more handed-off reports. A single report keeps the
// original one-failure wording.
function reportPrompt(reports) {
  const body = reports.map((report, index) => {
    const prefix = reports.length === 1 ? "" : index + 1 + ". ";
    const context = report.context
      ? "\n" + (reports.length === 1 ? "Context: " : "   Context: ") + report.context
      : "";
    return prefix + report.operation + ": " + report.message + context;
  }).join("\n");
  const intro = reports.length === 1
    ? AUTOMATION + " automation failure: "
    : AUTOMATION + " automation failures (" + reports.length + "):\n";
  // A failure report from a pass cut short says so explicitly.
  const budget = runIncomplete ? "\nbudgetExhausted=true" : "";
  return intro + body + budget + "\nInvestigate the " + AUTOMATION + " automation and fix it or report it.";
}

// Move the next queued report into the handoff and remember it as delivered:
// the state is committed only when that handoff is admitted, so a failed send
// leaves the report queued.
function handoffReport(state, handed) {
  const next = state.pendingReports.shift();
  if (!next) return false;
  state.reported[next.h] = new Date().toISOString();
  handed.push(next);
  const keys = Object.keys(state.reported);
  for (const key of keys.slice(0, Math.max(0, keys.length - REPORT_LIMIT))) delete state.reported[key];
  return true;
}

// Drop the oldest entry of a plain object: the caller supplies each value's
// age. Returns whether something was removed.
function dropOldest(object, ageOf) {
  if (!object || typeof object !== "object") return false;
  const keys = Object.keys(object);
  if (keys.length === 0) return false;
  let oldest = keys[0];
  for (const key of keys) {
    const age = String(ageOf(object[key], key) || "");
    if (age < String(ageOf(object[oldest], oldest) || "")) oldest = key;
  }
  delete object[oldest];
  return true;
}

function trimMapTo(object, cap, ageOf) {
  if (!object || jsonBytes(object) <= cap) return;
  while (Object.keys(object).length > 0 && jsonBytes(object) > cap) dropOldest(object, ageOf);
}

// Keep every section inside its own cap even when the whole value fits; the
// caps are the first line of defence, fitOutput is the guarantee.
function trimCappedSections(state) {
  // Entries used by this pass are evicted last: dropping them would cost a
  // re-inspection (and a re-queue of the same stamp) on the very next run.
  trimMapTo(state.seen, SEEN_BUDGET_BYTES, (entry, key) => (trackedKeys[key] ? "~" : "") + ((entry && entry.u) || ""));
  // The oldest markers go first: they are best-effort and never block work.
  if (state.reactions.length > MAX_PENDING_REACTIONS) {
    state.reactions.splice(0, state.reactions.length - MAX_PENDING_REACTIONS);
  }
  trimMapTo(state.notifications.seen, NOTIFICATION_BUDGET_BYTES / 2, (stamp) => stamp);
  trimMapTo(state.notifications.ack, NOTIFICATION_BUDGET_BYTES / 2, (record) => record && record.stamp);
  trimMapTo(state.reported, REPORTED_BUDGET_BYTES, (at) => at);
  const before = state.discovered.length;
  while (state.discovered.length > 0 && jsonBytes(state.discovered) > DISCOVERED_BUDGET_BYTES) state.discovered.pop();
  if (state.discovered.length < before) {
    console.log("discovery budget trimmed " + (before - state.discovered.length) + " candidate(s); a later search pass retries them");
  }
}

// Take back the latest handoff: the report returns to the queue and is no
// longer marked as delivered. Used only when the prompt itself is what pushes
// the result over the budget.
function undoHandoff(state, handed) {
  const last = handed.pop();
  if (!last) return false;
  delete state.reported[last.h];
  state.pendingReports.unshift(last);
  return true;
}

// Fit the complete automation result into the runtime's output budget. The
// order is least destructive first: caches that only cost a repeated
// inspection, then more failure handoffs, and never the undelivered queue.
function fitOutput(state) {
  // The error return spreads the previous state, which may predate a section.
  const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const array = (value) => Array.isArray(value) ? value : [];
  state.seen = object(state.seen);
  state.reviewEpoch = object(state.reviewEpoch);
  state.reported = object(state.reported);
  state.pendingReports = array(state.pendingReports);
  state.discovered = array(state.discovered);
  state.reactions = array(state.reactions);
  state.notifications = object(state.notifications);
  state.notifications.seen = object(state.notifications.seen);
  state.notifications.ack = object(state.notifications.ack);
  const handed = [];
  if (state.pendingReports.length > 0) handoffReport(state, handed);
  const size = () => jsonBytes({ state, ...(handed.length ? { send: { prompt: reportPrompt(handed) } } : {}) });
  trimCappedSections(state);
  // `reviewEpoch` is deliberately never trimmed: it mirrors the outstanding
  // review requests, and forgetting one would make an already handled request
  // look new again on the next pass. Its size is bounded by the review search
  // results plus the previous epoch carried through an incomplete pass.
  const reduce = (allowHandoff) => {
    if (state.discovered.length > 0) {
      state.discovered.pop();
      return true;
    }
    if (dropOldest(state.notifications.seen, (stamp) => stamp)) return true;
    if (dropOldest(state.reported, (at) => at)) return true;
    // Only v3 entries read the shared policy; a v2 entry carries its own.
    if ((state.policy || state.policies) && !array(state.pending).some((entry) => entry && entry.contractVersion === 3)) {
      delete state.policy;
      delete state.policies;
      return true;
    }
    if (allowHandoff && state.pendingReports.length > 0) return handoffReport(state, handed);
    if (dropOldest(state.notifications.ack, (record) => record && record.stamp)) return true;
    // Markers are best-effort acknowledgements: losing one never costs work.
    if (state.reactions.length > 0) {
      state.reactions.shift();
      return true;
    }
    if (dropOldest(state.seen, (entry, key) => (trackedKeys[key] ? "~" : "") + ((entry && entry.u) || ""))) return true;
    // Timing telemetry is optional: drop it before failing the pass.
    if (state.lastRunStartedAt !== undefined || state.lastRunDurationMs !== undefined ||
        state.runBudgetMs !== undefined || state.budgetExhausted !== undefined) {
      delete state.lastRunStartedAt;
      delete state.lastRunDurationMs;
      delete state.runBudgetMs;
      delete state.budgetExhausted;
      return true;
    }
    return false;
  };
  let allowHandoff = true;
  while (size() > OUTPUT_BUDGET_BYTES) {
    if (reduce(allowHandoff)) continue;
    // A handoff that does not fit is taken back rather than failing the run:
    // the report stays queued and is delivered when there is room.
    if (handed.length > 0) {
      undoHandoff(state, handed);
      allowHandoff = false;
      continue;
    }
    break;
  }
  if (size() > OUTPUT_BUDGET_BYTES) {
    // Explicit recovery: the state cannot be represented within the runtime's
    // output limit without discarding queued work. Return no state (the
    // runtime keeps the previous one untouched - nothing is dropped or
    // acknowledged) and stop the automation with an actionable report.
    const kept = jsonBytes(state);
    console.error("poller output is " + kept + " bytes after every reduction; stopping the automation and keeping the state");
    return {
      done: true,
      send: {
        prompt: AUTOMATION + " automation stopped: its persisted state is " + kept +
          " bytes and cannot be reduced below the " + OUTPUT_BUDGET_BYTES +
          "-byte output budget without discarding queued work. The state was kept unchanged: " +
          "nothing was dropped or acknowledged. Drain or inspect the pending queue, then recreate " +
          "or reactivate the automation when its state fits."
      }
    };
  }
  return handed.length ? { state, send: { prompt: reportPrompt(handed) } } : { state };
}

// The explicit semantic-release success-comment template ("This PR is
// included in version ..." / "This issue has been resolved in version ...")
// including the bot credit line. Never a general comment classifier.
function semanticReleaseComment(body) {
  const text = String(body || "");
  return /^:tada: This (?:PR is included|issue has been resolved) in version \S+ :tada:/m.test(text) &&
    text.indexOf("semantic-release") !== -1;
}

// A release note is ignored only when the filter is enabled and the item is
// completed (closed): an open item keeps its trigger.
function ignoredReleaseComment(item, body) {
  return IGNORE_SEMANTIC_RELEASE_COMMENTS && Boolean(item) && item.state === "closed" &&
    semanticReleaseComment(body);
}

// Activity events name their author in two shapes: `issue_read` returns issue
// and PR conversation comments with a `user` object, while the
// `get_review_comments` threads carry a plain `author` login. Both are
// normalized here so the bot filter sees the same login either way.
function commentAuthor(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.user && typeof entry.user.login === "string" && entry.user.login) return entry.user.login;
  if (typeof entry.author === "string" && entry.author) return entry.author;
  return null;
}

// A review-thread comment carries no `id` field: its numeric id is the
// `#discussion_r<id>` anchor of `html_url`. A server that does expose `id`
// wins. No id means the marker can only go on the item itself.
function reviewCommentId(comment) {
  if (!comment || typeof comment !== "object") return null;
  if (Number.isInteger(comment.id)) return comment.id;
  const match = /#discussion_r(\d+)/.exec(String(comment.html_url || ""));
  return match ? Number(match[1]) : null;
}

// The dedup identity of an activity event: its timestamp and author. It is
// the watermark a pass stores in `seen` once it handled the event.
function eventKeyOf(event) {
  return event ? event.at + "|" + (event.author || "") : "";
}

// Whether an event appeared after the watermark the previous pass handled. A
// timestamp tie is not new: every event of that second was already visible to
// the pass that stored the watermark.
function eventIsFresh(event, watermark) {
  if (!event || !watermark) return false;
  const marker = String(watermark).split("|")[0];
  return event.at > marker && eventKeyOf(event) !== watermark;
}

// Put the eyes marker on the comment that caused the work, or on the item
// itself when the trigger was not an ordinary comment (a review, a commit or
// an item without any activity yet). Best effort: one tool call.
async function applyReaction(target) {
  const key = typeof target.key === "string" ? target.key : "";
  const hash = key.lastIndexOf("#");
  const repo = hash > 0 ? key.slice(0, hash) : "";
  const parts = repo.split("/");
  const number = Number(key.slice(hash + 1));
  if (parts.length !== 2 || !Number.isInteger(number) || number <= 0) return null;
  if (target.commentId && target.source === "comment") {
    return githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].add_issue_comment({
      owner: parts[0],
      repo: parts[1],
      issue_number: number,
      comment_id: target.commentId,
      reaction: "eyes"
    }));
  }
  if (target.commentId && target.source === "review_comment") {
    return githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].add_reply_to_pull_request_comment({
      owner: parts[0],
      repo: parts[1],
      commentId: target.commentId,
      reaction: "eyes"
    }));
  }
  return githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].add_issue_comment({
    owner: parts[0],
    repo: parts[1],
    issue_number: number,
    reaction: "eyes"
  }));
}

// The bot's own comments, reviews and commits bump updated_at. Wake only when
// the latest visible activity is someone else's. `latest` is the newest real
// activity, `actionable` the same stream without the bot's own events, and
// `releaseLatest` tells that the newest raw activity is an ignored release note.
async function latestActivity(item) {
  const parts = repoOf(item).split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const repo = parts[1];
  const events = [];

  if (!hasBudget()) return WORK_DEFERRED;
  try {
    const thread = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].issue_read({
      owner,
      repo,
      issue_number: item.number,
      method: "get_comments",
      perPage: 100
    }));
    if (thread === RATE_LIMITED) return RATE_LIMITED;
    for (const comment of thread.comments || []) {
      const event = { at: comment.created_at || "", author: commentAuthor(comment), id: comment.id, source: "comment" };
      // Kept out of the actionable events, but it still marks the newest raw
      // activity so the caller can tell a release note from an invisible
      // change.
      if (ignoredReleaseComment(item, comment.body)) event.release = true;
      events.push(event);
    }
  } catch (err) {
    // Fail open: unknown activity keeps the item eligible.
    reportFailure("read activity for " + keyOf(item), err);
  }

  if (isPullRequest(item)) {
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const reviews = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_reviews",
        perPage: 100
      }));
      if (reviews === RATE_LIMITED) return RATE_LIMITED;
      for (const review of reviews || []) {
        events.push({ at: review.submitted_at || "", author: commentAuthor(review), source: "review" });
      }
    } catch (err) {
      // Fail open.
      reportFailure("read reviews for " + keyOf(item), err);
    }
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      // Inline review comments carry mentions too; a submitted review alone
      // does not reveal them.
      const threads = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_review_comments",
        perPage: 100
      }));
      if (threads === RATE_LIMITED) return RATE_LIMITED;
      for (const thread of threads.review_threads || []) {
        for (const comment of thread.comments || []) {
          events.push({
            at: comment.created_at || "",
            author: commentAuthor(comment),
            id: reviewCommentId(comment),
            source: "review_comment"
          });
        }
      }
    } catch (err) {
      // Fail open.
      reportFailure("read review comments for " + keyOf(item), err);
    }
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const commits = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_commits",
        perPage: 100
      }));
      if (commits === RATE_LIMITED) return RATE_LIMITED;
      for (const commit of commits || []) {
        const author = commit.author || {};
        events.push({
          at: author.date || "",
          author: author.email === BOT_EMAIL ? BOT_LOGIN : null,
          source: "commit"
        });
      }
    } catch (err) {
      // Fail open.
      reportFailure("read commits for " + keyOf(item), err);
    }
  }

  let latest = null;
  let newest = null;
  const actionable = [];
  for (const event of events) {
    if (!event.at) continue;
    // On an exact timestamp tie the real activity wins over a release note.
    if (!newest || event.at > newest.at || (event.at === newest.at && newest.release && !event.release)) {
      newest = event;
    }
    if (event.release) continue;
    // On a tie the event that can be reacted to directly (a comment carrying
    // an id) wins over a review or a commit of the same second.
    if (!latest || event.at > latest.at || (event.at === latest.at && !latest.id && event.id)) latest = event;
    if (event.author !== BOT_LOGIN) actionable.push(event);
  }
  // `latest`: the newest real activity (it may be the bot's own);
  // `actionable`: the same stream without the bot's own activity;
  // `releaseLatest`: the newest raw activity is an ignored semantic-release note.
  return { latest, actionable, releaseLatest: Boolean(newest && newest.release) };
}

// Comment mentions are invisible to the GitHub search index (comment text is
// not indexed), so recently updated items are read directly. The cursor
// boundary includes events at the cursor itself when the item was not
// inspected at that timestamp yet.
async function hasRecentMention(item, sinceIso, inclusive) {
  const parts = repoOf(item).split("/");
  if (parts.length !== 2) return false;
  const owner = parts[0];
  const repo = parts[1];
  const events = [];
  if (!hasBudget()) return WORK_DEFERRED;
  try {
    const thread = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].issue_read({
      owner,
      repo,
      issue_number: item.number,
      method: "get_comments",
      perPage: 100
    }));
    if (thread === RATE_LIMITED) return RATE_LIMITED;
    for (const comment of thread.comments || []) {
      events.push({ at: comment.created_at || "", by: commentAuthor(comment) || "", body: comment.body || "" });
    }
  } catch (err) {
    // Fail open: the window is retried on the next run.
    reportFailure("read mention activity for " + keyOf(item), err);
  }
  if (isPullRequest(item)) {
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const threads = await githubCall(() => tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_review_comments",
        perPage: 100
      }));
      if (threads === RATE_LIMITED) return RATE_LIMITED;
      for (const thread of threads.review_threads || []) {
        for (const comment of thread.comments || []) {
          events.push({ at: comment.created_at || "", by: commentAuthor(comment) || "", body: comment.body || "" });
        }
      }
    } catch (err) {
      // Fail open.
      reportFailure("read mention review comments for " + keyOf(item), err);
    }
  }
  const mention = new RegExp("@" + BOT_LOGIN + "\\b", "i");
  return events.some((event) =>
    (inclusive ? event.at >= sinceIso : event.at > sinceIso) &&
    event.by && event.by !== BOT_LOGIN && mention.test(event.body)
  );
}

const fields = ["number", "title", "html_url", "updated_at", "comments", "repository_url", "pull_request", "user", "state"];
const assignedQuery = "assignee:@me is:open -author:" + BOT_LOGIN;
const reviewQuery = "review-requested:@me is:open -author:" + BOT_LOGIN;
const authoredQuery = "author:@me is:pr is:open";
// A mention is an explicit request for the bot, in the body or a comment.
const mentionQuery = "mentions:@me is:open -author:" + BOT_LOGIN;

// The incremental comment scan keeps one updated_at cursor per user scope: a
// page limit in one scope must never advance the other past unseen items.
// `seen` holds the keys already inspected at exactly the cursor timestamp, so
// the inclusive search boundary does not re-read them on the next pass.
const SCAN_SCOPES = [
  ["maintainer", "user:" + MAINTAINER_LOGIN],
  ["bot", "user:" + BOT_LOGIN]
];

function scanEntry(source, legacyCursor, initialCursor) {
  const value = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const cursor = typeof value.cursor === "string" && value.cursor ? value.cursor : legacyCursor || initialCursor;
  const seen = {};
  if (value.seen && typeof value.seen === "object" && !Array.isArray(value.seen)) {
    for (const key of Object.keys(value.seen)) {
      if (typeof value.seen[key] === "string" && value.seen[key]) seen[key] = value.seen[key];
    }
  }
  return { cursor, seen };
}

function initialScanState(source, legacyCursor, initialCursor) {
  const base = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const result = {};
  for (const entry of SCAN_SCOPES) result[entry[0]] = scanEntry(base[entry[0]], legacyCursor, initialCursor);
  return result;
}

const seed = args && typeof args === "object" ? args : null;
const baseState = state && typeof state === "object" ? state : null;
// One-shot bootstrap: `args` is the state snapshot taken when this automation
// was (re)created. It is consumed only while no persisted state exists; after
// the first run `state` is the single source of truth. A stale `args` can
// therefore never override newer state or resurrect forgotten entries.
// The runtime passes `state` only when an earlier run produced one, while
// `args` is the one-shot bootstrap seed. So any non-empty state wins over the
// seed - checking individual fields would silently forget new ones (the
// notification cursor was lost that way).
const hasPersistedState = !!baseState && Object.keys(baseState).length > 0;
const previousState = (hasPersistedState ? baseState : seed) || { seen: {}, reviewEpoch: {}, pending: [], lastError: null };
const previousPolicyText = typeof previousState.policy === "string" ? previousState.policy : "";
const previousPolicyId = previousPolicyText ? fingerprint(previousPolicyText) : "";
// Every policy version still referenced by queued work: a policy update must
// never rewrite the prompt of a task that was queued under an older one.
const previousPolicies = {
  ...(previousState.policies && typeof previousState.policies === "object" && !Array.isArray(previousState.policies)
    ? previousState.policies
    : {})
};
if (previousPolicyText) previousPolicies[previousPolicyId] = previousPolicyText;
const previous = { ...previousState, pending: (previousState.pending || []).map((entry) => versionEntry(entry, previousPolicyId)) };
// Repository invitations are reconciled by the standalone
// github-invitations-reconciler. A state persisted by an earlier deployment
// still carries the poller's invitation tracking and its last error; drop
// those obsolete fields once, keeping every other section - the queue, the
// seen/discovery caches, the notification state, the policy versions and the
// failure reports - untouched, so no fingerprint or pending work changes.
delete previous.invitations;
delete previous.invitationsError;
const previousRateLimit = previous.rateLimit && typeof previous.rateLimit === "object" && !Array.isArray(previous.rateLimit)
  ? previous.rateLimit
  : null;
// Migrate the legacy wall-clock mention window (`lastPoll`) into per-scope
// updated_at cursors. Every other retained section stays untouched.
const legacyLastPoll = typeof previous.lastPoll === "string" ? previous.lastPoll : "";
delete previous.lastPoll;
const scan = initialScanState(
  previous.scan,
  legacyLastPoll,
  new Date(RUN_STARTED_AT - INITIAL_SCAN_LOOKBACK_MS).toISOString()
);

// ---- queue acknowledgement ------------------------------------------------
// The dispatcher is the only writer of the delivery ledger, so its last output is
// the acknowledgement source. The queue contract (lib/queue.js) validates it
// and prunes exactly the delivered entries; a missing dispatcher, an unreadable
// namespace, or a truncated or stale output keeps the queue.
let dispatcherOutput = null;
try {
  const listing = await tools.automation.list();
  const automations = listing && Array.isArray(listing.automations) ? listing.automations : [];
  const dispatcher = automations.find((entry) => entry && entry.name === "dispatcher");
  if (dispatcher && typeof dispatcher.lastOutput === "string") dispatcherOutput = dispatcher.lastOutput;
} catch (err) {
  console.error("dispatcher acknowledgement unavailable: " + (err && err.message ? err.message : err));
}
const queue = new PollerQueue(AUTOMATION, previous, dispatcherOutput);
if (queue.pruned > 0) console.log("pruned " + queue.pruned + " acknowledged queue entr(ies)");
// An existing queued entry whose type came from the fallback heuristic is
// corrected from the item's own MCP field when the item is seen, keeping its
// identity, stamp and prompt unchanged.
function reconcileTicketType(item) {
  const type = mcpTicketType(item);
  if (!type) return;
  const entry = queue.get(keyOf(item));
  if (entry && entry.ticketType !== type) entry.ticketType = type;
}
// The error return spreads `previous`: it must carry the pruned queue, not
// resurrect the acknowledged entries for one more run.
previous.pending = queue.all();

// ---- acknowledgement markers ----------------------------------------------
// The eyes reaction is the only GitHub-visible sign that the poller picked an
// activity up. Markers live in a state list of their own instead of on the
// queue entry: the dispatcher may acknowledge (and the next pass prune) the
// entry before the marker was applied, and the marker must survive that.
const reactions = [];
const reactionKeys = {};
function reactionIdentity(key, commentId, source) {
  return key + "|" + (commentId || "") + "|" + (source || "");
}
function rememberReaction(key, commentId, source) {
  const marker = commentId || null;
  const origin = marker ? (source || null) : null;
  const id = reactionIdentity(key, marker, origin);
  if (reactionKeys[id]) return;
  reactionKeys[id] = true;
  reactions.push({ key, commentId: marker, source: origin });
  while (reactions.length > MAX_PENDING_REACTIONS) {
    const dropped = reactions.shift();
    delete reactionKeys[reactionIdentity(dropped.key, dropped.commentId, dropped.source)];
  }
}
for (const marker of Array.isArray(previous.reactions) ? previous.reactions : []) {
  if (marker && typeof marker.key === "string" && marker.key) {
    rememberReaction(marker.key, marker.commentId, marker.source);
  }
}
// An older build kept a deferred marker on the pending entry itself; carry it
// over once, then forget the field.
for (const entry of previous.pending || []) {
  if (entry && entry.reactionPending) {
    if (typeof entry.key === "string" && entry.key) {
      rememberReaction(entry.key, entry.commentId || null, entry.commentSource || null);
    }
    delete entry.reactionPending;
  }
}

// The machine-readable result of this pass, published as the last output line:
// the runtime's own wrapper (a delivery target) and every diagnostic precede
// it, and the dispatcher reads the last valid JSON line. Only the state the dispatcher
// needs is published (lib/queue.js): the poller's own state stays authoritative
// for the queue.
function publishStatus(result, error) {
  const incomplete = incompleteMarker();
  console.log(pollerStatusDocument({
    // A deliberate stop is not a failed pass: ok describes the pass itself.
    ok: !error,
    stopped: result.done === true,
    queueBudget: queue.budget,
    // Only a pass that cut work short names why its backlog was not drained.
    incomplete: incomplete ? incomplete.reason : "",
    budgetExhausted: runIncomplete
  }));
}

// The policy texts a v3 queue still needs: the current one is state.policy,
// older versions are kept per referenced entry until that entry leaves the
// queue. Unreferenced versions are forgotten.
function policyState(pending) {
  const policies = {};
  for (const entry of pending || []) {
    if (!entry || entry.contractVersion !== CONTRACT_VERSION || !entry.policyId || entry.policyId === CURRENT_POLICY_ID) continue;
    const text = previousPolicies[entry.policyId];
    if (typeof text === "string" && text) policies[entry.policyId] = text;
  }
  return policies;
}

const trackedKeys = {};
const backoffUntilMs = previousRateLimit && typeof previousRateLimit.nextAttemptAt === "string"
  ? Date.parse(previousRateLimit.nextAttemptAt)
  : NaN;
if (Number.isFinite(backoffUntilMs) && backoffUntilMs > Date.now()) {
  console.log("GitHub rate limit backoff active until " + previousRateLimit.nextAttemptAt + "; skipping this pass");
  const report = takeReport(previous);
  const result = fitOutput({
    ...previous,
    policy: GITHUB_INSTRUCTIONS,
    policies: policyState(previous.pending),
    queueBudget: queue.budget,
    pending: previous.pending,
    reactions,
    rateLimit: previousRateLimit,
    reported: report.reported,
    pendingReports: report.pendingReports,
    ...runMetrics()
  });
  publishStatus(result, null);
  return result;
}

// Notifications are the primary trigger: they natively carry mentions,
// assignments and review requests. The search channel is only a fallback -
// when notification listing fails, or optionally when the first page is empty.
// The notification tools are optional: if they are missing the listing below
// throws and the search fallback takes over (the platform forbids inspecting
// the tools object).
const notificationSource = previous.notifications && typeof previous.notifications === "object" ? previous.notifications : {};
const notificationSeen = { ...(notificationSource.seen || {}) };
// Threads whose work was queued by an earlier run and only wait for their read
// marker: { <thread id>: { key, stamp, attempts, lastError? } }.
const notificationAck = { ...(notificationSource.ack || {}) };
// The listing starts at the newest thread every run: the window is bounded by
// the page cap and each page beyond the first only starts while the sweep
// keeps its budget reserve. A short page ends the inbox, so the common pass is
// a single list call; the window covers the whole inbox whenever it fits, and
// the processed threads are marked read, which slides it towards the older
// threads otherwise.
let lastNotificationsError = previous.lastNotificationsError || null;
// Whether at least one page was actually listed in this run: only a successful
// listing can prove that the inbox is empty.
let notificationListed = false;
// The listing happens before the search so a failure falls back to search in
// the same run instead of the next one. Both tools are needed: list to find
// the threads, dismiss to acknowledge them. Never mark_all_notifications_read.
let notificationThreads = null;
{
  try {
    notificationThreads = [];
    for (let page = 1; page <= MAX_NOTIFICATION_PAGES; page += 1) {
      if (!hasBudget() || (page > 1 && remainingBudgetMs() < NOTIFICATION_LISTING_RESERVE_MS)) {
        // The window is incomplete: the uninspected threads stay unread for
        // the next run.
        markIncomplete(RUN_BUDGET_REASON);
        break;
      }
      const pageResult = await githubCall(() =>
        tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].list_notifications({ page, perPage: NOTIFICATION_PAGE_SIZE })
      );
      if (pageResult === RATE_LIMITED) {
        // The remaining pages are not retried now: the backoff covers them.
        notificationThreads = null;
        runIncomplete = true;
        break;
      }
      const pageItems = notificationItems(pageResult);
      notificationListed = true;
      notificationThreads.push(...pageItems);
      if (pageItems.length < NOTIFICATION_PAGE_SIZE) break;
    }
    if (!rateLimitHit) lastNotificationsError = null;
  } catch (err) {
    lastNotificationsError = String(err && err.message ? err.message : err);
    notificationThreads = null;
    console.error("notifications failed: " + lastNotificationsError + "; falling back to search");
    if (!rateLimitHit) reportFailure("list notifications", err);
  }
}
// Only a listed window proves that the inbox is empty; a non-empty one never
// triggers the fallback even when nothing in it is actionable.
const emptyNotificationFallback = SEARCH_ON_EMPTY_NOTIFICATIONS && notificationListed &&
  notificationThreads !== null && notificationThreads.length === 0;
// A rate-limited listing must not trigger the search fallback: the same limit
// would only fail more calls.
const searchFallback = !rateLimitHit && (notificationThreads === null || emptyNotificationFallback);
if (emptyNotificationFallback) console.log("notification inbox empty; falling back to search");

const seen = {};

// Tracked items (assigned, authored, or mentioning the bot): queue them for
// new human activity. When updated_at changes but the latest visible event did
// not, the change is invisible (body edit, label, review request): queue it
// once instead of silently shadowing it. A new bot event is still ignored.
//
// The outcome is returned for callers that must acknowledge their source
// (notifications): "skipped" (already tracked this run), "unchanged" (nothing
// new), "ignored" (only bot activity), "deferred" (out of run budget) or
// "queued".
async function trackItem(item, kind) {
  if (!item.number) return "skipped";
  const key = keyOf(item);
  reconcileTicketType(item);
  // The same item can match several searches; the first (highest-priority)
  // kind wins and the item is tracked once per run.
  if (trackedKeys[key]) return "skipped";
  const stamp = { u: item.updated_at || "", c: item.comments || 0 };
  const old = (previous.seen || {})[key];
  // The cheap unchanged check comes first: a known unchanged item needs no
  // MCP call at all, so it must never be deferred (nor mark the run
  // incomplete).
  if (old && old.u === stamp.u && old.c === stamp.c) {
    trackedKeys[key] = true;
    seen[key] = old;
    return "unchanged";
  }
  // A deferred item records nothing at all - no seen stamp, no queue entry -
  // so the next run inspects it again from scratch. A pull request read is
  // four sequential calls, an issue read one.
  if (!canStartRead(isPullRequest(item) ? 4 : 1)) {
    markIncomplete(RUN_BUDGET_REASON);
    return "deferred";
  }
  trackedKeys[key] = true;
  const activity = await latestActivity(item);
  if (activity === WORK_DEFERRED || activity === RATE_LIMITED) {
    // Nothing is cached or queued from a partial activity view.
    markIncomplete(RUN_BUDGET_REASON);
    return "deferred";
  }
  const latest = activity.latest;
  const eventKey = eventKeyOf(latest);
  // The newest event the previous pass handled: everything at or before it is
  // accounted for. A state written before the watermark existed has none.
  const watermark = old && typeof old.e === "string" ? old.e : "";
  // Human activity since the watermark. The bot's own reply can be newer than
  // the comment that asked for work (an active worker answered before this
  // pass ran): that comment is still the trigger and must not be swallowed.
  const fresh = old ? activity.actionable.filter((event) => eventIsFresh(event, watermark)) : [];
  let trigger = latest && latest.author !== BOT_LOGIN ? latest : null;
  for (const event of fresh) {
    if (!trigger || event.at > trigger.at) trigger = event;
  }
  // The newest activity is only an ignored semantic-release note: when the
  // real activity before it is unchanged, move the seen stamp forward and
  // queue nothing - the bump must not read as an invisible change.
  if (activity.releaseLatest && (!old || eventKey === watermark) && fresh.length === 0) {
    seen[key] = { ...stamp, e: eventKey };
    return "ignored";
  }
  if (!trigger && latest && latest.author === BOT_LOGIN) {
    const invisibleChange = old && eventKey === watermark;
    if (!invisibleChange) {
      seen[key] = { ...stamp, e: eventKey };
      return "ignored";
    }
  }
  const repo = repoOf(item);
  // The event that caused the queueing. The dispatcher dispatches the entry
  // as it is and the marker goes on this event (or on the item).
  const wake = trigger || latest;
  const entry = {
    key,
    number: item.number,
    // The activity stamp this entry was queued for; a new stamp re-queues it.
    stamp: stamp.u,
    url: item.html_url || "",
    title: item.title || "",
    repo,
    kind,
    author: item.user && item.user.login ? item.user.login : "",
    event: wake ? { at: wake.at, author: wake.author, id: wake.id || null, source: wake.source || null } : null,
    dispatch: true,
    commentId: wake && wake.id ? wake.id : null,
    commentSource: wake ? wake.source || null : null,
    // The session starts in its repository directory (the deployment layout).
    directory: repo.indexOf("/") === -1 || repo.indexOf("unknown/") === 0
      ? "/srv"
      : "/srv/github.com/" + repo,
    // When this work was queued: a pass that did not inspect it keeps it for a
    // bounded time so a slow dispatcher can still deliver it.
    queuedAt: (queue.get(key) && queue.get(key).queuedAt) || new Date().toISOString(),
    contractVersion: CONTRACT_VERSION,
    ticketType: ticketTypeOf(item, { url: item.html_url, kind }),
    // The policy version this task was queued under; it is never rewritten.
    policyId: CURRENT_POLICY_ID
  };
  entry.text = itemText(entry);
  if (!queue.enqueue(entry)) {
    console.log("queue full; deferring " + key);
    markIncomplete(QUEUE_BUDGET_REASON);
    return "deferred";
  }
  // Record the acknowledgement markers before the dispatcher can deliver the
  // entry: every fresh conversation comment of this wake and the trigger
  // itself (its comment when it is one, the item otherwise). The bot's own
  // activity is never acknowledged.
  if (!wake || wake.author !== BOT_LOGIN) {
    for (const event of fresh) {
      if (event.source === "comment" && event.id) rememberReaction(key, event.id, "comment");
    }
    if (!wake) rememberReaction(key, null, null);
    else if (wake.id && wake.source === "comment") rememberReaction(key, wake.id, "comment");
    else if (wake.id && wake.source === "review_comment") rememberReaction(key, wake.id, "review_comment");
    else rememberReaction(key, null, null);
  }
  seen[key] = { ...stamp, e: eventKey };
  console.log("queued " + key + " stamp=" + stamp.u + " kind=" + kind);
  return "queued";
}

// Candidates discovered by an earlier pass but never processed are carried in
// the state and retried before new discovery: the search cursor moves on, the
// work must not be lost, and sustained latency must not starve dispatch.
const discoveredSource = Array.isArray(previous.discovered)
  ? previous.discovered.filter((entry) => entry && entry.item && typeof entry.kind === "string")
  : [];
const discovered = [];
const discoveredKeys = new Set();
let discoveredBytes = 0;
let discoveryDropped = false;
// Only the fields trackItem reads back: the full GitHub item object is not
// needed and would dominate the state.
function discoveredItem(item) {
  return {
    number: item.number,
    title: item.title || "",
    html_url: item.html_url || "",
    repository_url: item.repository_url || "",
    updated_at: item.updated_at || "",
    comments: item.comments || 0,
    pull_request: item.pull_request ? true : undefined,
    state: typeof item.state === "string" ? item.state : undefined,
    // Preserve the server's own type markers so a carried candidate keeps its
    // classification when its URL shape is not recognised.
    type: typeof item.type === "string" ? item.type : undefined,
    issue_type: typeof item.issue_type === "string" ? item.issue_type : undefined,
    user: item.user && item.user.login ? { login: item.user.login } : undefined
  };
}
function rememberDiscovered(item, kind) {
  const key = keyOf(item);
  // Oldest first: the entries that waited longest win the cap.
  if (discoveredKeys.has(key) || discovered.length >= MAX_DISCOVERED) return;
  const entry = { kind, item: discoveredItem(item) };
  const bytes = jsonBytes(entry);
  // Discovery backpressure: dropping a candidate only delays it - the search
  // channel that found it runs again - while an oversized state delays
  // everything.
  if (discoveredBytes + bytes > DISCOVERED_BUDGET_BYTES) {
    if (!discoveryDropped) console.log("discovery budget full; later candidates are retried by a later search pass");
    discoveryDropped = true;
    return;
  }
  discoveredKeys.add(key);
  discovered.push(entry);
  discoveredBytes += bytes;
}
for (const entry of discoveredSource) {
  if (!hasBudget()) {
    markIncomplete(RUN_BUDGET_REASON);
    rememberDiscovered(entry.item, entry.kind);
    continue;
  }
  if ((await trackItem(entry.item, entry.kind)) === "deferred") rememberDiscovered(entry.item, entry.kind);
}

let assigned = [];
let reviews = [];
let authored = [];
let mentioned = [];
let error = null;
// Discovery is served round-robin across runs: under sustained latency a pass
// may afford only a few searches, and restarting from the first one every time
// would starve the rest forever. The cursor is persisted in the state.
const SEARCH_CHANNELS = [
  ["assigned", assignedQuery],
  ["reviews", reviewQuery],
  ["authored", authoredQuery],
  ["mentioned", mentionQuery]
];
let searchCursor = Number(previous.searchCursor);
if (!Number.isInteger(searchCursor) || searchCursor < 0 || searchCursor >= SEARCH_CHANNELS.length) searchCursor = 0;
let nextSearchCursor = searchCursor;
if (searchFallback) {
// One search, or null when the budget does not allow it: an unobserved
// channel must never look like an empty one.
async function searchItems(query) {
  if (!hasBudget()) {
    markIncomplete(RUN_BUDGET_REASON);
    return null;
  }
  const result = await githubCall(() =>
    tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].search_issues({ query, fields, perPage: 100 })
  );
  if (result === RATE_LIMITED) {
    runIncomplete = true;
    return null;
  }
  return result.items || [];
}
try {
  for (let offset = 0; offset < SEARCH_CHANNELS.length; offset += 1) {
    const index = (searchCursor + offset) % SEARCH_CHANNELS.length;
    const channel = SEARCH_CHANNELS[index][0];
    const items = await searchItems(SEARCH_CHANNELS[index][1]);
    // No budget or a rate limit: the next run resumes at this channel.
    if (items === null) break;
    if (channel === "assigned") assigned = items;
    else if (channel === "reviews") reviews = items;
    else if (channel === "authored") authored = items;
    else mentioned = items;
    nextSearchCursor = (index + 1) % SEARCH_CHANNELS.length;
  }
} catch (err) {
  if (rateLimitHit) {
    runIncomplete = true;
  } else {
    error = String(err && err.message ? err.message : err);
    reportFailure("search issues", err);
  }
}
}

if (error) {
  console.error("poller error: " + error);
  // Keep every other field (queue, notification acks, discovery state):
  // the automation state is replaced by the returned object.
  const report = takeReport(previous);
  const incomplete = incompleteMarker();
  const failed = {
    ...previous,
    // Entries migrated to v3 take their policy from the state; the dispatcher
    // appends the version each entry was queued under.
    policy: GITHUB_INSTRUCTIONS,
    policies: policyState(previous.pending),
    // The admission budget is published so the dispatcher reports queue pressure
    // against the real number instead of a copy.
    queueBudget: queue.budget,
    reactions,
    scan,
    lastError: clip(error, 400),
    rateLimit: rateLimitStateFor(previousRateLimit, rateLimitHit),
    reported: report.reported,
    pendingReports: report.pendingReports,
    ...runMetrics()
  };
  // A marker from an earlier pass must not outlive the pass that replaced the
  // state; this pass records its own marker only when it also left work
  // deferred.
  delete failed.incomplete;
  if (incomplete) failed.incomplete = incomplete;
  // The fitter hands off at least one queued failure and keeps the whole
  // returned value inside the runtime's output budget.
  const result = fitOutput(failed);
  publishStatus(result, error);
  return result;
}

// Incremental comment scan: read items updated at or after each scope's
// cursor and look for a human comment that mentions the bot. The cursor is
// GitHub's updated_at, not local wall-clock time, so clock skew does not widen
// the window; items already inspected at the cursor boundary are skipped
// without another MCP read. Each processed item advances its scope cursor so a
// backlog drains across passes within the run budget instead of restarting.
const nowMs = Date.now();
const scanFloors = {};
for (const entry of SCAN_SCOPES) scanFloors[entry[0]] = scan[entry[0]].cursor;
const recentlyUpdated = [];
const seenCandidates = new Set();
if (searchFallback) {
  try {
    for (const [id, scopeQuery] of SCAN_SCOPES) {
      if (!hasBudget()) {
        // An incomplete scan must not advance the mention window.
        scanFailed = true;
        markIncomplete(RUN_BUDGET_REASON);
        break;
      }
      const result = await githubCall(() =>
        tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].search_issues({
          query: scopeQuery + " is:open updated:>=" + scanFloors[id] + " sort:updated-asc",
          fields,
          perPage: MAX_SCAN
        })
      );
      if (result === RATE_LIMITED) {
        scanFailed = true;
        runIncomplete = true;
        break;
      }
      for (const item of result.items || []) {
        if (!item || !item.number) continue;
        const key = keyOf(item);
        if (seenCandidates.has(key)) continue;
        seenCandidates.add(key);
        recentlyUpdated.push({ item, scope: id, floor: scanFloors[id] });
      }
    }
  } catch (err) {
    // Keep the previous window; the scan is retried on the next run.
    scanFailed = true;
    if (!rateLimitHit) reportFailure("scan recently updated items", err);

  }
}
// Oldest first so a bounded pass always makes forward progress on the cursor.
recentlyUpdated.sort((left, right) =>
  String(left.item.updated_at || "").localeCompare(String(right.item.updated_at || "")) ||
  String(keyOf(left.item)).localeCompare(String(keyOf(right.item)))
);
for (const item of assigned) {
  const kind = isPullRequest(item) ? "PR assigned" : "issue assigned";
  if ((await trackItem(item, kind)) === "deferred") rememberDiscovered(item, kind);
}
// Own PRs need review feedback too: a human review or comment wakes the worker.
for (const item of authored) {
  if ((await trackItem(item, "PR authored")) === "deferred") rememberDiscovered(item, "PR authored");
}
// Mentions are an explicit ask; track them after the higher-priority kinds.
for (const item of mentioned) {
  const kind = isPullRequest(item) ? "PR mentioned" : "issue mentioned";
  if ((await trackItem(item, kind)) === "deferred") rememberDiscovered(item, kind);
}
// Mentions written in comments cannot be found by search; use the scan.
let scanned = 0;
for (const candidate of recentlyUpdated) {
  if (scanned >= MAX_SCAN) break;
  const item = candidate.item;
  const scope = scan[candidate.scope];
  const key = keyOf(item);
  const stamp = String(item.updated_at || "");
  // Items older than the cursor were already passed over by the scan.
  if (stamp < scope.cursor) continue;
  const scanStamp = stamp + "|" + (item.comments || 0);
  // The inclusive updated_at boundary re-returns items at the cursor; one
  // already inspected at that timestamp and comment count costs no MCP read.
  if (scope.seen[key] === scanStamp && stamp <= scope.cursor) {
    // It was inspected this pass: keep its queued work until the dispatcher
    // acknowledges it.
    trackedKeys[key] = true;
    continue;
  }
  if (!hasBudget()) {
    markIncomplete(RUN_BUDGET_REASON);
    break;
  }
  if (!canStartRead(isPullRequest(item) ? 2 : 1)) {
    markIncomplete(RUN_BUDGET_REASON);
    break;
  }
  const mentionedRecently = await hasRecentMention(item, candidate.floor, stamp <= candidate.floor);
  if (mentionedRecently === WORK_DEFERRED || mentionedRecently === RATE_LIMITED) {
    // The item was not classified: the cursor stays before it, so the next
    // pass retries it instead of skipping it.
    markIncomplete(RUN_BUDGET_REASON);
    break;
  }
  if (mentionedRecently) {
    const status = await trackItem(item, isPullRequest(item) ? "PR mentioned in comment" : "issue mentioned in comment");
    if (status === "deferred") {
      // Nothing was queued or cached: leave the cursor before this item.
      markIncomplete(RUN_BUDGET_REASON);
      break;
    }
  }
  scanned += 1;
  if (stamp > scope.cursor) {
    scope.cursor = stamp;
    scope.seen = { [key]: scanStamp };
  } else if (stamp === scope.cursor) {
    scope.seen[key] = scanStamp;
  }
}

// Review requests: queue once per request epoch. GitHub removes the request
// after a review is submitted, so a later re-request starts a new epoch;
// comments made inside one epoch do not retrigger.
const reviewEpoch = {};
// Incomplete discovery is not an empty epoch: an outstanding request that was
// not observed this run would otherwise be enqueued again on the next one.
if (runIncomplete) {
  for (const key of Object.keys(previous.reviewEpoch || {})) reviewEpoch[key] = true;
}
for (const item of reviews) {
  if (!item.number) continue;
  const key = keyOf(item);
  reconcileTicketType(item);
  reviewEpoch[key] = true;
  if ((previous.reviewEpoch || {})[key]) continue;
  const repo = repoOf(item);
  const entry = {
    key,
    number: item.number,
    stamp: item.updated_at || "",
    url: item.html_url || "",
    title: item.title || "",
    repo,
    kind: "PR review requested",
    author: item.user && item.user.login ? item.user.login : "",
    dispatch: true,
    directory: repo.indexOf("/") === -1 || repo.indexOf("unknown/") === 0 ? "/srv" : "/srv/github.com/" + repo,
    queuedAt: (queue.get(key) && queue.get(key).queuedAt) || new Date().toISOString(),
    contractVersion: CONTRACT_VERSION,
    ticketType: ticketTypeOf(item, { url: item.html_url, kind: "PR review requested" }),
    // The policy version this task was queued under; it is never rewritten.
    policyId: CURRENT_POLICY_ID
  };
  entry.text = itemText(entry);
  if (!queue.enqueue(entry)) {
    // Not queued: the epoch must not record this request as handled, or the
    // next pass would skip it forever.
    delete reviewEpoch[key];
    markIncomplete(QUEUE_BUDGET_REASON);
    continue;
  }
  // A review request has no comment to mark: the marker goes on the item.
  rememberReaction(key, null, null);
}

// ---- notifications --------------------------------------------------------
// The official GitHub MCP notification tools are optional (the deployment has
// to expose the notifications toolset). They are a faster trigger for the same
// queue, never a second dispatcher: every thread is resolved back to its issue
// or PR and goes through trackItem, so the search-based polling above stays
// the fallback and the seen cache deduplicates both channels.
// Queued work is kept until the search sees the item again or this long after
// it was queued. A pass that lists notifications without running the search
// never inspects search-origin work (and a notification thread may point at an
// item the search does not see yet), so the dispatcher must still be able to
// deliver it in between.
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// The backend answers with the GitHub JSON array of threads (as an MCP text
// block or structured content). Any other shape is an error, not an empty list.
function notificationItems(result) {
  const value = mcpJson(result);
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.notifications)) return value.notifications;
  throw new Error("unexpected notification response: " + describeResult(result));
}

// The issue or PR a notification thread points at, if any.
function notificationTarget(thread) {
  const subject = (thread && thread.subject) || {};
  const match = /\/repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/(\d+)(?:$|[?#])/.exec(String(subject.url || ""));
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    number: Number(match[4]),
    pull: match[3] === "pulls" || subject.type === "PullRequest"
  };
}

function notificationKind(reason, pull) {
  if (reason === "assign") return pull ? "PR assigned" : "issue assigned";
  if (reason === "review_requested") return "PR review requested";
  if (reason === "mention" || reason === "team_mention") return pull ? "PR mentioned" : "issue mentioned";
  return pull ? "PR activity" : "issue activity";
}

// Whether a listed thread is a pull request the bot takes part in: an own pull
// request or one it commented in. No explicit ask, so only the activity read
// decides whether there is new human work.
function notificationParticipating(reason, target) {
  return Boolean(target && target.pull) && PARTICIPATING_REASONS.indexOf(reason) !== -1;
}

// Whether inspecting a listed thread can queue work: an explicit ask, CI
// activity, a pull request the bot takes part in, or an item the poller
// already tracks. It mirrors the noise decision in the sweep, so ordering
// never changes what a thread does - only when it is inspected. Deciding here
// needs no MCP call.
function notificationActionable(thread) {
  if (!thread || thread.unread === false) return false;
  const threadId = String(thread.id || "");
  if (!threadId) return false;
  // Already inspected at this thread state: only its read marker is missing.
  if (notificationSeen[threadId] === String(thread.updated_at || "")) return false;
  const reason = String(thread.reason || "");
  if (reason === "ci_activity" || ACTIONABLE_REASONS.indexOf(reason) !== -1) return true;
  const target = notificationTarget(thread);
  if (!target) return false;
  if (notificationParticipating(reason, target)) return true;
  const key = target.owner + "/" + target.repo + "#" + target.number;
  return Boolean(trackedKeys[key] || (previous.seen || {})[key]);
}

// Sweep order of a listed window. The API always answers newest first and
// cannot sort, so oldest-first is reconstructed here: actionable threads go
// before the ones that only need a read marker (a backlog of subscription
// noise must not spend the run budget ahead of an old task), and within each
// group the oldest activity is first. The thread id breaks exact ties.
function notificationSweepOrder(threads) {
  const keyed = threads.map((thread, index) => {
    const parsed = Date.parse(String((thread && thread.updated_at) || ""));
    return {
      thread,
      index,
      tier: notificationActionable(thread) ? 0 : 1,
      // An unparsable stamp is treated as the oldest, like a missing one.
      age: Number.isFinite(parsed) ? parsed : 0,
      id: String((thread && thread.id) || "")
    };
  });
  keyed.sort((left, right) =>
    left.tier - right.tier ||
    left.age - right.age ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0) ||
    left.index - right.index);
  return keyed.map((item) => item.thread);
}

  if (notificationThreads) {
    const threads = notificationSweepOrder(notificationThreads);
    const listed = {};
    for (const thread of notificationThreads) {
      if (thread && thread.id !== undefined && thread.id !== null) listed[String(thread.id)] = thread;
    }
    // Threads acknowledged by this run: the listing still shows them unread.
    const ackedThisRun = {};
    // An ack recorded by an earlier run is safe to apply: that run's queued
    // state was persisted. It is dismissed only when this listing confirms
    // that no newer event arrived since it was recorded; newer activity is
    // handed back to the main loop first (seen cache reset). A thread outside
    // the listed window is left alone until the listing reaches it again.
    // Unavoidable race: an event arriving between this listing and the dismiss
    // can still be marked read - the queued work is already durable, so
    // nothing is lost, but the marker cannot be atomic with the listing.
    for (const [threadId, record] of Object.entries(notificationAck)) {
      if (!hasBudget()) {
        // The remaining acknowledgements are applied on the next run.
        markIncomplete(RUN_BUDGET_REASON);
        break;
      }
      const thread = listed[threadId];
      if (!thread) continue;
      const threadStamp = String(thread.updated_at || "");
      if (record.stamp && threadStamp && threadStamp > record.stamp) {
        delete notificationAck[threadId];
        delete notificationSeen[threadId];
        continue;
      }
      try {
        // A 204/empty result is success; an MCP error envelope is not.
        const dismissed = await githubCall(() =>
          tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].dismiss_notification({ threadID: threadId, state: "read" })
        );
        if (dismissed === RATE_LIMITED) {
          runIncomplete = true;
          break;
        }
        checkToolSuccess(dismissed);
        ackedThisRun[threadId] = true;
        notificationSeen[threadId] = record.stamp || threadStamp || notificationSeen[threadId] || "";
        delete notificationAck[threadId];
      } catch (err) {
        const message = String(err && err.message ? err.message : err);
        if (/404|not found/i.test(message)) {
          // The thread is gone: nothing left to mark.
          delete notificationAck[threadId];
          continue;
        }
        record.attempts = (record.attempts || 0) + 1;
        record.lastError = clip(message, 300);
        console.error("dismiss failed for thread " + threadId + ": " + message);
        if (record.attempts >= MAX_NOTIFICATION_ACK_ATTEMPTS) {
          // Give up on the read marker only: the queued work is not lost.
          reportFailure("dismiss notification " + threadId, message);
          delete notificationAck[threadId];
        }
      }
    }
    // Sweep a thread that needs no work: mark it read and remember it. The
    // inbox belongs to the bot, so inspected threads do not pile up; a failed
    // dismiss leaves it unread and is retried on the next run. A thread
    // acknowledged in this same run is not swept twice.
    async function markThreadRead(threadId, threadStamp) {
      if (ackedThisRun[threadId]) return true;
      try {
        const dismissed = await githubCall(() =>
          tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].dismiss_notification({ threadID: threadId, state: "read" })
        );
        if (dismissed === RATE_LIMITED) {
          runIncomplete = true;
          return false;
        }
        checkToolSuccess(dismissed);
        notificationSeen[threadId] = threadStamp;
        return true;
      } catch (err) {
        const message = String(err && err.message ? err.message : err);
        // A 404 means the thread is gone; anything else is retried next run.
        if (!/404|not found/i.test(message)) reportFailure("mark notification read " + threadId, message);
        return false;
      }
    }
    for (const thread of threads) {
      if (rateLimitHit) {
        // The remaining threads are left unread for the next run after backoff.
        runIncomplete = true;
        break;
      }
      if (!hasBudget()) {
        // The rest stays unread (and unseen).
        markIncomplete(RUN_BUDGET_REASON);
        break;
      }
      if (!thread || thread.unread === false) continue;
      const threadId = String(thread.id || "");
      if (!threadId || ackedThisRun[threadId]) continue;
      const threadStamp = String(thread.updated_at || "");
      // Already inspected at this thread state: nothing new to queue, but an
      // inspected thread must not stay unread forever - sweep it.
      if (notificationSeen[threadId] === threadStamp) {
        if (thread.unread !== false) await markThreadRead(threadId, threadStamp);
        continue;
      }
      const reason = String(thread.reason || "");
      // CI activity points at a workflow run, not at an issue: map a failed
      // run back to its open pull request and queue that.
      if (reason === "ci_activity") {
        const subject = thread.subject || {};
        const runId = (/(\d+)(?:[?#]|$)/.exec(String(subject.url || "")) || [])[1];
        const repoFull = String((thread.repository && thread.repository.full_name) || "");
        const parts = repoFull.split("/");
        let ciKey = null;
        let ciDeferred = false;
        if (runId && /fail/i.test(String(subject.title || "")) && parts.length === 2) {
          try {
            const runResult = await githubCall(() =>
              tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].actions_get({
                method: "get_workflow_run",
                owner: parts[0],
                repo: parts[1],
                resource_id: runId
              })
            );
            if (runResult === RATE_LIMITED) {
              runIncomplete = true;
              break;
            }
            const runData = JSON.parse(JSON.stringify(runResult)).workflow_run;
            const runInfo = (runData && runData.workflow_run) || runData;
            const branch = runInfo && runInfo.conclusion === "failure" ? runInfo.head_branch : null;
            if (branch && !hasBudget()) {
              // The budget ended between the two reads: leave the thread for
              // the next run instead of dismissing it unprocessed.
              ciDeferred = true;
            } else if (branch) {
              const openPrs = await githubCall(() =>
                tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].list_pull_requests({ owner: parts[0], repo: parts[1], state: "open", perPage: 100 })
              );
              if (openPrs === RATE_LIMITED) {
                runIncomplete = true;
                break;
              }
              const pull = (openPrs || []).find((entry) => entry.head && entry.head.ref === branch);
              if (pull) {
                ciKey = repoFull + "#" + pull.number;
                pull.repository_url = "https://api.github.com/repos/" + repoFull;
                // The endpoint returns pull requests by definition: keep the
                // marker even if the response has no pull_request field or an
                // unusual URL.
                if (!pull.pull_request) pull.pull_request = { html_url: pull.html_url || "" };
                ciDeferred = (await trackItem(pull, "CI failed")) === "deferred";
              }
            }
          } catch (err) {
            // Left unread: retried on the next run.
            reportFailure("read CI workflow run", err, repoFull + "#" + runId);
            continue;
          }
        }
        // Out of budget: the thread is neither queued nor dismissed, so it
        // stays unread for the next run.
        if (ciDeferred) {
          markIncomplete(RUN_BUDGET_REASON);
          continue;
        }
        if (ciKey && queue.get(ciKey)) {
          if (!notificationAck[threadId]) notificationAck[threadId] = { key: ciKey, stamp: threadStamp, attempts: 0 };
        } else {
          // Nothing to dispatch (no failed run or no open PR): clear it.
          try {
            const cleared = await githubCall(() =>
              tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].dismiss_notification({ threadID: threadId, state: "read" })
            );
            if (cleared === RATE_LIMITED) {
              runIncomplete = true;
              break;
            }
            checkToolSuccess(cleared);
            notificationSeen[threadId] = threadStamp;
          } catch (err) {
            // Retried on the next run.
            reportFailure("dismiss CI notification " + threadId, err);
          }
        }
        continue;
      }
      const target = notificationTarget(thread);
      if (!target) {
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      const key = target.owner + "/" + target.repo + "#" + target.number;
      // Only explicit asks, participating pull requests and items the poller
      // already tracks are inspected; arbitrary subscription noise is swept
      // unread -> read without work.
      if (ACTIONABLE_REASONS.indexOf(reason) === -1 && !notificationParticipating(reason, target) &&
          !trackedKeys[key] && !(previous.seen || {})[key]) {
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      let issue = null;
      try {
        const read = await githubCall(() =>
          tools["{{POLLER_GITHUB_MCP_SERVER:github}}"].issue_read({
            owner: target.owner,
            repo: target.repo,
            issue_number: target.number,
            method: "get"
          })
        );
        if (read === RATE_LIMITED) {
          runIncomplete = true;
          break;
        }
        issue = read && read.issue ? read.issue : read;
      } catch (err) {
        // Left unread and unacknowledged: retried on the next run.
        reportFailure("read notification target", err, key);
        continue;
      }
      if (!issue || !issue.number) {
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      // Prefer the issue's own MCP field when it reports a type; the
      // notification URL/type is only a fallback.
      const issueType = mcpTicketType(issue);
      const isPull = issueType ? issueType === "pr" : target.pull;
      const htmlUrl =
        issue.html_url ||
        "https://github.com/" + target.owner + "/" + target.repo + (isPull ? "/pull/" : "/issues/") + target.number;
      // The same shape the search API returns, so the same trackItem logic
      // (stamps, bot attribution, queueing) applies to both channels.
      const item = {
        number: issue.number,
        title: issue.title || (thread.subject && thread.subject.title) || "",
        html_url: htmlUrl,
        repository_url: "https://api.github.com/repos/" + target.owner + "/" + target.repo,
        updated_at: issue.updated_at || threadStamp,
        comments: issue.comments || 0,
        user: issue.user,
        state: typeof issue.state === "string" ? issue.state : undefined,
        pull_request: isPull ? { html_url: htmlUrl } : undefined
      };
      // Whether the search already tracks this item this run (then normal
      // pruning applies); a notification-only entry is retained below.
      const searchTracked = !!trackedKeys[key];
      const status = await trackItem(item, notificationKind(reason, isPull));
      if (status === "deferred") {
        // Out of budget: nothing was queued for this thread, so it must stay
        // unread and unacknowledged for the next run.
        continue;
      }
      if (status === "ignored") {
        // Bot noise: nothing to dispatch.
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      if (queue.get(key)) {
        // Queued by this notification alone (no search result tracks the
        // item yet): keep it across polls until the dispatcher delivers it.
        if (!searchTracked) {
          queue.get(key).notification = true;
          queue.get(key).queuedAt = queue.get(key).queuedAt || new Date().toISOString();
        }
        // Durable once this run's state is persisted; marked read next run.
        if (!notificationAck[threadId]) {
          notificationAck[threadId] = { key, stamp: threadStamp, attempts: 0 };
        }
      } else {
        await markThreadRead(threadId, threadStamp);
      }
    }
    // Forget threads that are no longer listed.
    for (const threadId of Object.keys(notificationSeen)) {
      if (!listed[threadId] && !notificationAck[threadId]) delete notificationSeen[threadId];
    }
  }

// Preserve previous cache entries for items that are not in the current
// search results, so an already handled item does not re-wake when it
// reappears. The review epoch is NOT preserved: it must mirror the currently
// outstanding requests, otherwise a re-request could never start a new epoch.
for (const key of Object.keys(previous.seen || {})) {
  if (!Object.prototype.hasOwnProperty.call(seen, key)) seen[key] = previous.seen[key];
}

const allowed = {};
for (const key of Object.keys(trackedKeys)) allowed[key] = true;
for (const key of Object.keys(reviewEpoch)) allowed[key] = true;
// Notification-only entries are durable work the dispatcher has not necessarily
// delivered yet; the search may not see the item for a while, so they are
// kept for a bounded time instead of being pruned on the next poll.
const retained = {};
for (const entry of previous.pending || []) {
  if (!entry) continue;
  // The search did not run this pass: nothing queued earlier was inspected,
  // whatever queued it, so keep it for the bounded time instead of pruning it.
  // Comment-scan entries are also kept: once the cursor moves past the item,
  // the search no longer returns it.
  const mentionScanEntry = typeof entry.kind === "string" && /mentioned in comment$/.test(entry.kind);
  if (!entry.notification && !mentionScanEntry && searchFallback) continue;
  let queuedAt = Date.parse(entry.queuedAt || "");
  if (!Number.isFinite(queuedAt)) {
    // Entries from before the queue carried a time start their window now.
    entry.queuedAt = new Date(nowMs).toISOString();
    queuedAt = nowMs;
  }
  if (nowMs - queuedAt < PENDING_TTL_MS) retained[entry.key] = true;
}
const previousByKey = {};
for (const entry of previous.pending || []) previousByKey[entry.key] = entry;
// The queue holds everything still tracked; the dispatcher drains it by stamp. A
// run cut short by the budget did not inspect everything, so it never prunes
// an entry it simply did not reach.
queue.retain((entry, key) => Boolean(allowed[key] || retained[key] || (runIncomplete && previousByKey[key])));
const pending = queue.all();

// Apply the acknowledgement markers collected for this pass and the ones left
// over by earlier passes. Best effort: a failed call never blocks the queue,
// and a marker the budget skipped stays in the state for the next pass.
const remainingReactions = [];
for (let index = 0; index < reactions.length; index += 1) {
  const marker = reactions[index];
  if (!hasBudget()) {
    // Keep every unprocessed marker, not just the first: the persisted
    // watermark would otherwise hide them from all later passes.
    remainingReactions.push(...reactions.slice(index));
    markIncomplete(RUN_BUDGET_REASON);
    break;
  }
  try {
    const reactionResult = await applyReaction(marker);
    if (reactionResult === RATE_LIMITED) {
      // The marker is optional and retried after the backoff. Once rate
      // limited the gate short-circuits the rest without making another call.
      remainingReactions.push(...reactions.slice(index));
      runIncomplete = true;
      break;
    }
  } catch (err) {
    // The marker is optional; the queue is not.
    const message = String(err && err.message ? err.message : err);
    console.error("reaction failed for " + marker.key + ": " + message);
    // A 404 is a deleted comment; anything else is a real API failure.
    if (!/404|not found/i.test(message)) reportFailure("add reaction", message, marker.key);
  }
}

const incomplete = incompleteMarker();
if (incomplete) {
  console.log("run incomplete: " + incomplete.message);
}

// Hand off at least one queued failure per run and fit the whole result into
// the runtime's output budget; undelivered work is never dropped to fit.
const report = takeReport(previous);
const result = fitOutput({
  // The GitHub policy is stored once; v3 queue entries reference it and the
  // dispatcher appends it at delivery. Older versions stay referenced by entries
  // queued before a policy update.
  policy: GITHUB_INSTRUCTIONS,
  policies: policyState(pending),
  // The admission budget is published so the dispatcher reports queue pressure
  // against the real number instead of a copy.
  queueBudget: queue.budget,
  seen,
  reviewEpoch,
  pending,
  // Markers the budget did not let this pass apply.
  reactions: remainingReactions,
  lastError: null,
  rateLimit: rateLimitStateFor(previousRateLimit, rateLimitHit),
  // Per-scope updated_at cursors of the incremental comment scan.
  scan,
  // Where the round-robin discovery resumes on the next run, and the
  // candidates it found but could not process yet.
  searchCursor: nextSearchCursor,
  discovered,
  notifications: { seen: notificationSeen, ack: notificationAck },
  lastNotificationsError: lastNotificationsError ? clip(lastNotificationsError, 400) : null,
  reported: report.reported,
  pendingReports: report.pendingReports,
  ...runMetrics(),
  // The explicit marker of a pass that did not inspect everything; omitted on
  // a complete pass.
  ...(incomplete ? { incomplete } : {})
});
publishStatus(result, null);
return result;
