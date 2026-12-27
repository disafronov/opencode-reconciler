// dispatcher - runs as a shell automation every minute.
//
// It drains the poller queue without any model: read the poller automation
// state through the OpenCode API, start one full session per queued item and
// keep a ledger so an item is started once per activity stamp. Recovery runs
// after dispatch under the same pass lock, even with no pollers.
//
// Worktree lifecycle (orphan cleanup and provisioning) runs under one
// kernel-owned worktree lock (see README.md): cleanup never observes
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

// Every automation named poller-<service> feeds the queue; the dispatcher drains
// all of them, so adding GitLab (poller-gitlab) needs no dispatcher change.
const POLLER_PREFIX = "poller-";
// The operations console session; it is never cleaned or treated as a worker.
const SYSTEM_SESSION = "{{SYSTEM_SESSION_ID:ses_system}}";
// The workspace root: sessions only ever start in a subdirectory of it.
// Parameterized so the integration suite can point the dispatcher at a sandbox.
const WORKSPACE_ROOT = "{{DISPATCH_WORKSPACE_ROOT:/srv}}";
// The dedicated automation location: outside the workspace so project
// sessions can unload when idle, while this location stays pinned loaded.
const AUTOMATION_LOCATION = "{{SYSTEM_SESSION_DIRECTORY:/home/node/opencode-automations}}";
// Durable state (ledger and lock). Overridable so the dispatcher can be tested
// without touching the real home directory.
const STATE_DIR = "{{DISPATCH_STATE_DIR:/home/node/.local/state}}";
// Historical file name kept for in-place upgrades: the delivery ledger must
// survive the runner-to-dispatcher rename.
const LEDGER = STATE_DIR + "/runner.json";
// Preserve deployed recovery state, prompt IDs and retry limits across upgrades.
const RECOVERY_LEDGER = STATE_DIR + "/nudger.json";
const MAX_RECOVERY_RAW = "{{NUDGER_MAX_RECOVERY_PROMPTS:3}}";
const MAX_ACTIONS = 3;
const MARKER = "[DISPATCH:COMPLETED]";
const BLOCKED_MARKER = "[DISPATCH:BLOCKED]";
// The block-watch automation sends this sentinel back to its session; its
// message is synthetic (automation-sourced), not a user message.
const UNBLOCK_MARKER = "[DISPATCH:UNBLOCKED]";
const BLOCK_WATCH_PREFIX = "block-watch-";
// The mechanical watcher template embedded in the recovery prompt: the
// blocked session creates it with its own tools.automation.create.
const BLOCK_WATCH_CODE = /* DISPATCHER_TEXT:watcher */ null;
const MAX_BLOCKERS = 16;
const OWNED_SESSION_PATTERN = /^ses_[a-z0-9_]+_(issue|pr)_\d+_[0-9a-f]{8}$/;
// The common execution contract heading; also identifies legacy assignments
// that predate the dispatch metadata tag.
const EXECUTION_CONTRACT_HEADING = "Execution contract:";
const DRY = fs.existsSync("/tmp/opencode/nudger-dry-run");
const NUDGE = /* DISPATCHER_TEXT:recovery */ null;
const EXHAUSTED = /* DISPATCHER_TEXT:exhausted */ null;

// Sessions started per pass; the next pass continues the queue.
const MAX_START = 3;
// Queue pressure reporting: a poller queue close to its admission budget means
// new tickets will be deferred, which is worth waking the system session for.
// Warning and critical are distinct levels; the report is deduplicated by level
// and by the oldest delivered entry, so a changing size does not wake the
// session every minute.
const QUEUE_WARNING_RATIO = 0.8;
const QUEUE_CRITICAL_RATIO = 0.9;
const EXECUTION_INSTRUCTIONS = /* DISPATCHER_TEXT:instructions */ null;
// Extra guidance per event source, on top of the common execution contract.
const SOURCE_INSTRUCTIONS = /* DISPATCHER_TEXT:sources */ null;
// Worktrees live under the OpenCode worktree root in the home directory.
const WORKTREE_ROOT = "{{DISPATCH_WORKTREE_ROOT:/home/node/.local/share/opencode/worktree/dispatch}}";
// The automation location project config pins the automation location
// loaded. Both automations execute their code actions in AUTOMATION_LOCATION;
// when OpenCode unloads an idle location, its permission service closes and a
// code action that overlaps the unload fails with Permission.DeclinedError.
// Dispatcher owns the file so a fresh deployment and a changed requirement
// converge without host setup. The workspace project config is left to the
// deployment, so project sessions follow their normal idle timeout.
const AUTOMATION_CONFIG_FILE = AUTOMATION_LOCATION + "/opencode.jsonc";
const AUTOMATION_CONFIG = [
  "{",
  '  "$schema": "https://opencode.ai/config.json",',
  "  // The poller and dispatcher automations execute their code actions in this",
  "  // location. Keep its services loaded so an idle unload cannot race an",
  "  // automation run and close the permission service mid-run.",
  '  "experimental": {',
  '    "location_idle_timeout": false',
  "  }",
  "}",
  ""
].join("\n");
// Two kernel-owned locks, both Linux abstract-namespace sockets: bind() is
// atomic, the kernel drops the name when the holder dies (a crash never
// leaves a stale lock and a live owner is never displaced for being old),
// and only the holder can close it. The names are fixed: the environment
// guard forbids environment lookups in shell automation commands.
//
// - the pass lock serializes dispatcher passes (ledger writes, item starts);
// - the worktree lock guards the worktree lifecycle (cleanup and
//   provisioning) inside a pass; it nests inside the pass lock.
const LOCK_NAME = "\0{{DISPATCHER_LOCK_NAME:opencode-runner-lock}}";
const WORKTREE_LOCK_NAME = "\0{{WORKTREE_LOCK_NAME:opencode-worktree-lock}}";

// Genuine failures are delivered to the system session as one actionable
// prompt per distinct failure. An undelivered report stays pending in the
// ledger and is retried on later passes, even healthy ones; it moves to
// notified only after the prompt was accepted, and identical failures are
// deduplicated across passes.
const REPORT_LIMIT = 100;
// Keep existing pending reports and deduplication keys in their original files.
const { reportFailure, flushFailures } = reporter("dispatcher", false, "runner");
const recoveryReports = reporter("nudger", DRY);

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

