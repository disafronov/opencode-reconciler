// Deployment parameters: {{NAME}} (mandatory) and {{NAME:default}} (optional)
// are substituted by the reconciler from its environment before the
// automation is published.
const BOT_LOGIN = "{{BOT_LOGIN}}";
const BOT_EMAIL = "{{BOT_EMAIL}}";
// The maintainer whose repositories are scanned for comment mentions.
const MAINTAINER_LOGIN = "{{MAINTAINER_LOGIN}}";
// Overlap for the incremental comment scan (index lag and clock skew).
const MENTION_OVERLAP_MS = 10 * 60 * 1000;
// Upper bound of recently updated items scanned per run.
const MAX_SCAN = 20;
// Notification channel (declared early: the listing runs before the search).
const ACTIONABLE_REASONS = ["assign", "mention", "review_requested", "team_mention"];
// Keep a pass small: an actionable PR can require six sequential MCP calls.
const NOTIFICATION_PAGE_SIZE = {{POLLER_NOTIFICATION_PAGE_SIZE:3}};
const MAX_NOTIFICATION_PAGES = {{POLLER_MAX_NOTIFICATION_PAGES:1}};
const MAX_NOTIFICATION_ACK_ATTEMPTS = 10;
const SEARCH_ON_EMPTY_NOTIFICATIONS = {{POLLER_SEARCH_ON_EMPTY_NOTIFICATIONS:0}} === 1;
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
const failures = [];

// ---- output budget ---------------------------------------------------------
// The automation runtime serializes the returned value and rejects it above
// 32768 UTF-8 bytes (OpenCode 2.5.x: packages/core/src/automation/code.ts).
// The state wrapper, every queued ticket, the dedup caches and the optional
// failure handoff all share that one budget.
// Headroom below the hard limit for the runtime wrapper and a handoff that
// grows while the state is fitted.
const OUTPUT_BUDGET_BYTES = 32000;
// Per-section caps applied while the state is built and again by fitOutput.
// Work-bearing sections are never discarded to fit: pending entries are
// admission-controlled, and queued failure reports are handed off instead.
const PENDING_BUDGET_BYTES = 20000;
const SEEN_BUDGET_BYTES = 6000;
const DISCOVERED_BUDGET_BYTES = 3000;
const REPORTED_BUDGET_BYTES = 2500;
const NOTIFICATION_BUDGET_BYTES = 4000;

