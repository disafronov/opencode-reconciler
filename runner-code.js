// runner - runs as a shell automation every minute.
//
// It drains the poller queue without any model: read the poller automation
// state through the OpenCode API, start one full session per queued item and
// keep a ledger so an item is started once per activity stamp.
//
// Worktree lifecycle (orphan cleanup and provisioning) runs under one
// kernel-owned worktree lock (see dispatch/README.md): cleanup never observes
// a worktree without its session, and a pass never removes a worktree it is
// about to provision.
"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

// The CLI surfaces an HTTP error in the command error text. A 404 is an
// expected answer for a session that does not exist (yet), not a failure.
function isNotFound(err) {
  const text = String(err && err.message ? err.message : err);
  return /\b404\b/.test(text) || text.indexOf("NotFound") !== -1;
}

// Every automation named poller-<service> feeds the queue; the runner drains
// all of them, so adding GitLab (poller-gitlab) needs no runner change.
const POLLER_PREFIX = "poller-";
// The operations console session; it is never cleaned or treated as a worker.
const SYSTEM_SESSION = "{{SYSTEM_SESSION_ID:ses_system}}";
// The workspace root: sessions only ever start in a subdirectory of it.
const WORKSPACE_ROOT = "/srv";
// Durable state (ledger and lock). Overridable so the runner can be tested
// without touching the real home directory.
const STATE_DIR = "{{DISPATCH_STATE_DIR:/home/node/.local/state}}";
const LEDGER = STATE_DIR + "/runner.json";
// Sessions started per pass; the next pass continues the queue.
const MAX_START = 3;
// Worktrees live under the OpenCode worktree root in the home directory.
const WORKTREE_ROOT = "{{DISPATCH_WORKTREE_ROOT:/home/node/.local/share/opencode/worktree/dispatch}}";
// Two kernel-owned locks, both Linux abstract-namespace sockets: bind() is
// atomic, the kernel drops the name when the holder dies (a crash never
// leaves a stale lock and a live owner is never displaced for being old),
// and only the holder can close it. The names are fixed: the environment
// guard forbids environment lookups in shell automation commands.
//
// - the pass lock serializes runner passes (ledger writes, item starts);
// - the worktree lock guards the worktree lifecycle (cleanup and
//   provisioning) inside a pass; it nests inside the pass lock.
const LOCK_NAME = "\0{{RUNNER_LOCK_NAME:opencode-runner-lock}}";
const WORKTREE_LOCK_NAME = "\0{{WORKTREE_LOCK_NAME:opencode-worktree-lock}}";

// Genuine failures are delivered to the system session as one actionable
// prompt per distinct failure. An undelivered report stays pending in the
// ledger and is retried on later passes, even healthy ones; it moves to
// notified only after the prompt was accepted, and identical failures are
// deduplicated across passes.
const AUTOMATION = "runner";
const REPORT_FILE = STATE_DIR + "/runner-reports.json";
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
      "\nInvestigate the dispatch runner and fix it or report it.";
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






// "<repo>#<number>" from a session title.
function itemKey(title) {
  const match = /^(?:[A-Za-z0-9_.-]+\/)?([A-Za-z0-9_.-]+)#(\d+):/.exec(title || "");
  return match ? match[1] + "#" + match[2] : null;
}

// The technical session id is derived from the item - poller, repository,
// issue or PR, number - so the server itself guarantees one session per
// ticket: creating an existing id returns the existing session unchanged.
// The readable part is normalized (so it can collide: "a/b_c" and "a_b/c"
// both become "a_b_c"); a short hash of the exact key disambiguates.
function sessionIdFor(pollerName, entry) {
  const service = String(pollerName || "").replace(/^poller-/, "").replace(/[^A-Za-z0-9]+/g, "_");
  const repo = String(entry.repo || "unknown").replace(/[^A-Za-z0-9]+/g, "_");
  const kind = /\/pull\/\d+/.test(entry.url || "") ? "pr" : "issue";
  const digest = crypto
    .createHash("sha1")
    .update([pollerName, entry.repo, kind, entry.number].join("|"))
    .digest("hex")
    .slice(0, 8);
  return ("ses_" + service + "_" + repo + "_" + kind + "_" + entry.number + "_" + digest).toLowerCase();
}