function reporter(source, dryRun = false, fileSource = source) {
  const file = STATE_DIR + "/" + fileSource + "-reports.json";
  const failures = {};

  // Collect one failure; the same operation with the same message is reported
  // once per pass.
  function reportFailure(operation, err, context) {
    const message = sanitize(err && err.message ? err.message : err);
    const key = source + "|" + operation + "|" + message;
    if (failures[key]) return;
    failures[key] = { operation, message, context: sanitize(context) };
    fail(source + " failure: " + operation + ": " + message);
  }

  // A pending report carries everything needed to rebuild its prompt.
  function validReport(entry) {
    return Boolean(entry && typeof entry === "object" && !Array.isArray(entry) &&
      typeof entry.operation === "string" && typeof entry.message === "string" &&
      (entry.context === undefined || typeof entry.context === "string"));
  }

  function readReports() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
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
      writeLedgerAtomic(file, { notified: reports.notified, pending: reports.pending });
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
    if (dryRun) return;
    if (changed) writeReports(reports);
    for (const key of Object.keys(reports.pending)) {
      if (reports.notified[key]) {
        delete reports.pending[key];
        changed = true;
        continue;
      }
      const failure = reports.pending[key];
      const text = (source === "nudger" ? "dispatcher recovery" : source) + " automation failure: " + failure.operation + ": " + failure.message +
        (failure.context ? "\nContext: " + failure.context : "") +
        "\nInvestigate the dispatch dispatcher and fix it or report it.";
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
    const all = Object.keys(reports.notified).filter(key => !key.startsWith("nudger|recovery exhausted "));
    for (const key of all.slice(0, Math.max(0, all.length - REPORT_LIMIT))) delete reports.notified[key];
    writeReports(reports);
  }

  return { reportFailure, flushFailures };
}

// The technical session id is derived from the item - poller, repository,
// issue or PR, number - so the server itself guarantees one session per
// ticket: creating an existing id returns the existing session unchanged.
// The readable part is normalized (so it can collide: "a/b_c" and "a_b/c"
// both become "a_b_c"); a short hash of the exact key disambiguates.
function sessionIdFor(pollerName, entry) {
  const service = String(pollerName || "").replace(/^poller-/, "").replace(/[^A-Za-z0-9]+/g, "_");
  const repo = String(entry.repo || "unknown").replace(/[^A-Za-z0-9]+/g, "_");
  const kind = entry.ticketType;
  const digest = crypto
    .createHash("sha1")
    .update([pollerName, entry.repo, kind, entry.number].join("|"))
    .digest("hex")
    .slice(0, 8);
  return ("ses_" + service + "_" + repo + "_" + kind + "_" + entry.number + "_" + digest).toLowerCase();
}