// UTF-8 byte length of a string, the unit the runtime measures. The sandbox
// provides no Buffer or TextEncoder guarantee, so count code points directly.
function utf8Length(text) {
  let bytes = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Serialized size of any state section.
function jsonBytes(value) {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : utf8Length(text);
}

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

// Only GitHub policy belongs here. Runner supplies the execution contract.
const GITHUB_INSTRUCTIONS = /* POLLER_TEXT:instructions */ null;

// The ticket-specific part of the task prompt. The GitHub policy is stored
// once per state (`policy`) and appended by the runner at delivery time, so it
// is not repeated inside every queued entry.
function itemText(entry) {
  return "- [" + entry.kind + "] " + entry.title + " (" + entry.repo + "): " + entry.url +
    (entry.author ? " [opened by " + entry.author + "]" : "");
}

// The queue contract this poller produces. Version 3 moved the repeated GitHub
// policy out of each entry into the state; the runner appends it.
const CONTRACT_VERSION = 3;
const POLICY_SUFFIX = "\n\n" + GITHUB_INSTRUCTIONS;
// The policy a v3 entry was queued under is referenced by its fingerprint, so
// a policy update never rewrites the prompt of already queued work.
const CURRENT_POLICY_ID = fingerprint(GITHUB_INSTRUCTIONS);

// Upgrade a retained entry without changing its identity, stamp or event.
// A v2 entry whose text carries exactly the current policy becomes v3; one
// carrying different text keeps its complete prompt and stays v2 (the runner
// still delivers v2), so a rolling policy change never rewrites a prompt.
// The v1 queue contained only generated prompts: rebuild those.
// `previousPolicyId` is the policy the state was last written with; an
// existing v3 entry without an id was queued under it.
function versionEntry(entry, previousPolicyId) {
  if (!entry) return entry;
  const migrated = { ...entry };
  if (!migrated.ticketType) {
    migrated.ticketType = /\/pull\/\d+/.test(migrated.url || "") || /^PR\b/.test(migrated.kind || "") ? "pr" : "issue";
  }
  if (migrated.contractVersion === CONTRACT_VERSION) {
    // A v3 entry always carries its ticket text and the policy it was
    // queued under; the text is appended by the runner at delivery.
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
  return intro + body + "\nInvestigate the " + AUTOMATION + " automation and fix it or report it.";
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

// Invitations with a live retry record keep their attempts and backoff across
// runs: forgetting one would reset its backoff and retry an invitation that is
// deliberately waiting. Only settled (accepted/gone) records are forgotten -
// a still-listed one is merely re-listed, and an unknown one stays visible.
function settledInvitation(entry) {
  return Boolean(entry && (entry.state === "accepted" || entry.state === "gone"));
}
function dropInvitation(invitations) {
  if (!invitations || typeof invitations !== "object") return false;
  const settled = Object.keys(invitations).find((key) => settledInvitation(invitations[key]));
  if (!settled) return false;
  delete invitations[settled];
  return true;
}

// Keep every section inside its own cap even when the whole value fits; the
// caps are the first line of defence, fitOutput is the guarantee.
function trimCappedSections(state) {
  // Entries used by this pass are evicted last: dropping them would cost a
  // re-inspection (and a re-queue of the same stamp) on the very next run.
  trimMapTo(state.seen, SEEN_BUDGET_BYTES, (entry, key) => (trackedKeys[key] ? "~" : "") + ((entry && entry.u) || ""));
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
  state.invitations = object(state.invitations);
  state.reported = object(state.reported);
  state.pendingReports = array(state.pendingReports);
  state.discovered = array(state.discovered);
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
    if (dropInvitation(state.invitations)) return true;
    // Only v3 entries read the shared policy; a v2 entry carries its own.
    if ((state.policy || state.policies) && !array(state.pending).some((entry) => entry && entry.contractVersion === 3)) {
      delete state.policy;
      delete state.policies;
      return true;
    }
    if (allowHandoff && state.pendingReports.length > 0) return handoffReport(state, handed);
    if (dropOldest(state.notifications.ack, (record) => record && record.stamp)) return true;
    if (dropOldest(state.seen, (entry, key) => (trackedKeys[key] ? "~" : "") + ((entry && entry.u) || ""))) return true;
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

// The bot's own comments, reviews and commits bump updated_at. Wake only when
// the latest visible activity is someone else's.
async function latestActivity(item) {
  const parts = repoOf(item).split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const repo = parts[1];
  const events = [];

  if (!hasBudget()) return WORK_DEFERRED;
  try {
    const thread = await tools.github.issue_read({
      owner,
      repo,
      issue_number: item.number,
      method: "get_comments",
      perPage: 100
    });
    for (const comment of thread.comments || []) {
      events.push({ at: comment.created_at || "", author: comment.user ? comment.user.login : null, id: comment.id, source: "comment" });
    }
  } catch (err) {
    // Fail open: unknown activity keeps the item eligible.
    reportFailure("read activity for " + keyOf(item), err);
  }

  if (item.pull_request) {
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const reviews = await tools.github.pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_reviews",
        perPage: 100
      });
      for (const review of reviews || []) {
        events.push({ at: review.submitted_at || "", author: review.user ? review.user.login : null, source: "review" });
      }
    } catch (err) {
      // Fail open.
      reportFailure("read reviews for " + keyOf(item), err);
    }
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      // Inline review comments carry mentions too; a submitted review alone
      // does not reveal them.
      const threads = await tools.github.pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_review_comments",
        perPage: 100
      });
      for (const thread of threads.review_threads || []) {
        for (const comment of thread.comments || []) {
          events.push({ at: comment.created_at || "", author: comment.user ? comment.user.login : null, id: comment.id, source: "review_comment" });
        }
      }
    } catch (err) {
      // Fail open.
      reportFailure("read review comments for " + keyOf(item), err);
    }
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const commits = await tools.github.pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_commits",
        perPage: 100
      });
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
  for (const event of events) {
    if (!event.at) continue;
    if (!latest || event.at > latest.at) latest = event;
  }
  return latest;
}

// Comment mentions are invisible to the GitHub search index (comment text is
// not indexed), so recently updated items are read directly.
async function hasRecentMention(item, sinceIso) {
  const parts = repoOf(item).split("/");
  if (parts.length !== 2) return false;
  const owner = parts[0];
  const repo = parts[1];
  const events = [];
  if (!hasBudget()) return WORK_DEFERRED;
  try {
    const thread = await tools.github.issue_read({
      owner,
      repo,
      issue_number: item.number,
      method: "get_comments",
      perPage: 100
    });
    for (const comment of thread.comments || []) {
      events.push({ at: comment.created_at || "", by: comment.user ? comment.user.login : "", body: comment.body || "" });
    }
  } catch (err) {
    // Fail open: the window is retried on the next run.
    reportFailure("read mention activity for " + keyOf(item), err);
  }
  if (item.pull_request) {
    if (!hasBudget()) return WORK_DEFERRED;
    try {
      const threads = await tools.github.pull_request_read({
        owner,
        repo,
        pullNumber: item.number,
        method: "get_review_comments",
        perPage: 100
      });
      for (const thread of threads.review_threads || []) {
        for (const comment of thread.comments || []) {
          events.push({ at: comment.created_at || "", by: comment.user ? comment.user.login : "", body: comment.body || "" });
        }
      }
    } catch (err) {
      // Fail open.
      reportFailure("read mention review comments for " + keyOf(item), err);
    }
  }
  const mention = new RegExp("@" + BOT_LOGIN + "\\b", "i");
  return events.some((event) => event.at >= sinceIso && event.by && event.by !== BOT_LOGIN && mention.test(event.body));
}