// ---- worktree lifecycle ----------------------------------------------------
// The runner is the only owner of worktrees: it creates them and, at the
// start of every pass, removes the ones no session owns any more. Owning both
// ends in one process removes the provisioning/cleanup race.
// Every worktree the runner creates lives under WORKTREE_ROOT.
const WORKTREE_ROOTS = [WORKTREE_ROOT, "/tmp/opencode/worktrees/"];

// The base of a fresh ticket branch is the repository's own default branch,
// not a hardcoded "main". origin/HEAD records the remote default after a
// clone; without it, the checked-out branch's upstream and then HEAD are the
// best available anchors.
function baseRef(directory) {
  const anchors = [
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    ["rev-parse", "--abbrev-ref", "HEAD"]
  ];
  for (const args of anchors) {
    try {
      const ref = execFileSync("git", ["-C", directory].concat(args), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (ref) return ref;
    } catch (err) {
      // Anchor unavailable: try the next one.
    }
  }
  return "HEAD";
}

// Repositories in the workspace: /srv/<hostname>/<repository-path>. The walk
// has no depth limit and stops at every repository root; Dirent.isDirectory()
// is false for symlinks, so it cannot loop.
function collectRepos(dir, repos) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    log("workspace scan failed for " + dir + ": " + (err && err.message ? err.message : err));
    reportFailure("scan workspace", err, dir);
    return;
  }
  if (entries.some((entry) => entry.name === ".git")) {
    repos.push(dir);
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    collectRepos(dir + "/" + entry.name, repos);
  }
}

function allWorktrees() {
  const worktrees = [];
  const repos = [];
  collectRepos(WORKSPACE_ROOT, repos);
  for (const repo of repos) {
    try {
      const out = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
      for (const line of out.split("\n")) {
        if (line.indexOf("worktree ") === 0) worktrees.push({ path: line.slice(9), repo });
      }
    } catch (err) {
      // A broken repository must not stop the pass.
      log("worktree list failed for " + repo + ": " + (err && err.message ? err.message : err));
      reportFailure("list worktrees", err, repo);
    }
  }
  return worktrees;
}

// The session inventory is only trusted when every page was read to the end.
// /api/session is cursor-paginated (the newest 50 by default), so a single
// call is a partial listing: a session owning a worktree may sit on a later
// page. A failed or malformed page is NOT an empty inventory - treating it as
// one would make every worktree look orphaned.
const SESSION_PAGE_LIMIT = "100";
const MAX_SESSION_PAGES = 1000;

// One inventory entry is usable only when it carries the fields ownership is
// decided from. A malformed entry could hide an owner, so it invalidates the
// page instead of being skipped.
function validSessionEntry(session) {
  return Boolean(
    session &&
      typeof session === "object" &&
      !Array.isArray(session) &&
      typeof session.id === "string" &&
      session.id &&
      session.location &&
      typeof session.location === "object" &&
      typeof session.location.directory === "string" &&
      session.location.directory
  );
}