// ---- worktree lifecycle ----------------------------------------------------
// The dispatcher is the only owner of worktrees: it creates them and, at the
// start of every pass, removes the ones no session owns any more. Owning both
// ends in one process removes the provisioning/cleanup race.
// Every worktree the dispatcher creates lives under WORKTREE_ROOT.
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
        return { ok: false, sessions, reason: "the system session is missing from the inventory" };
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
function cleanupOrphanWorktrees(inventory) {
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

// Converge the automation location project config to its desired content. A
// missing or differing file is replaced atomically; a current file is left
// untouched so the pass is idempotent and OpenCode sees no needless config
// reload.
function ensureAutomationConfig() {
  let current = null;
  try {
    current = fs.readFileSync(AUTOMATION_CONFIG_FILE, "utf8");
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw new Error("automation config unreadable: " + (err && err.message ? err.message : err));
    }
  }
  if (current === AUTOMATION_CONFIG) return false;
  const temp = AUTOMATION_CONFIG_FILE + ".tmp." + Date.now();
  try {
    fs.writeFileSync(temp, AUTOMATION_CONFIG);
    fs.renameSync(temp, AUTOMATION_CONFIG_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(temp);
    } catch (ignored) {
      // Nothing to clean up.
    }
    throw err;
  }
  log("automation config updated: " + AUTOMATION_CONFIG_FILE);
  return true;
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
  bindLock(LOCK_NAME, "another dispatcher pass is active", "dispatcher lock failed", (passLock) => {
    if (!passLock) return;
    bindLock(WORKTREE_LOCK_NAME, "worktree coordination lock is busy", "worktree lock failed", (worktreeLock) => {
      try {
        if (worktreeLock) pass();
      } catch (err) {
        fail("dispatcher failed: " + (err && err.message ? err.message : err));
        reportFailure("dispatcher pass", err);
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

function cleanupStaleSessions(sessions, active, skip) {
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
      skip.add(session.id);
      removed += 1;
      log("stale session removed: " + session.id + " " + session.title);
    } catch (err) {
      log("stale session remove failed: " + session.id + ": " + (err.message || err));
      reportFailure("remove stale session", err, session.id + " " + (session.title || ""));
    }
  }
  return removed;
}

// A block-watch automation is created by a blocked session itself. It wakes
// the session once with a synthetic prompt, then stops. Delete the ones that
// can no longer act for the current block: the session was removed or received
// a new task (skip), the record is no longer blocked, the watcher finished, or
// its dispatcher-owned anchor session no longer exists.
function cleanupBlockWatchers(automations, skip, inventory) {
  if (!Array.isArray(automations)) return;
  const candidates = automations.filter((entry) =>
    entry && typeof entry.id === "string" && entry.id &&
    typeof entry.name === "string" && entry.name.indexOf(BLOCK_WATCH_PREFIX) === 0 &&
    typeof entry.sessionID === "string" && OWNED_SESSION_PATTERN.test(entry.sessionID));
  if (candidates.length === 0) return;
  let records;
  try {
    const ledger = readLedger(RECOVERY_LEDGER);
    records = ledger.sessions === undefined ? {} : ledger.sessions;
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error("sessions is not an object");
  } catch (err) {
    log("block watcher cleanup skipped: recovery ledger unreadable: " + sanitize(err && err.message ? err.message : err));
    return;
  }
  const known = new Set();
  const canCheckInventory = Boolean(inventory && inventory.ok === true && Array.isArray(inventory.sessions));
  if (canCheckInventory) {
    for (const session of inventory.sessions) if (session && typeof session.id === "string") known.add(session.id);
  }
  for (const entry of candidates) {
    const record = records[entry.sessionID];
    const remove = skip.has(entry.sessionID) ||
      entry.status === "done" ||
      !record || record.status !== "blocked" ||
      (canCheckInventory && !known.has(entry.sessionID));
    if (!remove) continue;
    try {
      api("delete", "/api/experimental/automation/" + encodeURIComponent(entry.id));
      log("deleted block watcher " + entry.id + " for " + entry.sessionID);
    } catch (err) {
      reportFailure("delete block watcher", err, entry.name);
    }
  }
}

// Queue contract v2 supplies a source-neutral ticket type. v3 additionally
// moves the poller's source policy out of each entry into the poller state, so
// the same policy is not repeated per queued ticket; the dispatcher appends it
// when it delivers. Keep the existing session ID format so a rollout does not
// abandon existing sessions.
function validTicket(entry) {
  return typeof entry.key === "string" && entry.key.length > 0 &&
    typeof entry.repo === "string" && entry.repo.length > 0 &&
    Number.isSafeInteger(entry.number) && entry.number > 0 &&
    ["issue", "pr"].includes(entry.ticketType);
}

function supportedContract(entry) {
  return entry.contractVersion === 2 || entry.contractVersion === 3;
}

function strictlyInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function gitOutput(directory, args) {
  return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();
}

// Check the nearest existing parent before creating a missing path; reject
// symlink escapes and noncanonical relative or traversal paths.
function projectDirectory(entry, provision) {
  const directory = entry.directory;
  const workspace = fs.realpathSync(WORKSPACE_ROOT);
  if (typeof directory !== "string" || path.resolve(directory) !== directory ||
      !strictlyInside(path.resolve(WORKSPACE_ROOT), directory)) {
    throw new Error("repository directory outside workspace");
  }
  let ancestor = directory;
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const canonicalParent = fs.realpathSync(ancestor);
  if (canonicalParent !== workspace && !strictlyInside(workspace, canonicalParent)) {
    throw new Error("repository directory escapes workspace");
  }
  if (!fs.existsSync(directory + "/.git")) {
    if (!provision) throw new Error("repository checkout missing");
    if (fs.existsSync(directory) && fs.readdirSync(directory).length) {
      throw new Error("nonempty project directory is not a repository");
    }
    const remote = "https://" + directory.slice(WORKSPACE_ROOT.length + 1) + ".git";
    fs.mkdirSync(directory, { recursive: true });
    execFileSync("git", ["clone", remote, directory], { encoding: "utf8" });
  }
  const canonical = fs.realpathSync(directory);
  if (!strictlyInside(workspace, canonical) ||
      fs.realpathSync(gitOutput(canonical, ["rev-parse", "--show-toplevel"])) !== canonical) {
    throw new Error("repository checkout is not the expected workspace root");
  }
  return canonical;
}

// A dedicated checkout must really be a linked worktree of this repository,
// not just a directory with a plausible name. Never reuse another root
// session's directory. Child sessions may share their own parent's checkout.
function validateWorktree(repo, directory, sessionID, ownWorktree) {
  if (typeof directory !== "string" || !fs.existsSync(directory)) throw new Error("worktree directory missing");
  const canonical = fs.realpathSync(directory);
  if (canonical === repo || !WORKTREE_ROOTS.some(root =>
      fs.existsSync(root) && strictlyInside(fs.realpathSync(root), canonical))) {
    throw new Error("not a dedicated managed worktree");
  }
  if (fs.realpathSync(gitOutput(canonical, ["rev-parse", "--show-toplevel"])) !== canonical) {
    throw new Error("worktree path is not its checkout root");
  }
  const common = dir => fs.realpathSync(gitOutput(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  if (common(repo) !== common(canonical)) throw new Error("worktree belongs to a different repository");
  const registered = gitOutput(repo, ["worktree", "list", "--porcelain"])
    .split("\n").filter(line => line.startsWith("worktree "))
    .map(line => normalizeDirectory(line.slice(9)));
  if (!registered.includes(canonical)) throw new Error("worktree is not registered with the repository");
  const inventory = readSessionInventory();
  if (!inventory.ok) throw new Error("cannot verify worktree ownership: " + inventory.reason);
  // A session's own source-scoped worktree is its by construction: another root
  // session sharing it (for example a plugin's auxiliary capture session) is a
  // guest, not an owner. Any other shared directory still belongs to its other
  // root session.
  const own = ownWorktree ? normalizeDirectory(ownWorktree) : null;
  if (inventory.sessions.some(other => other.id !== sessionID &&
      other.parentID !== sessionID && normalizeDirectory(other.location.directory) === canonical &&
      canonical !== own)) {
    const err = new Error("worktree is owned by another session");
    // Callers tell this expected ownership conflict from a broken worktree:
    // a legacy checkout of another session must be left alone instead of
    // blocking this ticket's own source-scoped worktree.
    err.code = "WORKTREE_OWNED";
    throw err;
  }
  return canonical;
}

// The source-scoped worktree of an item: derived from the session identity, so
// the dispatcher knows which checkout belongs to a session before it looks at the
// filesystem, and a guest sharing that checkout never looks like its owner.
function sourceScopedWorktree(entry, sessionID) {
  const token = crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
  return path.join(WORKTREE_ROOT, "dispatch-" + entry.ticketType + "-" + entry.number + "-" + token);
}

function provisionWorktree(repo, entry, sessionID) {
  // Use a source-scoped session identity rather than repo basename + number.
  // Existing sessions keep their validated legacy worktree/branch unchanged.
  const worktree = sourceScopedWorktree(entry, sessionID);
  const branch = path.basename(worktree);
  fs.mkdirSync(WORKTREE_ROOT, { recursive: true });
  if (!fs.existsSync(worktree)) {
    // A legacy worktree without its session holds work from an older dispatch.
    // It is never discarded blindly: unfinished work is adopted by the new
    // session, and only a provably clean, fully pushed worktree is removed.
    const legacy = path.join(WORKTREE_ROOT, entry.repo.replace("/", "-") + "-issue" + entry.number);
    if (fs.existsSync(legacy)) {
      // Validate before touching it: a worktree of another repository is a
      // precise blocker. Another session's checkout is different: it is
      // neither adoption material nor removable, and it must not block this
      // ticket's own worktree, so it is left untouched.
      let mine = true;
      try {
        validateWorktree(repo, legacy, sessionID);
      } catch (err) {
        if (!err || err.code !== "WORKTREE_OWNED") throw err;
        mine = false;
        log("legacy worktree is owned by another session; leaving it untouched: " + legacy);
      }
      if (mine) {
        const reason = keepReason(legacy);
        // Only work that cannot be recreated justifies adoption: dirty files and
        // unpushed commits. keepReason returns before checking processes for
        // those, so live processes are checked independently below.
        const preservable = reason === "dirty" || reason.startsWith("unpushed commits");
        if (preservable) {
          const pids = worktreeProcesses(legacy);
          if (pids === null) throw new Error("legacy worktree process list unreadable; deferring: " + legacy);
          if (pids.length > 0) {
            throw new Error("legacy worktree has live processes (" + pids.join(",") + "); deferring: " + legacy);
          }
          log("adopting legacy worktree (" + reason + "): " + legacy);
          return validateWorktree(repo, legacy, sessionID);
        }
        // A process, or an unreadable status/history/process list, is unknown
        // safety: never start a new agent there.
        if (reason) throw new Error("legacy worktree is not safe to adopt (" + reason + "); deferring: " + legacy);
        execFileSync("git", ["-C", repo, "worktree", "remove", legacy], { encoding: "utf8" });
        log("removed clean legacy worktree: " + legacy);
      }
    }
    try {
      gitOutput(repo, ["worktree", "add", "-b", branch, worktree, baseRef(repo)]);
    } catch (err) {
      // A previous worktree may have been safely cleaned up while its branch
      // remains. Reattach that exact source-scoped branch, or fail closed.
      try {
        gitOutput(repo, ["worktree", "add", worktree, branch]);
      } catch (err2) {
        const reason = (e) => (e && e.message ? e.message : e);
        // The fallback error alone hides why the first attempt failed.
        throw new Error("worktree add failed: " + reason(err2) + " (base attempt: " + reason(err) + ")");
      }
    }
  } else {
    // An existing source-scoped worktree can be an orphan whose session is
    // gone while its processes still run. Ownership validation does not see
    // processes, so check them independently before reusing it.
    const pids = worktreeProcesses(worktree);
    if (pids === null) throw new Error("existing worktree process list unreadable; deferring: " + worktree);
    if (pids.length > 0) {
      throw new Error("existing worktree has live processes (" + pids.join(",") + "); deferring: " + worktree);
    }
  }
  return validateWorktree(repo, worktree, sessionID, worktree);
}

// An existing session whose directory is not a dedicated worktree (for
// example the shared checkout) is recovered by moving it into one. The API
// move keeps the session and its history; files in the old directory are
// never deleted. Active sessions are never moved - the caller leaves them
// pending until they go idle.
function moveToWorktree(sessionID, repo, entry, from) {
  const directory = provisionWorktree(repo, entry, sessionID);
  // Re-read right before the move: the pass-start snapshot may be stale, and
  // an active session is never moved.
  if (Object.prototype.hasOwnProperty.call(activeSessions(), sessionID)) {
    log("not moving " + sessionID + ": it became active");
    return null;
  }
  try {
    api("post", "/api/session/" + sessionID + "/move", { directory });
  } catch (err) {
    // A server-side rejection (for example a race with a starting turn) keeps
    // the item pending: nothing is acknowledged.
    throw new Error("session move rejected: " + (err && err.message ? err.message : err));
  }
  const moved = api("get", "/api/session/" + sessionID);
  const actual = moved && moved.data;
  if (!actual || actual.id !== sessionID || !actual.location ||
      normalizeDirectory(actual.location.directory) !== directory) {
    throw new Error("session move did not land in the expected worktree");
  }
  log("moved " + sessionID + " from " + (from || "unknown") + " to " + directory);
  return directory;
}

function activeSessions() {
  const response = api("get", "/api/session/active");
  const active = response && response.data;
  if (!active || typeof active !== "object" || Array.isArray(active)) throw new Error("invalid active-session response");
  return active;
}

// The same 64-bit fingerprint the poller uses for policy ids. It is duplicated
// because the two automations are separate self-contained payloads.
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

// The GitHub policy a v3 entry was queued under. The poller keeps the current
// text in state.policy and any older version still referenced by queued work in
// state.policies, so a policy update never rewrites an already queued prompt.
// An entry written before per-entry ids existed has no id and uses the current
// policy. An explicit id is never silently replaced by the current policy: it
// must resolve to exactly that policy version, or the entry stays pending. A
// v2 entry carries its policy inside `text` and needs none.
function entryPolicy(entry, state) {
  if (entry.contractVersion !== 3) return { policy: "" };
  const current = typeof state.policy === "string" ? state.policy : "";
  if (!entry.policyId) return { policy: current };
  const policies = state.policies && typeof state.policies === "object" && !Array.isArray(state.policies)
    ? state.policies
    : {};
  if (typeof policies[entry.policyId] === "string") return { policy: policies[entry.policyId] };
  if (current && fingerprint(current) === entry.policyId) return { policy: current };
  return { policy: "", error: "the policy version " + entry.policyId + " is missing from the poller state" };
}

// What triggered the queued entry, normalized to a known source. CI failures
// and review requests are recognized by their kind: those entries' events
// describe the latest PR activity, not the trigger.
function sourceOf(entry) {
  const kind = String((entry && entry.kind) || "");
  if (/^CI\b/.test(kind)) return "ci";
  if (/review requested/i.test(kind)) return "review_requested";
  const source = entry && entry.event && typeof entry.event.source === "string" ? entry.event.source : "";
  return Object.prototype.hasOwnProperty.call(SOURCE_INSTRUCTIONS, source) ? source : "";
}

// Compose the task prompt: the poller's ticket text, the source policy for a
// v3 entry, the guidance for this event source, then the common execution
// contract (the global rules stay last).
function taskPrompt(entry, policy) {
  const sourcePolicy = entry.contractVersion === 3 && policy ? "\n\n" + policy : "";
  const source = sourceOf(entry);
  const sourceText = source ? "\n\n" + SOURCE_INSTRUCTIONS[source] : "";
  return entry.text + sourcePolicy + sourceText + "\n\n" + EXECUTION_INSTRUCTIONS;
}

// The deployment's current default model, or null when the API exposes none.
function currentDefaultModel() {
  const fallback = api("get", "/api/model/default");
  return fallback && fallback.data
    ? { id: fallback.data.id || fallback.data.modelID, providerID: fallback.data.providerID }
    : null;
}

// A session keeps the model it was created with. When the default moves and
// the old model is no longer available, every later turn fails with
// provider.no-route until the session is switched. Converge an inactive
// session to the current default before delivering work to it. An unreadable
// or missing session model is left to the server's own default.
function convergeModel(sessionID, session, model) {
  if (!model || !model.id || !model.providerID) return false;
  if (!session || !session.model) return false;
  if (session.model.id === model.id && session.model.providerID === model.providerID) return false;
  api("post", "/api/session/" + sessionID + "/model", { model });
  log("session model updated: " + sessionID + " " + model.providerID + "/" + model.id);
  return true;
}

function deliver(sessionID, entry, policy) {
  if (Object.prototype.hasOwnProperty.call(activeSessions(), sessionID)) return false;
  api("post", "/api/session/" + sessionID + "/prompt", {
    text: taskPrompt(entry, policy),
    metadata: { dispatch: { key: entry.key, stamp: entry.stamp } },
    resume: true
  });
  return true;
}

function data(response, description, array) {
  const value = response && response.data;
  if (array ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid " + description);
  }
  return value;
}

function pages(endpoint, stop) {
  const items = [];
  const seen = new Set();
  let url = endpoint;
  while (true) {
    const response = api("get", url);
    const page = data(response, "page " + endpoint, true);
    items.push(...page);
    // A caller that only needs the newest part of a long history stops here:
    // every further page would be one more API call for data it never reads.
    if (stop && page.some(stop)) return items;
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
  // Dispatcher's deterministic ID includes service, repository, kind, number and digest.
  return session.id !== SYSTEM_SESSION && !session.parentID && !session.fork &&
    !session.time?.archived && OWNED_SESSION_PATTERN.test(session.id);
}

// A blocker reference declared in a blocked-by line.
function validBlockerRef(ref) {
  return typeof ref === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/.test(ref);
}

// A block-watch automation wakes its session with a synthetic message whose
// text starts with the unblock sentinel.
function isUnblockWake(message) {
  if (!message || message.type !== "synthetic") return false;
  const metadata = message.metadata;
  if (!metadata || typeof metadata !== "object" || metadata.source !== "automation") return false;
  return typeof message.text === "string" && message.text.trimStart().startsWith(UNBLOCK_MARKER);
}

function recoveryMessage(message) {
  return message.metadata?.nudgerRecovery === true;
}

// Assignments are tagged by the dispatcher, with an execution-contract fallback
// for prompts delivered before the tag existed.
function dispatchedMessage(metadata) {
  return Boolean(metadata && typeof metadata === "object" && metadata.dispatch);
}

function hasExecutionContract(text) {
  return typeof text === "string" && text.includes(EXECUTION_CONTRACT_HEADING);
}

// The newest user message that is real dispatched work, not a recovery prompt
// or a direct human conversation. It starts the assignment's turn, so every
// recovery decision only reads messages from it onward; the pagination stops
// there.
function isTask(message) {
  return Boolean(message) && message.type === "user" && !recoveryMessage(message) &&
    (dispatchedMessage(message.metadata) || hasExecutionContract(message.text));
}

// A queued prompt has the same shape under the inbox payload wrapper.
function isPendingTask(item) {
  if (!item || item.type !== "user") return false;
  const payload = item.payload && typeof item.payload === "object" ? item.payload : {};
  if (payload.metadata && payload.metadata.nudgerRecovery === true) return false;
  return dispatchedMessage(payload.metadata) || hasExecutionContract(payload.text);
}

// The accepted terminal reply of a settled assignment: "completed" or
// "blocked". A final reply must contain only the exact marker, not tool output
// or other text. A blocked reply may continue on following lines with one
// blocked-by line per GitHub item the session is waiting for.
function parseBlockedMarker(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== BLOCKED_MARKER) return null;
  const blockers = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    const match = /^blocked-by:\s*(\S+)$/.exec(line);
    if (!match || !validBlockerRef(match[1])) return null;
    if (!blockers.includes(match[1])) blockers.push(match[1]);
  }
  if (blockers.length > MAX_BLOCKERS) return null;
  return blockers;
}

function finalMarker(messages, task) {
  const idle = messages.find(m => m.type === "idle");
  const assistant = messages.find(m => m.type === "assistant");
  if (!idle || !assistant || idle.outcome !== "succeeded" ||
      messages.indexOf(idle) >= messages.indexOf(assistant) ||
      messages.indexOf(assistant) >= messages.indexOf(task) ||
      messages.slice(0, messages.indexOf(assistant)).some(m => m.type === "user") ||
      !assistant.time?.completed || assistant.error || !Array.isArray(assistant.content)) return null;
  if (assistant.content.some(p => p.type === "tool")) return null;
  const parts = assistant.content.filter(p => p.type === "text");
  const text = parts.map(p => p.text || "").join("").trim();
  if (text === MARKER) return { marker: "completed" };
  const blockers = parseBlockedMarker(text);
  if (blockers) return { marker: "blocked", blockers };
  return null;
}

// The text of an assistant message, independent of tool parts.
function assistantText(assistant) {
  if (!assistant || !Array.isArray(assistant.content)) return "";
  return assistant.content.filter(p => p.type === "text").map(p => p.text || "").join("").trim();
}

// Canonical form of a path that may no longer exist: resolve the symlinks of
// the deepest existing ancestor and re-append the missing tail. A vanished
// worktree must stay attributable to its root instead of looking unmanaged.
function canonicalPath(directory) {
  let ancestor = path.resolve(directory);
  const tail = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    tail.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  try {
    return path.join(fs.realpathSync(ancestor), ...tail);
  } catch (err) {
    return path.resolve(directory);
  }
}

// A dispatcher-owned session runs in one of the dispatcher's worktree roots. Only
// such a checkout carries work the dispatcher is responsible for; a legacy shared
// checkout (or a directory that escaped its root) is not inspected. The path
// is attributed even when it cannot be resolved: a missing worktree belongs to
// its root, and its unreadable state is decided by the caller.
function managedWorktree(directory) {
  if (typeof directory !== "string" || !directory) return null;
  const canonical = canonicalPath(directory);
  const managed = WORKTREE_ROOTS.some(root => strictlyInside(canonicalPath(root), canonical));
  return managed ? canonical : null;
}

// A commit can be delivered even when no remote ref reaches it: a rebase or
// cherry-pick merge rewrites the ids while the change lands upstream. Count
// only commits that are neither reachable nor patch-equivalent to a remote
// commit, comparing against the branch upstream and the remote default branch.
// An unusable upstream proves nothing and keeps the plain count.
function undeliveredCommits(git, count) {
  if (count === 0) return 0;
  const upstreams = [];
  for (const name of ["@{u}", "origin/HEAD"]) {
    try {
      // A missing upstream is expected, not an error: verify it quietly so
      // git does not print a diagnostic for every unpushed worktree.
      const ref = git("rev-parse", "--abbrev-ref", "--verify", "--quiet", name);
      if (ref && !upstreams.includes(ref)) upstreams.push(ref);
    } catch (err) {
      // No such upstream: skip it.
    }
  }
  let undelivered = count;
  for (const upstream of upstreams) {
    try {
      const remaining = git("cherry", upstream, "HEAD").split("\n")
        .filter(line => line.startsWith("+")).length;
      if (remaining < undelivered) undelivered = remaining;
    } catch (err) {
      // An unusable upstream proves nothing.
    }
  }
  return undelivered;
}

// Git evidence behind a completion marker. `state` is one of:
//   "delivered"   - every commit of HEAD is reachable from a known remote ref;
//   "undelivered" - at least one commit is reachable from no remote ref;
//   "unknown"     - the managed worktree could not be read.
// null means the session has no dispatcher-managed worktree (for example a legacy
// shared checkout): the marker decision is then message-shape only, as before.
//
// `rev-list --count HEAD --not --remotes` is a contradiction check against the
// local remote-tracking refs, not proof of delivery: a positive count proves
// the commits are on no known remote ref, but zero does not prove the work
// reached the intended branch (a push of the same commit to any other branch
// also yields zero, and stale refs hide a real push), and no pull request is
// verified here.
function worktreeEvidence(directory) {
  const worktree = managedWorktree(directory);
  if (!worktree) return null;
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  const evidence = { directory: worktree, state: "unknown", branch: "unknown", unpushed: null, dirty: null, reason: null };
  try {
    if (git("rev-parse", "--is-inside-work-tree") !== "true") {
      evidence.reason = "not a git work tree";
      return evidence;
    }
    evidence.branch = git("rev-parse", "--abbrev-ref", "HEAD") || "unknown";
    evidence.dirty = git("status", "--porcelain").split("\n").filter(Boolean);
    const count = git("rev-list", "--count", "HEAD", "--not", "--remotes");
    // A malformed count is unknown, never a verified zero.
    if (!/^\d+$/.test(count)) {
      evidence.reason = "unexpected unpushed commit count " + JSON.stringify(count);
      return evidence;
    }
    evidence.unpushed = undeliveredCommits(git, Number(count));
    evidence.state = evidence.unpushed > 0 ? "undelivered" : "delivered";
  } catch (err) {
    evidence.reason = sanitize(err && err.message ? err.message : err);
  }
  return evidence;
}

// Replace {name} placeholders of a dispatcher text template. Unknown placeholders
// stay visible instead of being silently dropped.
function fillPlaceholders(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match);
}

// The facts a recovery prompt names: what the session claimed, what the
// worktree actually contains and whether the assignment asked for a pull
// request. New facts persuade better than another blind review request.
// markerState is null for an ordinary recovery, or the evidence state
// ("undelivered", "unknown") that withheld acceptance of an emitted marker.
function recoveryEvidence(session, messages, task, markerState, evidence) {
  const reply = assistantText(messages.find(m => m.type === "assistant"));
  const markerPresent = reply.indexOf(MARKER) !== -1 || reply.indexOf(BLOCKED_MARKER) !== -1;
  const marker = markerState === "undelivered"
    ? "emitted exactly, but the worktree contradicts it"
    : markerState === "unknown"
      ? "emitted exactly, but the worktree state could not be verified"
      : !markerPresent
        ? "not emitted"
        : "present in the final reply but not accepted (it must stand alone, with no tool output)";
  const lines = [
    "- Execution outcome: " + (session.outcome || "unknown"),
    "- Completion marker: " + marker,
    "- Current time: " + new Date().toISOString(),
    "- Last assistant reply: " + (reply ? sanitize(reply).slice(0, 300) : "none")
  ];
  if (!evidence) {
    lines.push("- Worktree: no dispatcher-managed git worktree to inspect");
  } else if (evidence.state === "unknown") {
    lines.push("- Worktree " + evidence.directory + (evidence.branch === "unknown" ? "" : " on branch " + evidence.branch) +
      ": git state unreadable (" + evidence.reason + ")");
  } else {
    lines.push("- Worktree " + evidence.directory + " on branch " + evidence.branch);
    lines.push("- Unpushed commits: " + evidence.unpushed);
    lines.push("- Dirty files: " + (evidence.dirty.length
      ? evidence.dirty.slice(0, 20).join(", ") + (evidence.dirty.length > 20 ? " (+" + (evidence.dirty.length - 20) + " more)" : "")
      : "none"));
  }
  if (task && typeof task.text === "string" && task.text) {
    lines.push("- Assignment mentions a pull request: " + (/pull request/i.test(task.text) ? "yes" : "no"));
  }
  return lines.join("\n");
}

function lastExecution(id) {
  // The CLI streams the durable log as SSE, not JSON. Read a finite snapshot.
  const raw = cliCommand(["--server", SERVER, "api", "get",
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

function recoverSessions(sessions, active, skip) {
  if (!/^\d+$/.test(MAX_RECOVERY_RAW) || !Number.isSafeInteger(Number(MAX_RECOVERY_RAW))) {
    throw new Error("invalid NUDGER_MAX_RECOVERY_PROMPTS: expected a nonnegative integer");
  }
  const max = Number(MAX_RECOVERY_RAW);
  const ledger = readLedger(RECOVERY_LEDGER);
  const records = ledger.sessions === undefined ? {} : ledger.sessions;
  if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error("ledger corrupt: sessions");
  for (const record of Object.values(records)) {
    if (!record || typeof record.taskId !== "string" || !Number.isSafeInteger(record.recoveryPrompts) ||
        record.recoveryPrompts < 0 || !["tracking", "blocked", "exhausted"].includes(record.status) ||
        (record.blockers !== undefined && (!Array.isArray(record.blockers) || !record.blockers.every(validBlockerRef))) ||
        (record.lastWake !== undefined && (typeof record.lastWake !== "string" || !record.lastWake))) {
      throw new Error("ledger corrupt: recovery record");
    }
  }
  const save = () => { if (!DRY) writeLedgerAtomic(RECOVERY_LEDGER, { sessions: records }); };
  let actions = 0;

  for (const session of sessions) {
    if (actions >= MAX_ACTIONS) break;
    if (!session || typeof session.id !== "string") throw new Error("invalid session inventory");
    if (skip.has(session.id) || !owned(session) || Object.prototype.hasOwnProperty.call(active, session.id)) continue;
    // A session can outlive its checkout. Reading it still works, but a prompt
    // is rejected (404) and retrying every pass only repeats the failure: there
    // is nothing to inspect or resume. Retention removes the session, and a new
    // assignment resets its record.
    const directory = session.location && session.location.directory;
    if (typeof directory !== "string" || !fs.existsSync(directory)) {
      log("session " + session.id + " checkout missing; skipping recovery");
      continue;
    }
    const endpoint = "/api/session/" + session.id;
    try {
      // Read fresh state immediately before considering a mutation.
      const current = data(api("get", endpoint), "session", false);
      if (!owned(current) || current.revert) continue;
      const inbox = data(api("get", endpoint + "/inbox"), "inbox", true);
      // Newest first, stopping at the newest task: the completion check, the
      // idle marker and the pending-prompt reconciliation never look older.
      const messages = pages(endpoint + "/message?limit=100&order=desc", isTask);
      const task = messages.find(isTask);
      // A block-watch automation sends a synthetic prompt into the session
      // when its watched items close. Only a message newer than the task can
      // lift the current block.
      const taskIndex = task ? messages.indexOf(task) : messages.length;
      const wake = messages.slice(0, taskIndex).find(isUnblockWake) || null;
      // A newer non-recovery user message is direct human conversation, not a
      // dispatched assignment: leave the session to the human until the next
      // assignment arrives.
      const newestUser = messages.find(m => m.type === "user" && !recoveryMessage(m));
      if (task && newestUser && newestUser !== task) {
        log("interactive input is newer than the assignment; skipping recovery: " + session.id);
        continue;
      }
      const pendingTask = inbox.find(isPendingTask);
      const taskId = pendingTask?.id || task?.id;
      if (!taskId) continue;
      let record = records[session.id];
      if (!record || record.taskId !== taskId) record = {
        taskId, recoveryPrompts: 0, status: "tracking", nativeWake: null
      };
      records[session.id] = record;
      if (record.status === "blocked") {
        // One consumed wake per blocked state: a session that blocks again on
        // the same synthetic prompt stays blocked instead of looping.
        if (!wake || wake.id === record.lastWake) continue;
        record.status = "tracking";
        record.lastWake = wake.id;
        delete record.blockers;
        save();
        log("block-watch reported the blocker closed; resuming " + session.id);
      }
      if (record.status === "exhausted") {
        // Persisted exhaustion is terminal for this assignment, even if the limit changes.
        if (!DRY) {
          const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
            ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome || "unknown" })[key]);
          recoveryReports.reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        }
        continue;
      }
      const busy = current.time?.busy || 0;
      const idle = current.time?.idle || 0;
      const settled = idle > 0 && idle >= busy;
      // The fresh read is authoritative, but the validated inventory entry is
      // the same session: an omitted location must not downgrade a managed
      // worktree to an unmanaged checkout.
      const directory = (current.location && current.location.directory) ||
        (session.location && session.location.directory);
      // Read the git evidence at most once: the marker decision and the prompt
      // share the same facts.
      let evidence;
      const readEvidence = () => evidence === undefined ? (evidence = worktreeEvidence(directory)) : evidence;
      // A marker is a self-report. Completion claims delivery, so it is
      // accepted only when the worktree proves no undelivered work. Dirty
      // files are weaker evidence (scratch notes, generated output) and only
      // annotate the prompt, never block. An unreadable managed worktree is
      // not verified absence either: it shares the recovery budget, which
      // bounds the loop. A blocked result claims nothing and ends recovery
      // until a block watcher or a new assignment wakes the session.
      let markerState = null;
      const terminal = !inbox.length && settled && current.outcome === "succeeded" && task
        ? finalMarker(messages, task) : null;
      if (terminal && terminal.marker === "blocked") {
        record.status = "blocked";
        record.blockers = terminal.blockers;
        delete record.pendingPrompt;
        save();
        log("session reported blocked: " + session.id);
        continue;
      }
      if (terminal && terminal.marker === "completed") {
        const read = readEvidence();
        if (!read || read.state === "delivered") continue;
        markerState = read.state;
        log(markerState === "undelivered"
          ? "marker contradicted by " + read.unpushed + " unpushed commit(s): " + session.id
          : "marker unverifiable (" + read.reason + "): " + session.id);
      }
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
      if (Object.prototype.hasOwnProperty.call(activeSessions(), session.id)) continue;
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
      // There is no standalone resume endpoint in OpenCode 2.6.x.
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
        recoveryReports.reportFailure("stuck inbox " + session.id + " " + inbox[0].id,
          "Pending input did not drain after native wake", session.title);
        continue;
      }
      if (record.recoveryPrompts >= max && !record.pendingPrompt) {
        record.status = "exhausted";
        record.lastOutcome = current.outcome || "unfinished";
        save();
        const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
          ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome })[key]);
        recoveryReports.reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        continue;
      }
      const id = record.pendingPrompt || promptID(session.id, taskId, record.recoveryPrompts + 1);
      record.pendingPrompt = id;
      save();
      actions++;
      const accepted = data(api("post", endpoint + "/prompt", {
        id,
        text: fillPlaceholders(NUDGE, {
          evidence: recoveryEvidence(current, messages, task, markerState, readEvidence()),
          watch_code: BLOCK_WATCH_CODE.trimEnd()
        }),
        metadata: { nudgerRecovery: true, taskId }, resume: true
      }), "recovery prompt", false);
      if (accepted.id !== id) throw new Error("unexpected recovery prompt ID");
      record.recoveryPrompts++;
      delete record.pendingPrompt;
      save();
      log("nudged " + session.id + " attempt " + record.recoveryPrompts + "/" + max);
    } catch (err) {
      recoveryReports.reportFailure("nudge " + session.id, err, session.title);
    }
  }
}

