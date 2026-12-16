// Nudger: recover dispatcher-owned sessions and verify completion.
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const crypto = require("node:crypto");

const STATE_DIR = "{{DISPATCH_STATE_DIR:/home/node/.local/state}}";
const LEDGER = STATE_DIR + "/nudger.json";
const SYSTEM_SESSION = "{{SYSTEM_SESSION_ID:ses_system}}";
const MAX_RECOVERY_RAW = "{{NUDGER_MAX_RECOVERY_PROMPTS:3}}";
const MAX_ACTIONS = 3;
const MARKER = "[DISPATCH:COMPLETED]";
const DRY = fs.existsSync("/tmp/opencode/nudger-dry-run");
const NUDGE = /* NUDGER_TEXT:recovery */ null;
const EXHAUSTED = /* NUDGER_TEXT:exhausted */ null;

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
  const ordinary = all.filter(key => !key.startsWith("nudger|recovery exhausted "));
  for (const key of ordinary.slice(0, Math.max(0, ordinary.length - REPORT_LIMIT))) delete reports.notified[key];
  writeReports(reports);
}







function data(response, description, array) {
  const value = response && response.data;
  if (array ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid " + description);
  }
  return value;
}

function pages(endpoint) {
  const items = [];
  const seen = new Set();
  let url = endpoint;
  while (true) {
    const response = api("get", url);
    items.push(...data(response, "page " + endpoint, true));
    if (!response.cursor || !Object.prototype.hasOwnProperty.call(response.cursor, "next")) {
      throw new Error("incomplete page " + endpoint);
    }
    const next = response.cursor.next;
    if (next === null) return items;
    if (typeof next !== "string" || !next || seen.has(next)) throw new Error("invalid cursor " + endpoint);
    seen.add(next);
    url = endpoint.split("?")[0] + "?cursor=" + encodeURIComponent(next);
  }
}

function owned(session) {
  // Runner's deterministic ID includes service, repository, kind, number and digest.
  return session.id !== SYSTEM_SESSION && !session.parentID && !session.fork &&
    !session.time?.archived && /^ses_[a-z0-9_]+_(issue|pr)_\d+_[0-9a-f]{8}$/.test(session.id);
}

function recoveryMessage(message) {
  return message.metadata?.nudgerRecovery === true;
}

function completion(messages, task) {
  const idle = messages.find(m => m.type === "idle");
  const assistant = messages.find(m => m.type === "assistant");
  if (!idle || !assistant || idle.outcome !== "succeeded" ||
      messages.indexOf(idle) >= messages.indexOf(assistant) ||
      messages.indexOf(assistant) >= messages.indexOf(task) ||
      messages.slice(0, messages.indexOf(assistant)).some(m => m.type === "user") ||
      !assistant.time?.completed || assistant.error || !Array.isArray(assistant.content)) return false;
  // A final reply must contain only the exact marker, not tool output or other text.
  const parts = assistant.content.filter(p => p.type === "text");
  return parts.map(p => p.text || "").join("").trim() === MARKER &&
    !assistant.content.some(p => p.type === "tool");
}

function lastExecution(id) {
  // The CLI streams the durable log as SSE, not JSON. Read a finite snapshot.
  const raw = execFileSync("opencode", ["--server", SERVER, "api", "get",
    "/api/experimental/session/" + id + "/log?follow=false"], {
    encoding: "utf8", timeout: 30000, maxBuffer: 32 * 1024 * 1024
  });
  let last;
  let synced = false;
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/).filter(line => line.startsWith("data:"));
    if (!lines.length) continue;
    const event = JSON.parse(lines.map(line => line.slice(5).trimStart()).join("\n"));
    if (event.type === "log.synced") synced = true;
    if (typeof event.type === "string" && event.type.startsWith("session.execution.")) last = event;
  }
  if (!synced) throw new Error("incomplete execution log");
  return last;
}

function promptID(sessionID, taskID, attempt) {
  return "msg_" + crypto.createHash("sha256").update([sessionID, taskID, attempt].join("|")).digest("hex").slice(0, 26);
}