// ---- repository invitations ----------------------------------------------
// Invitations are accepted through the optional github-extra MCP backend
// (the two invitation tools of the GitHub invitations OpenAPI subset). When
// that backend is not deployed, or a call fails, the phase is skipped and the
// normal polling is untouched.
//
// The policy is data: an invitation is accepted only when its inviter or its
// repository owner is trusted. Everything else stays pending for a human.
const INVITATION_POLICY = {
  inviters: ["disafronov"],
  owners: ["disafronov"]
};
// The GET endpoint pages; ask for the maximum and cap the loop so a broken
// pagination can never spin forever.
const INVITATION_PAGE_SIZE = 100;
const MAX_INVITATION_PAGES = 5;
const MAX_INVITATION_ACCEPTS = {{POLLER_MAX_INVITATION_ACCEPTS:3}};
// A failing acceptance backs off across runs, with a cap so it always retries
// eventually: transient failures are never abandoned permanently.
const INVITATION_BACKOFF_BASE_MS = 5 * 60 * 1000;
const INVITATION_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const INVITATION_MAX_EXPONENT = 10;

// The backend answers with the GitHub JSON array (as an MCP text block or as
// structured content). Any other shape is an error, not an empty list.
function invitationItems(result) {
  const value = mcpJson(result);
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  throw new Error("unexpected invitation response: " + describeResult(result));
}

// The acceptance answers 204 No Content: an empty result is success, an MCP
// error envelope is not.
function checkToolSuccess(result) {
  mcpPayload(result);
}

function trustedLogin(list, login) {
  const value = String(login || "").toLowerCase();
  return !!value && list.some((candidate) => String(candidate).toLowerCase() === value);
}

