// nudger - runs as a shell automation every 10 minutes.
//
// It walks the ticket sessions started by the dispatcher and nudges a session
// that stopped neither with a verifiable result nor with an explicit
// conclusion. Worktree cleanup is the cleaner's job, not this one's.
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const STATE_DIR = "{{DISPATCH_STATE_DIR:/home/node/.local/state}}";
const LEDGER = STATE_DIR + "/nudger.json";
// The system session is the console, not a worker: it is never nudged.
const SYSTEM_SESSION = "{{SYSTEM_SESSION_ID:ses_system}}";
// Ticket sessions are titled "<owner>/<repo>#<number>: <title>" (or
// "<repo>#<number>: ..." when the owner was unknown).
const TICKET = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?#\d+:/;
// A verifiable action the session itself ran: push a branch, open a PR or
// submit a review. Merely reading a PR URL does not count.
const ACTED = /git push|create_pull_request|pull_request_review_write/;
// An explicit conclusion: either it asks the maintainer, or it states why no
// branch/PR is needed (blocked, duplicate, already done, nothing to change).
const CONCLUDED = /@disafronov|blocked|blocker|not needed|no (?:change|pr|pull request)s?|already|duplicate|cannot|can't|question|ask|confirm|waiting|заблокирован|вопрос|уточн|не нужно|уже|дубликат/i;
// Only sessions stopped recently are considered.
const RECENT_MS = 2 * 60 * 60 * 1000;
// At most this many sessions are nudged per pass.
const MAX_NUDGES = 3;
// Local testing: this file only exists on the maintainer machine.
const DRY = fs.existsSync("/tmp/opencode/nudger-dry-run");

const NUDGE = [
  "Nudger: no branch/PR is linked for this item yet.",
  "Continue the work. If you are blocked, ask a precise question in the GitHub thread.",
  "Do not report success without a pushed branch and an open PR."
].join(" ");

// Genuine failures are delivered to the system session as one actionable
// prompt per distinct failure. An undelivered report stays pending in the
// ledger and is retried on later passes, even healthy ones; it moves to
// notified only after the prompt was accepted, and identical failures are
// deduplicated across passes.
const AUTOMATION = "nudger";
const REPORT_FILE = STATE_DIR + "/nudger-reports.json";
const REPORT_LIMIT = 100;
const failures = {};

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

// Collect one failure; the same operation with the same message is reported
// once per pass.
function reportFailure(operation, err, context) {
  const message = sanitize(err && err.message ? err.message : err);
  const key = AUTOMATION + "|" + operation + "|" + message;
  if (failures[key]) return;
  failures[key] = { operation, message, context: sanitize(context) };
  fail(AUTOMATION + " failure: " + operation + ": " + message);
}

// A pending report carries everything needed to rebuild its prompt.
function validReport(entry) {
  return Boolean(entry && typeof entry === "object" && !Array.isArray(entry) &&
    typeof entry.operation === "string" && typeof entry.message === "string" &&
    (entry.context === undefined || typeof entry.context === "string"));
}

function readReports() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REPORT_FILE, "utf8"));
    const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed);
    const notified = valid ? parsed.notified : undefined;
    const pending = valid ? parsed.pending : undefined;
    if (
      (notified === undefined || (notified && typeof notified === "object" && !Array.isArray(notified))) &&
      (pending === undefined || (pending && typeof pending === "object" && !Array.isArray(pending) && Object.values(pending).every(validReport)))
    ) {
      return { notified: notified || {}, pending: pending || {} };
    }
    log("report ledger malformed; starting a new one");
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      log("report ledger unreadable (" + sanitize(err && err.message ? err.message : err) + "); starting a new one");
    }
  }
  return { notified: {}, pending: {} };
}

function writeReports(reports) {
  try {
    writeLedgerAtomic(REPORT_FILE, { notified: reports.notified, pending: reports.pending });
  } catch (err) {
    log("failure report record could not be written; a repeated report is possible: " + sanitize(err && err.message ? err.message : err));
  }
}