function pass() {
  // Converge the automation location project config first: it keeps the
  // automation location loaded before this pass calls any tool.
  try {
    ensureAutomationConfig();
  } catch (err) {
    reportFailure("update automation config", err, AUTOMATION_CONFIG_FILE);
  }
  // One session listing per pass for the stale-session cleanup and the item
  // checks; the worktree cleanup reads its own complete inventory. Entries
  // that are not usable sessions are skipped here: this listing deletes
  // nothing, so skipping one is safe - unlike the inventory, where a skipped
  // entry could hide a worktree owner.
  const allSessionsRaw = (api("get", "/api/session") || {}).data;
  const allSessions = Array.isArray(allSessionsRaw)
    ? allSessionsRaw.filter((session) => session && typeof session === "object" && typeof session.id === "string" && session.id)
    : [];
  const active = activeSessions();
  // Cleanup first: worktrees created by this pass must never look orphaned.
  const inventory = readSessionInventory();
  const skip = new Set();
  cleanupOrphanWorktrees(inventory);
  cleanupStaleSessions(allSessions, active, skip);
  const list = (api("get", "/api/experimental/automation") || {}).data || [];
  const ack = dispatch(list, active, skip);

  // Never run two recovery writers during migration. A failed legacy removal
  // is retried by the reconciler. Dispatch and its durable commit come first.
  const legacyNudger = list.some(a => a.name === "nudger" && a.sessionID === SYSTEM_SESSION &&
      a.action?.type === "shell" &&
      a.action.command?.startsWith("node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode"));
  if (!legacyNudger) {
    try {
      // Reuse the complete inventory, oldest first. A missing system session
      // disables destructive cleanup but does not invalidate a complete listing.
      if (inventory.sessions) recoverSessions(inventory.sessions.slice().reverse(), active, skip);
    } catch (err) {
      recoveryReports.reportFailure("recovery pass", err);
    } finally {
      recoveryReports.flushFailures();
    }
  }
  cleanupBlockWatchers(list, skip, inventory);
  // The machine protocol is published last, after the delivery ledger is
  // durable: a lost acknowledgement only delays a prune, while the next pass
  // publishes the same entries again from the ledger. console.log is the
  // automation's stdout; everything else goes to the journal or stderr.
  if (ack) console.log(ack);
}