// Accept trusted invitations deterministically: the complete pending list is
// read first, deduplicated and accepted in id order, so a mutation never
// changes what the same run would list afterwards. Never throws.
async function acceptInvitations(previous) {
  const tracked = previous.invitations && typeof previous.invitations === "object" ? previous.invitations : {};
  const outcome = { invitations: tracked, invitationsError: previous.invitationsError || null };
  // The backend is optional: a missing tool throws inside the try below and
  // skips the phase (the platform forbids inspecting the tools object).
  let listed = [];
  try {
    for (let page = 1; page <= MAX_INVITATION_PAGES; page += 1) {
      if (!hasBudget()) {
        // An incomplete snapshot is never acted on: keep the previous
        // tracking and retry the listing on the next run.
        runIncomplete = true;
        return outcome;
      }
      const pageItems = invitationItems(
        await tools["github-extra"].github_user_repository_invitations({ page, per_page: INVITATION_PAGE_SIZE })
      );
      listed.push(...pageItems);
      // A short page is the last one.
      if (pageItems.length < INVITATION_PAGE_SIZE) break;
    }
  } catch (err) {
    // Keep the previous tracking; the next run retries.
    outcome.invitationsError = String(err && err.message ? err.message : err);
    reportFailure("list invitations", err);
    return outcome;
  }
  outcome.invitationsError = null;

  // Snapshot complete: the same invitation can be listed on several pages.
  const byId = {};
  for (const invitation of listed) {
    if (invitation && invitation.id !== undefined && invitation.id !== null) {
      byId[String(invitation.id)] = invitation;
    }
  }
  const next = {};
  const ids = Object.keys(byId).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  let acceptedThisPass = 0;
  for (const id of ids) {
    const before = tracked[id];
    // Accepted or gone: wait until it leaves the listing, then forget it.
    if (before && (before.state === "accepted" || before.state === "gone")) {
      next[id] = before;
      continue;
    }
    const inviter = byId[id].inviter && byId[id].inviter.login;
    const owner = byId[id].repository && byId[id].repository.owner && byId[id].repository.owner.login;
    if (!trustedLogin(INVITATION_POLICY.inviters, inviter) && !trustedLogin(INVITATION_POLICY.owners, owner)) {
      // Unknown inviter/owner: left pending for a human.
      next[id] = before || { attempts: 0 };
      continue;
    }
    const attempts = (before && before.attempts) || 0;
    if (!/^\d+$/.test(id)) {
      // An id that is not a number can never be accepted; keep it visible.
      next[id] = before || { attempts: 0, lastError: "invalid invitation id" };
      continue;
    }
    // Exponential backoff across runs, capped: after a burst of failures the
    // invitation is retried later instead of being abandoned forever.
    if (before && before.nextAttemptAt && Date.parse(before.nextAttemptAt) > Date.now()) {
      next[id] = before;
      continue;
    }
    // Out of budget: carry the invitation untouched into the next run.
    if (!hasBudget()) {
      runIncomplete = true;
      next[id] = before || { attempts: 0 };
      continue;
    }
    if (acceptedThisPass >= MAX_INVITATION_ACCEPTS) {
      next[id] = before || { attempts: 0 };
      continue;
    }
    acceptedThisPass += 1;
    try {
      // HTTP 204: the invitation is accepted and the repository is already
      // usable by Git and the official MCP. An MCP error envelope is not a
      // success even though the tool call resolved.
      checkToolSuccess(await tools["github-extra"].github_user_repository_invitations_invitation_id({ invitation_id: Number(id) }));
      next[id] = { attempts: attempts + 1, state: "accepted", at: new Date().toISOString() };
      console.log("invitation accepted " + id);
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      console.error("invitation " + id + " failed: " + message);
      // The item is retried with backoff, so a single failure is normal; a
      // repeated one is reported once per message.
      if (attempts + 1 >= 3 && !/404|not found|already accepted|expired/i.test(message)) {
        reportFailure("accept invitation " + id, message);
      }
      if (/404|not found|already accepted|expired/i.test(message)) {
        // Expired, revoked or accepted elsewhere: never retried.
        next[id] = { attempts: attempts + 1, state: "gone", lastError: clip(message, 300) };
      } else {
        const delay = Math.min(
          INVITATION_BACKOFF_MAX_MS,
          INVITATION_BACKOFF_BASE_MS * Math.pow(2, Math.min(attempts, INVITATION_MAX_EXPONENT))
        );
        next[id] = {
          attempts: attempts + 1,
          lastError: clip(message, 300),
          nextAttemptAt: new Date(Date.now() + delay).toISOString()
        };
      }
    }
  }
  outcome.invitations = next;
  return outcome;
}

const fields = ["number", "title", "html_url", "updated_at", "comments", "repository_url", "pull_request", "user"];
const assignedQuery = "assignee:@me is:open -author:" + BOT_LOGIN;
const reviewQuery = "review-requested:@me is:open -author:" + BOT_LOGIN;
const authoredQuery = "author:@me is:pr is:open";
// A mention is an explicit request for the bot, in the body or a comment.
const mentionQuery = "mentions:@me is:open -author:" + BOT_LOGIN;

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

// Invitations are an independent phase: run them before the search so an
// early search failure can never skip them, and carry their outcome into the
// error return below.
const invitationOutcome = await acceptInvitations(previous);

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
// Rotating pagination cursor: a fixed first window would let persistent unread
// noise starve every thread behind it forever. Each run reads a bounded window
// and advances; a short page wraps back to the newest threads.
// A page cursor from a previous page size is not meaningful.
let nextNotificationPage = notificationSource.pageSize === NOTIFICATION_PAGE_SIZE && Number(notificationSource.page) > 0 ? Number(notificationSource.page) : 1;
const notificationStartPage = nextNotificationPage;
let lastNotificationsError = previous.lastNotificationsError || null;
// The listing happens before the search so a failure falls back to search in
// the same run instead of the next one. Both tools are needed: list to find
// the threads, dismiss to acknowledge them. Never mark_all_notifications_read.
let notificationThreads = null;
{
  try {
    notificationThreads = [];
    let page = nextNotificationPage;
    for (let index = 0; index < MAX_NOTIFICATION_PAGES; index += 1) {
      if (!hasBudget()) {
        // The window is incomplete: restart it on the next run.
        runIncomplete = true;
        nextNotificationPage = notificationStartPage;
        break;
      }
      const pageItems = notificationItems(
        await tools.github.list_notifications({ page, perPage: NOTIFICATION_PAGE_SIZE })
      );
      notificationThreads.push(...pageItems);
      if (pageItems.length < NOTIFICATION_PAGE_SIZE) {
        // The last page: the next run starts over at the newest threads.
        nextNotificationPage = 1;
        break;
      }
      page += 1;
      nextNotificationPage = page;
    }
    lastNotificationsError = null;
  } catch (err) {
    lastNotificationsError = String(err && err.message ? err.message : err);
    notificationThreads = null;
    console.error("notifications failed: " + lastNotificationsError + "; falling back to search");
    reportFailure("list notifications", err);
  }
}
// An empty later page only means the rotating window reached the end.
// Wait for the next pass to confirm that the inbox itself is empty.
const emptyNotificationFallback = SEARCH_ON_EMPTY_NOTIFICATIONS && notificationStartPage === 1 &&
  notificationThreads !== null && notificationThreads.length === 0;