function readSessionInventory() {
  const sessions = [];
  let cursor = null;
  for (let page = 0; page < MAX_SESSION_PAGES; page++) {
    let endpoint = "/api/session?limit=" + SESSION_PAGE_LIMIT;
    if (cursor) endpoint += "&cursor=" + encodeURIComponent(cursor);
    let res;
    try {
      res = api("get", endpoint);
    } catch (err) {
      return { ok: false, reason: err.message || String(err) };
    }
    if (!res || typeof res !== "object" || !Array.isArray(res.data) || !res.cursor || typeof res.cursor !== "object" || Array.isArray(res.cursor)) {
      return { ok: false, reason: "the API returned an incomplete session page" };
    }
    if (!res.data.every(validSessionEntry)) {
      return { ok: false, reason: "the API returned a malformed session entry" };
    }
    sessions.push(...res.data);
    // The last page says so explicitly (next is null). A missing or invalid
    // next value is a truncated response, not the end of the listing.
    if (res.cursor.next === null) {
      // The system session is part of the desired state and is reconciled
      // continuously; its absence from a full listing means the dispatch
      // system itself is broken, so cleanup stays off.
      if (!sessions.some((session) => session.id === SYSTEM_SESSION)) {
        return { ok: false, reason: "the system session is missing from the inventory" };
      }
      return { ok: true, sessions };
    }
    if (typeof res.cursor.next !== "string" || !res.cursor.next) {
      return { ok: false, reason: "the API returned an invalid session cursor" };
    }
    cursor = res.cursor.next;
  }
  return { ok: false, reason: "the session cursor never ended" };
}

// Canonical form of a directory for ownership comparisons: a session may
// record a symlinked or non-normalized path for the same worktree.
function normalizeDirectory(dir) {
  try {
    return fs.realpathSync(dir);
  } catch (err) {
    return path.resolve(dir);
  }
}

function ownedDirectories(sessions) {
  return new Set(sessions.map((s) => s.location && s.location.directory).filter(Boolean).map(normalizeDirectory));
}

// Processes whose cwd is inside the worktree. A worktree with live processes
// may acquire changes at any moment, so it is never removed. null means the
// process list itself is unreadable, which is also treated as unsafe.
function worktreeProcesses(worktree) {
  const pids = [];
  let entries = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch (err) {
    return null;
  }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    let cwd = null;
    try {
      cwd = fs.readlinkSync("/proc/" + pid + "/cwd");
    } catch (err) {
      continue;
    }
    if (cwd === worktree || cwd.indexOf(worktree + "/") === 0) pids.push(pid);
  }
  return pids;
}

// Why the worktree must be kept, or "" when it is safe to remove. Checked
// immediately before the destructive action, after the ownership check.
function keepReason(worktree) {
  let dirty = "";
  try {
    dirty = execFileSync("git", ["-C", worktree, "status", "--porcelain"], { encoding: "utf8" }).trim();
  } catch (err) {
    return "status unreadable";
  }
  if (dirty) return "dirty";
  try {
    const unpushed = execFileSync("git", ["-C", worktree, "rev-list", "--count", "HEAD", "--not", "--remotes"], { encoding: "utf8" }).trim();
    if (unpushed !== "0") return "unpushed commits (" + unpushed + ")";
  } catch (err) {
    return "history unreadable";
  }
  const pids = worktreeProcesses(worktree);
  if (pids === null) return "process list unreadable";
  if (pids.length > 0) return "processes running (" + pids.join(",") + ")";
  return "";
}