function dispatch(list, active, skip) {
  const pollers = list.filter((entry) => String(entry.name || "").indexOf(POLLER_PREFIX) === 0);
  if (pollers.length === 0) {
    log("no " + POLLER_PREFIX + "* automation");
    return null;
  }
  let ledger;
  try {
    ledger = readLedger(LEDGER);
  } catch (err) {
    // Never start work when the delivered stamps are unknown: that would
    // duplicate everything the ledger already acknowledged.
    log(err.message + "; skipping pass");
    reportFailure("read dispatcher ledger", err);
    return null;
  }
  const queue = new DispatcherQueue(pollers, ledger);
  // One poller with a corrupt queue is reported and left untouched; the others
  // keep draining.
  for (const name of queue.problems()) reportFailure("read poller queue", "pending is not an array", name);

  const model = currentDefaultModel();

  let started = 0;
  for (const { poller, entry } of queue.pending()) {
    if (started >= MAX_START) break;
    const state = poller.state || {};
    // The ledger is scoped per poller: two services may use the same key.
    if (queue.acknowledged(poller, entry)) continue;
    // The queued entry is self-contained: the poller decided this activity is
    // worth dispatching and carries its own stamp and event. `seen` may
    // already describe something newer and is deliberately not consulted.
    const stamp = entry.stamp || "";
    // No-dispatch intent is source-owned and can be acknowledged unchanged.
    if (entry.dispatch === false) {
      queue.acknowledge(poller, entry);
      continue;
    }
    // An upgraded producer migrates its own pending records. Never deliver a
    // stale mixed-policy prompt during the rolling upgrade.
    if (!supportedContract(entry)) {
      log("pending " + entry.key + ": waiting for producer queue contract v2/v3");
      continue;
    }
    if (!entry.text || !entry.title || !validTicket(entry)) {
      reportFailure("validate queued item", "invalid queued task contract", entry.key);
      continue;
    }
    // A v3 entry relies on the policy kept in the poller state; without its
    // exact version the delivered prompt would silently lose or change the
    // GitHub policy, so the entry stays pending instead.
    const resolvedPolicy = entryPolicy(entry, state);
    if (entry.contractVersion === 3 && !resolvedPolicy.policy) {
      reportFailure("validate queued item", resolvedPolicy.error || "v3 entry without the poller policy", entry.key);
      continue;
    }
    const policy = resolvedPolicy.policy;
    const sessionID = sessionIdFor(poller.name, entry);
    if (Object.prototype.hasOwnProperty.call(active, sessionID)) {
      log("pending " + entry.title + ": session " + sessionID + " is active");
      continue;
    }
    let existing;
    try {
      const response = api("get", "/api/session/" + sessionID);
      existing = response && response.data;
      if (!existing || existing.id !== sessionID) throw new Error("invalid session lookup response");
    } catch (err) {
      if (!isNotFound(err)) {
        reportFailure("look up pending session", err, sessionID);
        continue;
      }
    }
    try {
      if (existing) {
        if (existing.parentID || existing.fork || existing.time?.archived || existing.revert) {
          throw new Error("existing session is not an open root worker session");
        }
        const repo = projectDirectory(entry, false);
        try {
          validateWorktree(repo, existing.location?.directory, sessionID, sourceScopedWorktree(entry, sessionID));
        } catch (err) {
          // Never move a session that is running; it recovers after it idles.
          if (Object.prototype.hasOwnProperty.call(active, sessionID)) {
            log("pending " + entry.title + ": active session " + sessionID + " keeps its worktree");
            continue;
          }
          // Fail-closed recovery instead of an item pending forever: relocate
          // an inactive session into a dedicated worktree. The old directory
          // is left untouched, so dirty or unpushed work is never discarded.
          log("session " + sessionID + " worktree invalid (" + err.message + "); recovering");
          if (moveToWorktree(sessionID, repo, entry, existing.location?.directory) === null) continue;
        }
        convergeModel(sessionID, existing, model);
        if (!deliver(sessionID, entry, policy)) continue;
        log("delivered to " + sessionID + " " + entry.title);
      } else {
        const repo = projectDirectory(entry, true);
        const directory = provisionWorktree(repo, entry, sessionID);
        const created = api("post", "/api/session", {
          id: sessionID, title: entry.title, model, location: { directory }
        });
        const actual = created && created.data;
        // POST is idempotent and could return a preexisting session; check its
        // actual location, not only the requested one.
        if (!actual || actual.id !== sessionID || !actual.location ||
            normalizeDirectory(actual.location.directory) !== directory) {
          throw new Error("session creation did not return the expected worktree");
        }
        if (!deliver(sessionID, entry, policy)) continue;
        log("started " + sessionID + " " + entry.title + " in " + directory);
      }
      // Do not recover the previous task or wake the just-delivered prompt.
      skip.add(sessionID);
      // Acknowledge only after the prompt was accepted.
      queue.acknowledge(poller, entry);
      started += 1;
    } catch (err) {
      // Delivery failed: the stamp stays pending and is retried next pass.
      log("failed " + entry.title + ": " + (err && err.message ? err.message : err));
      reportFailure("dispatch item", err, entry.title);
    }
  }

  reportQueuePressure(queue.pressure());
  const output = queue.toOutput();
  // The ledger is durable before the acknowledgement is published: a crash in
  // between loses only the ACK, which the next pass rebuilds from the ledger.
  if (queue.changed) writeLedgerAtomic(LEDGER, queue.toLedger());
  return output;
}

// Report a poller queue that is close to its admission budget. The message
// names the level and the oldest already delivered entry: both are stable
// between passes, so the reporter deduplicates instead of waking the system
// session every minute. The changing numbers live in the context only.
function reportQueuePressure(records) {
  for (const record of records) {
    if (record.ratio < QUEUE_WARNING_RATIO) continue;
    const level = record.ratio >= QUEUE_CRITICAL_RATIO ? "critical" : "warning";
    reportFailure(
      "queue pressure (" + level + ")",
      new Error(record.poller + " queue is above its " + level + " level; oldest delivered entry: " + record.oldestDelivered),
      "entries=" + record.entries + " bytes=" + record.bytes + "/" + record.budget + " delivered=" + record.delivered +
        (record.pollerOk === false ? " lastPass=failed" : record.pollerStopped ? " lastPass=stopped" : "")
    );
  }
}

main();