const searchFallback = notificationThreads === null || emptyNotificationFallback;
if (emptyNotificationFallback) console.log("notification inbox empty; falling back to search");

const seen = {};
const pendingByKey = {};
for (const entry of previous.pending || []) pendingByKey[entry.key] = entry;

// Serialized size of the queue, array wrapper included: the admission check
// must protect the actual state the runtime will persist, not a sum of entries.
function pendingQueueBytes() {
  return jsonBytes(Object.values(pendingByKey));
}

// Backpressure for the queue: an entry is admitted only while the serialized
// queue stays inside its share of the output budget - a new key and the growth
// of a replacement alike. The caller defers the item entirely when it is not
// admitted - the old pending entry and its stamps are preserved, with no seen
// stamp, queue entry or notification acknowledgement for the new event - so it
// is retried after the runner has drained something.
function admitPending(key, entry) {
  const replaced = pendingByKey[key];
  const current = pendingQueueBytes();
  const bytes = jsonBytes(entry);
  const next = replaced
    ? current - jsonBytes(replaced) + bytes
    : current + bytes + (Object.keys(pendingByKey).length > 0 ? 1 : 0);
  return next <= PENDING_BUDGET_BYTES;
}

// Tracked items (assigned, authored, or mentioning the bot): queue them for
// new human activity. When updated_at changes but the latest visible event did
// not, the change is invisible (body edit, label, review request): queue it
// once instead of silently shadowing it. A new bot event is still ignored.
//
// The outcome is returned for callers that must acknowledge their source
// (notifications): "skipped" (already tracked this run), "unchanged" (nothing
// new), "ignored" (only bot activity), "deferred" (out of run budget) or
// "queued".
const trackedKeys = {};
async function trackItem(item, kind) {
  if (!item.number) return "skipped";
  const key = keyOf(item);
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
  if (!canStartRead(item.pull_request ? 4 : 1)) {
    runIncomplete = true;
    return "deferred";
  }
  trackedKeys[key] = true;
  const latest = await latestActivity(item);
  if (latest === WORK_DEFERRED) {
    // Nothing is cached or queued from a partial activity view.
    runIncomplete = true;
    return "deferred";
  }
  const eventKey = latest ? latest.at + "|" + (latest.author || "") : "";
  if (latest && latest.author === BOT_LOGIN) {
    const invisibleChange = old && eventKey === old.e;
    if (!invisibleChange) {
      seen[key] = { ...stamp, e: eventKey };
      return "ignored";
    }
  }
  const repo = repoOf(item);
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
    // The event that caused the queueing; the reaction goes on it when it is
    // a comment, and the runner dispatches the entry as it is.
    event: latest ? { at: latest.at, author: latest.author, id: latest.id || null, source: latest.source || null } : null,
    dispatch: true,
    commentId: latest && latest.id ? latest.id : null,
    commentSource: latest ? latest.source || null : null,
    // The session starts in its repository directory (the deployment layout).
    directory: repo.indexOf("/") === -1 || repo.indexOf("unknown/") === 0
      ? "/srv"
      : "/srv/github.com/" + repo,
    // When this work was queued: a pass that did not inspect it keeps it for a
    // bounded time so a slow runner can still deliver it.
    queuedAt: (pendingByKey[key] && pendingByKey[key].queuedAt) || new Date().toISOString(),
    contractVersion: CONTRACT_VERSION,
    ticketType: item.pull_request ? "pr" : "issue",
    // The policy version this task was queued under; it is never rewritten.
    policyId: CURRENT_POLICY_ID
  };
  entry.text = itemText(entry);
  if (!admitPending(key, entry)) {
    console.log("queue full; deferring " + key);
    runIncomplete = true;
    return "deferred";
  }
  seen[key] = { ...stamp, e: eventKey };
  pendingByKey[key] = entry;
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
    runIncomplete = true;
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
    runIncomplete = true;
    return null;
  }
  const result = await tools.github.search_issues({ query, fields, perPage: 100 });
  return result.items || [];
}
try {
  for (let offset = 0; offset < SEARCH_CHANNELS.length; offset += 1) {
    const index = (searchCursor + offset) % SEARCH_CHANNELS.length;
    const channel = SEARCH_CHANNELS[index][0];
    const items = await searchItems(SEARCH_CHANNELS[index][1]);
    // No budget: the next run resumes at this channel.
    if (items === null) break;
    if (channel === "assigned") assigned = items;
    else if (channel === "reviews") reviews = items;
    else if (channel === "authored") authored = items;
    else mentioned = items;
    nextSearchCursor = (index + 1) % SEARCH_CHANNELS.length;
  }
} catch (err) {
  error = String(err && err.message ? err.message : err);
  reportFailure("search issues", err);
}
}