function main() {
  if (!/^\d+$/.test(MAX_RECOVERY_RAW) || !Number.isSafeInteger(Number(MAX_RECOVERY_RAW))) {
    throw new Error("invalid NUDGER_MAX_RECOVERY_PROMPTS: expected a nonnegative integer");
  }
  const max = Number(MAX_RECOVERY_RAW);
  const active = data(api("get", "/api/session/active"), "active sessions", false);
  const sessions = pages("/api/session?limit=100&order=asc");
  const ledger = readLedger(LEDGER);
  const records = ledger.sessions === undefined ? {} : ledger.sessions;
  if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error("ledger corrupt: sessions");
  for (const record of Object.values(records)) {
    if (!record || typeof record.taskId !== "string" || !Number.isSafeInteger(record.recoveryPrompts) ||
        record.recoveryPrompts < 0 || !["tracking", "exhausted"].includes(record.status)) {
      throw new Error("ledger corrupt: recovery record");
    }
  }
  const save = () => { if (!DRY) writeLedgerAtomic(LEDGER, { sessions: records }); };
  let actions = 0;

  for (const session of sessions) {
    if (actions >= MAX_ACTIONS) break;
    if (!session || typeof session.id !== "string") throw new Error("invalid session inventory");
    if (!owned(session) || Object.prototype.hasOwnProperty.call(active, session.id)) continue;
    const endpoint = "/api/session/" + session.id;
    try {
      // Read fresh state immediately before considering a mutation.
      const current = data(api("get", endpoint), "session", false);
      if (!owned(current) || current.revert) continue;
      const inbox = data(api("get", endpoint + "/inbox"), "inbox", true);
      const messages = pages(endpoint + "/message?limit=100&order=desc");
      const task = messages.find(m => m.type === "user" && !recoveryMessage(m));
      const pendingTask = inbox.find(m => m.type === "user" && !m.payload?.metadata?.nudgerRecovery);
      const taskId = pendingTask?.id || task?.id;
      if (!taskId) continue;
      let record = records[session.id];
      if (!record || record.taskId !== taskId) record = {
        taskId, recoveryPrompts: 0, status: "tracking", nativeWake: null
      };
      records[session.id] = record;
      if (record.status === "exhausted") {
        // Persisted exhaustion is terminal for this assignment, even if the limit changes.
        if (!DRY) {
          const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
            ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome || "unknown" })[key]);
          reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        }
        continue;
      }
      const busy = current.time?.busy || 0;
      const idle = current.time?.idle || 0;
      const settled = idle > 0 && idle >= busy;
      if (!inbox.length && settled && current.outcome === "succeeded" && task && completion(messages, task)) continue;
      const latestIdle = messages.find(m => m.type === "idle");
      if (!settled || current.outcome === "interrupted") {
        const event = lastExecution(session.id);
        // Do not override deliberate user stops or a superseding execution.
        if (event?.type === "session.execution.interrupted" &&
            ["user", "superseded"].includes(event.data?.reason)) continue;
        // Without durable execution events (the stock server) the reason is
        // never available. A settled interrupted turn is still a deliberate
        // stop: the interrupt endpoint settles it, while a crash or shutdown
        // leaves the execution unsettled (busy watermark newer than idle).
        if (!event && settled && current.outcome === "interrupted") continue;
      }
      const retryAfter = latestIdle?.error?.retryAfterMs;
      if (Number.isFinite(retryAfter) && Date.now() < idle + retryAfter) continue;
      if (Object.prototype.hasOwnProperty.call(data(api("get", "/api/session/active"), "active sessions", false), session.id)) continue;
      const fresh = data(api("get", endpoint), "session", false);
      if (!owned(fresh) || fresh.revert || fresh.time?.busy !== current.time?.busy ||
          fresh.time?.idle !== current.time?.idle || fresh.time?.updated !== current.time?.updated ||
          fresh.outcome !== current.outcome) continue;
      if (DRY) { log("would investigate " + session.id); continue; }
      // Reconcile an accepted prompt before any subsequent recovery decision.
      if (record.pendingPrompt && (messages.some(m => m.id === record.pendingPrompt) ||
          inbox.some(m => m.id === record.pendingPrompt))) {
        record.recoveryPrompts++;
        delete record.pendingPrompt;
        save();
      }
      // Native HTTP recovery: steering an existing pending item wakes execution without adding a prompt.
      // There is no standalone resume endpoint in OpenCode 2.5.0.
      if (inbox.length && record.nativeWake !== inbox[0].id) {
        const head = inbox[0];
        if (head.delivery === "steer") {
          // A same-delivery PATCH is rejected with 409 and wakes nothing: the
          // item already steers and is delivered with the next execution.
          // Remember it so a later pass reports it as stuck instead of
          // retrying a rejected mutation.
          record.nativeWake = head.id;
          save();
          continue;
        }
        actions++;
        try {
          api("patch", endpoint + "/inbox/" + encodeURIComponent(head.id), { delivery: "steer" });
        } catch (err) {
          // 409: the item cannot change to steer. The wake did not happen; the
          // stuck-inbox report of a later pass covers it.
          if (!/409|Conflict/.test(String(err && err.message ? err.message : err))) throw err;
        }
        record.nativeWake = head.id;
        save();
        continue;
      }
      if (inbox.length) {
        // Do not enqueue a second prompt while the previous one is undelivered.
        reportFailure("stuck inbox " + session.id + " " + inbox[0].id,
          "Pending input did not drain after native wake", session.title);
        continue;
      }
      if (record.recoveryPrompts >= max && !record.pendingPrompt) {
        record.status = "exhausted";
        record.lastOutcome = current.outcome || "unfinished";
        save();
        const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
          ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome })[key]);
        reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        continue;
      }
      const id = record.pendingPrompt || promptID(session.id, taskId, record.recoveryPrompts + 1);
      record.pendingPrompt = id;
      save();
      actions++;
      const accepted = data(api("post", endpoint + "/prompt", {
        id, text: NUDGE, metadata: { nudgerRecovery: true, taskId }, resume: true
      }), "recovery prompt", false);
      if (accepted.id !== id) throw new Error("unexpected recovery prompt ID");
      record.recoveryPrompts++;
      delete record.pendingPrompt;
      save();
      log("nudged " + session.id + " attempt " + record.recoveryPrompts + "/" + max);
    } catch (err) {
      reportFailure("nudge " + session.id, err, session.title);
    }
  }
}

try {
  main();
} catch (err) {
  reportFailure("nudger pass", err);
} finally {
  flushFailures();
}