// Deliver each distinct failure as its own prompt. New failures are persisted
// as pending before delivery, so a one-off failure is retried on the next pass
// even when it does not recur; an entry is removed only after its prompt was
// accepted.
function flushFailures() {
  const reports = readReports();
  let changed = false;
  for (const [key, failure] of Object.entries(failures)) {
    if (reports.notified[key] || reports.pending[key]) continue;
    reports.pending[key] = { operation: failure.operation, message: failure.message, context: failure.context };
    changed = true;
  }
  if (DRY) {
    for (const failure of Object.values(reports.pending)) log("dry-run: would report " + failure.operation + " to " + SYSTEM_SESSION);
    return;
  }
  if (changed) writeReports(reports);
  for (const key of Object.keys(reports.pending)) {
    if (reports.notified[key]) {
      delete reports.pending[key];
      changed = true;
      continue;
    }
    const failure = reports.pending[key];
    const text = AUTOMATION + " automation failure: " + failure.operation + ": " + failure.message +
      (failure.context ? "\nContext: " + failure.context : "") +
      "\nInvestigate the nudger automation and fix it or report it.";
    try {
      api("post", "/api/session/" + SYSTEM_SESSION + "/prompt", { text, resume: true });
    } catch (err) {
      log("failure report delivery failed for " + failure.operation + "; will retry on the next pass: " + sanitize(err && err.message ? err.message : err));
      continue;
    }
    delete reports.pending[key];
    reports.notified[key] = new Date().toISOString();
    changed = true;
  }
  if (!changed) return;
  const all = Object.keys(reports.notified);
  for (const key of all.slice(0, Math.max(0, all.length - REPORT_LIMIT))) delete reports.notified[key];
  writeReports(reports);
}






function main() {
  const active = (api("get", "/api/session/active") || {}).data || {};
  const sessions = (api("get", "/api/session") || {}).data || [];
  const ledger = readLedger(LEDGER);
  const nudged = ledger.nudged || {};
  const now = Date.now();
  let count = 0;

  for (const session of sessions) {
    if (count >= MAX_NUDGES) break;
    if (session.id === SYSTEM_SESSION) continue;
    if (!TICKET.test(session.title || "")) continue;
    if (active[session.id]) continue;
    if (nudged[session.id]) continue;
    const updated = (session.time && session.time.updated) || 0;
    if (now - updated > RECENT_MS) continue;

    const messages =
      (api("get", "/api/session/" + session.id + "/message?limit=20&order=desc") || {}).data || [];
    const text = messages
      .filter((m) => m.type === "assistant")
      .map((m) => (m.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n"))
      .join("\n");
    // Only commands the session ran count as a result - not PR URLs it read.
    const commands = [];
    for (const message of messages) {
      for (const part of message.content || []) {
        if (part.type !== "tool") continue;
        const input = (part.state && part.state.input) || {};
        commands.push(String(input.command || ""), String(input.code || ""));
      }
    }
    if (commands.some((command) => ACTED.test(command)) || CONCLUDED.test(text)) continue;

    if (DRY) {
      log("would nudge " + session.id + " " + session.title);
      continue;
    }
    try {
      api("post", "/api/session/" + session.id + "/prompt", { text: NUDGE, resume: true });
      nudged[session.id] = now;
      count += 1;
      log("nudged " + session.id + " " + session.title);
    } catch (err) {
      log("nudge failed " + session.id + ": " + (err && err.message ? err.message : err));
      reportFailure("nudge " + session.id, err, session.title);
    }
  }

  if (!DRY && count > 0) writeLedgerAtomic(LEDGER, { nudged });
}

// A failure is logged to stderr and delivered to the system session as one
// actionable prompt per distinct failure (see flushFailures).
try {
  main();
} catch (err) {
  fail("nudger failed: " + (err && err.message ? err.message : err));
  reportFailure("nudger pass", err);
} finally {
  flushFailures();
}