if (error) {
  console.error("poller error: " + error);
  // Keep every other field (queue, invitation tracking, notification acks):
  // the automation state is replaced by the returned object.
  const report = takeReport(previous);
  const failed = {
    ...previous,
    // Entries migrated to v3 take their policy from the state; the runner
    // appends the version each entry was queued under.
    policy: GITHUB_INSTRUCTIONS,
    policies: policyState(previous.pending),
    invitations: invitationOutcome.invitations,
    invitationsError: invitationOutcome.invitationsError ? clip(invitationOutcome.invitationsError, 400) : null,
    lastError: clip(error, 400),
    reported: report.reported,
    pendingReports: report.pendingReports
  };
  // The fitter hands off at least one queued failure and keeps the whole
  // returned value inside the runtime's output budget.
  return fitOutput(failed);
}

// Incremental comment scan: read items updated since the last pass and look
// for a human comment that mentions the bot. The window is kept in state.
const nowMs = Date.now();
const sinceIso = previous.lastPoll
  ? new Date(Date.parse(previous.lastPoll) - MENTION_OVERLAP_MS).toISOString()
  : new Date(nowMs - 15 * 60 * 1000).toISOString();
const recentlyUpdated = [];
let scanFailed = false;
if (searchFallback) {
  try {
    for (const scope of ["user:" + MAINTAINER_LOGIN, "user:" + BOT_LOGIN]) {
      if (!hasBudget()) {
        // An incomplete scan must not advance the mention window.
        scanFailed = true;
        runIncomplete = true;
        break;
      }
      const result = await tools.github.search_issues({
        query: scope + " is:open updated:>=" + sinceIso + " sort:updated-desc",
        fields,
        perPage: MAX_SCAN
      });
      recentlyUpdated.push(...(result.items || []));
    }
  } catch (err) {
    // Keep the previous window; the scan is retried on the next run.
    scanFailed = true;
    reportFailure("scan recently updated items", err);
  }
}
for (const item of assigned) {
  const kind = item.pull_request ? "PR assigned" : "issue assigned";
  if ((await trackItem(item, kind)) === "deferred") rememberDiscovered(item, kind);
}
// Own PRs need review feedback too: a human review or comment wakes the worker.
for (const item of authored) {
  if ((await trackItem(item, "PR authored")) === "deferred") rememberDiscovered(item, "PR authored");
}
// Mentions are an explicit ask; track them after the higher-priority kinds.
for (const item of mentioned) {
  const kind = item.pull_request ? "PR mentioned" : "issue mentioned";
  if ((await trackItem(item, kind)) === "deferred") rememberDiscovered(item, kind);
}
// Mentions written in comments cannot be found by search; use the scan.
for (const item of recentlyUpdated.slice(0, MAX_SCAN)) {
  if (!item.number) continue;
  if (!hasBudget()) {
    runIncomplete = true;
    break;
  }
  const mentionedRecently = await hasRecentMention(item, sinceIso);
  if (mentionedRecently === WORK_DEFERRED) {
    // The item was not classified: the window is retried on the next run.
    runIncomplete = true;
    break;
  }
  if (mentionedRecently) {
    await trackItem(item, item.pull_request ? "PR mentioned in comment" : "issue mentioned in comment");
  }
}
// The mention window only advances when the scan and every mention in it were
// actually processed: an incomplete pass keeps the previous watermark.
const nextPoll = !searchFallback
  ? previous.lastPoll
  : scanFailed || runIncomplete
    ? previous.lastPoll
    : new Date(nowMs).toISOString();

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
    queuedAt: (pendingByKey[key] && pendingByKey[key].queuedAt) || new Date().toISOString(),
    contractVersion: CONTRACT_VERSION,
    ticketType: item.pull_request ? "pr" : "issue",
    // The policy version this task was queued under; it is never rewritten.
    policyId: CURRENT_POLICY_ID
  };
  entry.text = itemText(entry);
  if (!admitPending(key, entry)) {
    // Not queued: the epoch must not record this request as handled, or the
    // next pass would skip it forever.
    delete reviewEpoch[key];
    runIncomplete = true;
    continue;
  }
  pendingByKey[key] = entry;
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
// item the search does not see yet), so the runner must still be able to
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

  if (notificationThreads) {
    const threads = notificationThreads;
    const listed = {};
    for (const thread of threads) {
      if (thread && thread.id !== undefined && thread.id !== null) listed[String(thread.id)] = thread;
    }
    // Threads acknowledged by this run: the listing still shows them unread.
    const ackedThisRun = {};
    // A thread was left unprocessed: the window is retried from its first page.
    let sweepIncomplete = false;
    // An ack recorded by an earlier run is safe to apply: that run's queued
    // state was persisted. It is dismissed only when this listing confirms
    // that no newer event arrived since it was recorded; newer activity is
    // handed back to the main loop first (seen cache reset). A thread outside
    // the rotating window is left alone until its page comes around.
    // Unavoidable race: an event arriving between this listing and the dismiss
    // can still be marked read - the queued work is already durable, so
    // nothing is lost, but the marker cannot be atomic with the listing.
    for (const [threadId, record] of Object.entries(notificationAck)) {
      if (!hasBudget()) {
        // The remaining acknowledgements are applied on the next run.
        runIncomplete = true;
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
        checkToolSuccess(await tools.github.dismiss_notification({ threadID: threadId, state: "read" }));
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
        checkToolSuccess(await tools.github.dismiss_notification({ threadID: threadId, state: "read" }));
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
      if (!hasBudget()) {
        // The rest stays unread (and unseen).
        runIncomplete = true;
        sweepIncomplete = true;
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
            const runResult = await tools.github.actions_get({
              method: "get_workflow_run",
              owner: parts[0],
              repo: parts[1],
              resource_id: runId
            });
            const runData = JSON.parse(JSON.stringify(runResult)).workflow_run;
            const runInfo = (runData && runData.workflow_run) || runData;
            const branch = runInfo && runInfo.conclusion === "failure" ? runInfo.head_branch : null;
            if (branch && !hasBudget()) {
              // The budget ended between the two reads: leave the thread for
              // the next run instead of dismissing it unprocessed.
              ciDeferred = true;
            } else if (branch) {
              const openPrs = await tools.github.list_pull_requests({ owner: parts[0], repo: parts[1], state: "open", perPage: 100 });
              const pull = (openPrs || []).find((entry) => entry.head && entry.head.ref === branch);
              if (pull) {
                ciKey = repoFull + "#" + pull.number;
                pull.repository_url = "https://api.github.com/repos/" + repoFull;
                ciDeferred = (await trackItem(pull, "CI failed")) === "deferred";
              }
            }
          } catch (err) {
            // Left unread: retried on the next run.
            reportFailure("read CI workflow run", err, repoFull + "#" + runId);
            continue;
          }
        }
        // Out of budget: the thread is neither queued nor dismissed, and the
        // window is retried.
        if (ciDeferred) {
          runIncomplete = true;
          sweepIncomplete = true;
          continue;
        }
        if (ciKey && pendingByKey[ciKey]) {
          if (!notificationAck[threadId]) notificationAck[threadId] = { key: ciKey, stamp: threadStamp, attempts: 0 };
        } else {
          // Nothing to dispatch (no failed run or no open PR): clear it.
          try {
            checkToolSuccess(await tools.github.dismiss_notification({ threadID: threadId, state: "read" }));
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
      // Only explicit asks and items the poller already tracks are dispatched;
      // arbitrary subscription noise is swept unread -> read without work.
      if (ACTIONABLE_REASONS.indexOf(reason) === -1 && !trackedKeys[key] && !(previous.seen || {})[key]) {
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      let issue = null;
      try {
        const read = await tools.github.issue_read({
          owner: target.owner,
          repo: target.repo,
          issue_number: target.number,
          method: "get"
        });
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
      const htmlUrl =
        issue.html_url ||
        "https://github.com/" + target.owner + "/" + target.repo + (target.pull ? "/pull/" : "/issues/") + target.number;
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
        pull_request: target.pull ? { html_url: htmlUrl } : undefined
      };
      // Whether the search already tracks this item this run (then normal
      // pruning applies); a notification-only entry is retained below.
      const searchTracked = !!trackedKeys[key];
      const status = await trackItem(item, notificationKind(reason, target.pull));
      if (status === "deferred") {
        // Out of budget: nothing was queued for this thread, so it must stay
        // unread and unacknowledged, and the window is retried, for the next
        // run.
        sweepIncomplete = true;
        continue;
      }
      if (status === "ignored") {
        // Bot noise: nothing to dispatch.
        await markThreadRead(threadId, threadStamp);
        continue;
      }
      if (pendingByKey[key]) {
        // Queued by this notification alone (no search result tracks the
        // item yet): keep it across polls until the runner delivers it.
        if (!searchTracked) {
          pendingByKey[key].notification = true;
          pendingByKey[key].queuedAt = pendingByKey[key].queuedAt || new Date().toISOString();
        }
        // Durable once this run's state is persisted; marked read next run.
        if (!notificationAck[threadId]) {
          notificationAck[threadId] = { key, stamp: threadStamp, attempts: 0 };
        }
      } else {
        await markThreadRead(threadId, threadStamp);
      }
    }
    // An interrupted sweep retries its window from the first page; the queue
    // is kept because the run is incomplete.
    if (sweepIncomplete) nextNotificationPage = notificationStartPage;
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
// Notification-only entries are durable work the runner has not necessarily
// delivered yet; the search may not see the item for a while, so they are
// kept for a bounded time instead of being pruned on the next poll.
const retained = {};
for (const entry of previous.pending || []) {
  if (!entry) continue;
  // The search did not run this pass: nothing queued earlier was inspected,
  // whatever queued it, so keep it for the bounded time instead of pruning it.
  if (!entry.notification && searchFallback) continue;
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
// The queue holds everything still tracked; the runner drains it by stamp. A
// run cut short by the budget did not inspect everything, so it never prunes
// an entry it simply did not reach.
const pending = Object.keys(pendingByKey)
  .filter((key) => allowed[key] || retained[key] || (runIncomplete && previousByKey[key]))
  .map((key) => pendingByKey[key]);

// Mark newly queued items with an eyes reaction so the maintainer can see
// that the bot picked them up. Best effort: a failed call never blocks.
for (const entry of pending) {
  // React once per activity stamp, not only when the item first appears. A
  // marker left by an earlier cut pass retries a reaction the budget skipped.
  const before = previousByKey[entry.key];
  if (before && before.stamp === entry.stamp && !entry.reactionPending) continue;
  // The bot's own activity is not an acknowledgement target. The entry's own
  // event decides, never the newer seen cache.
  if (entry.event && entry.event.author === BOT_LOGIN) continue;
  const parts = entry.repo.split("/");
  if (parts.length !== 2) continue;
  if (!hasBudget()) {
    // Remember every skipped marker, not just the first: the persisted stamp
    // would otherwise hide them from all later passes. Each is retried.
    entry.reactionPending = true;
    runIncomplete = true;
    continue;
  }
  try {
    if (entry.commentId && entry.commentSource === "comment") {
      // React on the comment that caused the work, not only on the item.
      await tools.github.add_issue_comment({
        owner: parts[0],
        repo: parts[1],
        issue_number: entry.number,
        comment_id: entry.commentId,
        reaction: "eyes"
      });
    } else if (entry.commentId && entry.commentSource === "review_comment") {
      await tools.github.add_reply_to_pull_request_comment({
        owner: parts[0],
        repo: parts[1],
        commentId: entry.commentId,
        reaction: "eyes"
      });
    } else {
      await tools.github.add_issue_comment({
        owner: parts[0],
        repo: parts[1],
        issue_number: entry.number,
        reaction: "eyes"
      });
    }
  } catch (err) {
    // The marker is optional; the queue is not.
    const message = String(err && err.message ? err.message : err);
    console.error("reaction failed for " + entry.key + ": " + message);
    // A 404 is a deleted comment; anything else is a real API failure.
    if (!/404|not found/i.test(message)) reportFailure("add reaction", message, entry.key);
  }
  // Attempted either way: the marker exists only for a skipped attempt.
  delete entry.reactionPending;
}

if (runIncomplete) {
  console.log("run incomplete after " + (Date.now() - RUN_STARTED_AT) + "ms; the remaining work is retried on the next run");
}

// Hand off at least one queued failure per run and fit the whole result into
// the runtime's output budget; undelivered work is never dropped to fit.
const report = takeReport(previous);
return fitOutput({
  // The GitHub policy is stored once; v3 queue entries reference it and the
  // runner appends it at delivery. Older versions stay referenced by entries
  // queued before a policy update.
  policy: GITHUB_INSTRUCTIONS,
  policies: policyState(pending),
  seen,
  reviewEpoch,
  pending,
  lastError: null,
  lastPoll: nextPoll,
  // Where the round-robin discovery resumes on the next run, and the
  // candidates it found but could not process yet.
  searchCursor: nextSearchCursor,
  discovered,
  invitations: invitationOutcome.invitations,
  invitationsError: invitationOutcome.invitationsError ? clip(invitationOutcome.invitationsError, 400) : null,
  notifications: { seen: notificationSeen, ack: notificationAck, page: nextNotificationPage, pageSize: NOTIFICATION_PAGE_SIZE },
  lastNotificationsError: lastNotificationsError ? clip(lastNotificationsError, 400) : null,
  reported: report.reported,
  pendingReports: report.pendingReports
});