// Remove worktrees no session owns. The pass holds the worktree lock, so no
// provisioning runs concurrently. A complete inventory, a canonical ownership
// comparison, an ownership revalidation and a final keep check make the
// removal safe; `git worktree remove` (never --force) is the last guard, and
// processes are never killed: a worktree with live processes is kept.
function cleanupOrphanWorktrees() {
  const inventory = readSessionInventory();
  if (!inventory.ok) {
    log("cleanup skipped: session inventory unavailable: " + inventory.reason);
    reportFailure("read session inventory for cleanup", inventory.reason);
    return;
  }
  const owned = ownedDirectories(inventory.sessions);

  for (const worktree of allWorktrees()) {
    if (worktree.path === worktree.repo) continue;
    const directory = normalizeDirectory(worktree.path);
    if (owned.has(directory)) continue;
    if (!WORKTREE_ROOTS.some((root) => worktree.path.indexOf(root) === 0)) continue;

    const firstReason = keepReason(worktree.path);
    if (firstReason) {
      log("orphan worktree kept (" + firstReason + "): " + worktree.path);
      if (/unreadable/.test(firstReason)) reportFailure("inspect orphan worktree", firstReason, worktree.path);
      continue;
    }

    // Revalidate ownership right before the destructive action: a session may
    // have been created after the first inventory.
    const again = readSessionInventory();
    if (!again.ok) {
      log("cleanup stopped: session inventory unavailable on revalidation: " + again.reason);
      reportFailure("read session inventory for cleanup revalidation", again.reason);
      return;
    }
    if (ownedDirectories(again.sessions).has(directory)) {
      log("worktree gained a session; kept: " + worktree.path);
      continue;
    }

    // Final check after all the reads above: the worktree may have changed in
    // the meantime. No --force: git itself refuses a worktree that changed.
    const finalReason = keepReason(worktree.path);
    if (finalReason) {
      log("orphan worktree kept (" + finalReason + "): " + worktree.path);
      if (/unreadable/.test(finalReason)) reportFailure("inspect orphan worktree", finalReason, worktree.path);
      continue;
    }
    try {
      execFileSync("git", ["-C", worktree.repo, "worktree", "remove", worktree.path], { encoding: "utf8" });
      log("orphan worktree removed: " + worktree.path);
    } catch (err) {
      log("orphan worktree remove failed: " + worktree.path + ": " + (err.message || err));
      reportFailure("remove orphan worktree", err, worktree.path);
    }
  }
}

// Bind an abstract-namespace socket lock and hand the server to onAcquired
// (null when the lock is busy or the bind failed). A bind failure other than
// "already held" is a hard error: it is never treated as a free lock.
function bindLock(lockName, busyMessage, errorLabel, onAcquired) {
  const lock = net.createServer((socket) => socket.destroy());
  lock.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      log(busyMessage);
      onAcquired(null);
      return;
    }
    // A lock error other than "busy" is fatal: never run unlocked.
    fail(errorLabel + ": " + (err && err.message ? err.message : err));
    reportFailure(errorLabel, err);
    flushFailures();
    throw new Error(errorLabel + ": " + (err && err.message ? err.message : err));
  });
  lock.listen({ path: lockName }, () => onAcquired(lock));
}

// The worktree lock nests inside the pass lock: a pass keeps its ledger
// exclusive and keeps cleanup away while it provisions.
function main() {
  bindLock(LOCK_NAME, "another runner pass is active", "runner lock failed", (passLock) => {
    if (!passLock) return;
    bindLock(WORKTREE_LOCK_NAME, "worktree coordination lock is busy", "worktree lock failed", (worktreeLock) => {
      try {
        if (worktreeLock) pass();
      } catch (err) {
        fail("runner failed: " + (err && err.message ? err.message : err));
        reportFailure("runner pass", err);
        // A failed pass must not look successful: the ledger commit may be
        // the thing that failed.
        throw err;
      } finally {
        flushFailures();
        if (worktreeLock) worktreeLock.close();
        passLock.close();
      }
    });
  });
}

// Sessions created by dispatching are kept for a while after they finish so
// their history stays inspectable; older ones are removed. Their worktrees are
// then orphaned and the worktree cleanup of the next pass removes them - the
// session is the owner, so deleting it is what makes the worktree disposable.
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function cleanupStaleSessions(sessions, active) {
  let removed = 0;
  for (const session of sessions) {
    if (active[session.id]) continue;
    if (session.id === SYSTEM_SESSION) continue;
    const ours =
      /^ses_(github|gitlab|gitea)_/.test(session.id) ||
      /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?#\d+:/.test(session.title || "");
    if (!ours) continue;
    const updated = (session.time && session.time.updated) || 0;
    if (Date.now() - updated < SESSION_RETENTION_MS) continue;
    try {
      api("delete", "/api/session/" + session.id);
      removed += 1;
      log("stale session removed: " + session.id + " " + session.title);
    } catch (err) {
      log("stale session remove failed: " + session.id + ": " + (err.message || err));
      reportFailure("remove stale session", err, session.id + " " + (session.title || ""));
    }
  }
  return removed;
}

function pass() {
  // One session listing per pass for the stale-session cleanup and the item
  // checks; the worktree cleanup reads its own complete inventory. Entries
  // that are not usable sessions are skipped here: this listing deletes
  // nothing, so skipping one is safe - unlike the inventory, where a skipped
  // entry could hide a worktree owner.
  const allSessionsRaw = (api("get", "/api/session") || {}).data;
  const allSessions = Array.isArray(allSessionsRaw)
    ? allSessionsRaw.filter((session) => session && typeof session === "object" && typeof session.id === "string" && session.id)
    : [];
  const activeRaw = (api("get", "/api/session/active") || {}).data;
  const active = activeRaw && typeof activeRaw === "object" ? activeRaw : {};
  // Cleanup first: worktrees created by this pass must never look orphaned.
  cleanupOrphanWorktrees();
  cleanupStaleSessions(allSessions, active);
  const list = (api("get", "/api/experimental/automation") || {}).data || [];
  const pollers = list.filter((entry) => String(entry.name || "").indexOf(POLLER_PREFIX) === 0);
  if (pollers.length === 0) {
    log("no " + POLLER_PREFIX + "* automation");
    return;
  }
  let ledger;
  try {
    ledger = readLedger(LEDGER);
  } catch (err) {
    // Never start work when the delivered stamps are unknown: that would
    // duplicate everything the ledger already acknowledged.
    log(err.message + "; skipping pass");
    reportFailure("read runner ledger", err);
    return;
  }
  const processed = ledger.processed || {};

  // Any running session owns its item. A session update time is not
  // evidence that a particular activity was delivered, so activity newer
  // than the last delivered stamp stays pending until a worker receives it.
  const activeByKey = {};
  for (const session of allSessions) {
    const key = itemKey(session.title);
    if (key && active[session.id]) activeByKey[key] = session.id;
  }

  const fallback = api("get", "/api/model/default");
  const model = fallback && fallback.data
    ? { id: fallback.data.id || fallback.data.modelID, providerID: fallback.data.providerID }
    : null;

  let started = 0;
  // Acknowledgements must be persisted even when no session starts.
  let changed = false;
  for (const poller of pollers) {
  if (started >= MAX_START) break;
  const state = poller.state || {};
  const seen = state.seen || {};
  const pending = state.pending || [];
  for (const entry of pending) {
    if (started >= MAX_START) break;
    // The queued entry is self-contained: the poller decided this activity is
    // worth dispatching and carries its own stamp and event. `seen` may
    // already describe something newer and is deliberately not consulted.
    const stamp = entry.stamp || "";
    // The ledger is scoped per poller: two services may use the same key.
    const ledgerKey = poller.name + "|" + entry.key;
    if (!stamp || processed[ledgerKey] === stamp) continue;
    if (!entry.text || !entry.title) continue;
    // No dispatch intent means nothing to start.
    if (entry.dispatch === false) {
      processed[ledgerKey] = stamp;
      changed = true;
      continue;
    }
    // A running session for the item owns it until it finishes.
    const item = itemKey(entry.title);
    const owner = item ? activeByKey[item] : null;
    if (owner) {
      // Keep it pending: the running session has not received this activity.
      log("pending " + entry.title + ": session " + owner + " is active");
      continue;
    }
    // One session per item, enforced by the server: the id is derived from
    // the item, and creating an existing id returns the existing session.
    const sessionID = entry.number ? sessionIdFor(poller.name, entry) : null;
    let existing = null;
    if (sessionID) {
      try {
        existing = api("get", "/api/session/" + sessionID).data;
      } catch (err) {
        existing = null;
        if (isNotFound(err)) {
          // A missing session is the normal state of queued work: it was
          // cleaned up or never created. The pass provisions it below.
          log("session " + sessionID + " does not exist yet");
        } else {
          log("session lookup failed for " + sessionID + ": " + (err && err.message ? err.message : err));
          reportFailure("look up pending session", err, sessionID);
        }
      }
    }
    if (existing) {
      if (active[sessionID]) {
        // Keep it pending: the running session has not received this activity.
        log("pending " + entry.title + ": session " + sessionID + " is active");
        continue;
      }
      try {
        api("post", "/api/session/" + sessionID + "/prompt", { text: entry.text, resume: true });
        processed[ledgerKey] = stamp;
        changed = true;
        log("delivered to " + sessionID + " " + entry.title);
      } catch (err) {
        log("deliver failed " + entry.title + ": " + (err && err.message ? err.message : err));
        reportFailure("deliver pending item", err, entry.title);
      }
      continue;
    }
    try {
      // A session always starts inside its project - never in the workspace
      // root. The project directory is created when it is missing, and the
      // source is cloned into it (the path mirrors the remote repository).
      let directory = entry.directory || "";
      if (directory.indexOf(WORKSPACE_ROOT + "/") !== 0) {
        // Outside the workspace (or the root itself): a session must work in a
        // project subdirectory. Nothing to locate: retrying cannot help.
        log("no repository directory for " + entry.title + "; skipped");
        processed[ledgerKey] = stamp;
        changed = true;
        continue;
      }
      if (!fs.existsSync(directory + "/.git")) {
        // The path under the workspace mirrors the remote repository, so the
        // clone URL is derived from it.
        const existing = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
        if (existing.length > 0) {
          // Not empty: never overwritten, the session gets the directory as is.
          log("not cloning into " + directory + " (not empty)");
        } else {
          const remote = "https://" + directory.slice(WORKSPACE_ROOT.length + 1) + ".git";
          fs.mkdirSync(directory, { recursive: true });
          execFileSync("git", ["clone", remote, directory], { encoding: "utf8" });
          log("cloned " + remote + " into " + directory);
        }
      }
      // Start in a dedicated worktree when the repository exists. Worktrees
      // live under the OpenCode worktree root in the home directory, never in
      // the workspace next to the repositories. This runs under the worktree
      // lock, held until the session exists.
      if (entry.number && fs.existsSync(directory + "/.git")) {
        fs.mkdirSync(WORKTREE_ROOT, { recursive: true });
        const worktree = WORKTREE_ROOT + "/" + entry.repo.replace("/", "-") + "-issue" + entry.number;
        if (!fs.existsSync(worktree)) {
          const branch = "issue-" + entry.number;
          try {
            execFileSync("git", ["-C", directory, "worktree", "add", "-b", branch, worktree, baseRef(directory)], { encoding: "utf8" });
          } catch (err) {
            try {
              execFileSync("git", ["-C", directory, "worktree", "add", worktree, branch], { encoding: "utf8" });
            } catch (err2) {
              const reason = (e) => (e && e.message ? e.message : e);
              // The fallback error alone hides why the first attempt failed.
              log("worktree failed for " + entry.title + ": " + reason(err2) + " (base attempt: " + reason(err) + ")");
              reportFailure("provision worktree", err2, entry.title);
            }
          }
        }
        if (fs.existsSync(worktree)) directory = worktree;
      }
      fs.mkdirSync(directory, { recursive: true });
      const created = api("post", "/api/session", {
        id: sessionID || undefined,
        title: entry.title,
        model,
        location: { directory }
      });
      const id = created && created.data && created.data.id;
      if (!id) throw new Error("the API returned no session id");
      api("post", "/api/session/" + id + "/prompt", { text: entry.text, resume: true });
      // Acknowledge only after the prompt was accepted.
      processed[ledgerKey] = stamp;
      changed = true;
      started += 1;
      log("started " + id + " " + entry.title + " in " + directory);
    } catch (err) {
      // Delivery failed: the stamp stays pending and is retried next pass.
      log("failed " + entry.title + ": " + (err && err.message ? err.message : err));
      reportFailure("dispatch item", err, entry.title);
    }
  }
  }

  if (changed) writeLedgerAtomic(LEDGER, { processed });
}

main();
