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
// The dispatcher owns one central block-watch automation per MCP server. A
// watcher runs in the system session (the permanently loaded automation
// location), never in the blocked session: running it in that session's
// Location would boot the worktree's plugins, LSP and MCP servers on every
// tick. The automation only reports resolved sessions in its state; the
// dispatcher itself delivers the wake prompt and owns that message.
const BLOCK_WATCH_PREFIX = "block-watch-";
// The mechanical GitHub watcher template owned by the dispatcher. The session
// only returns the structured JSON result; the dispatcher renders a backend
// template into one automation per MCP server and manages its lifecycle.
const BLOCK_WATCH_CODE = /* DISPATCHER_TEXT:watcher.github */ null;
const WAKE_PROMPT = /* DISPATCHER_TEXT:wake */ null;
const BLOCK_WATCH_INTERVAL = "{{BLOCK_WATCH_INTERVAL:10 minutes}}";
const BLOCK_WATCH_EXPIRES = "in 7 days";
const BLOCK_WATCH_MCP_SERVER = "{{POLLER_GITHUB_MCP_SERVER:github}}";
// Watcher templates are selected by the blocker's MCP namespace prefix (a
// backend namespace is the prefix or starts with prefix- or prefix_). The
// configured GitHub MCP server name is also a GitHub namespace so a renamed
// deployment keeps its template. Adding a backend needs only its template file
// and one entry here.
const BLOCK_WATCH_PREFIXES = [
  { prefix: "github", template: BLOCK_WATCH_CODE },
  { prefix: BLOCK_WATCH_MCP_SERVER, template: BLOCK_WATCH_CODE }
];
const MAX_BLOCKERS = 16;
const OWNED_SESSION_PATTERN = /^ses_[a-z0-9_]+_(issue|pr)_\d+_[0-9a-f]{8}$/;
// The common execution contract heading; also identifies legacy assignments
// that predate the dispatch metadata tag.
const EXECUTION_CONTRACT_HEADING = "Execution contract:";
const DRY = fs.existsSync("/tmp/opencode/nudger-dry-run");
const NUDGE = /* DISPATCHER_TEXT:nudge */ null;
const EXHAUSTED = /* DISPATCHER_TEXT:exhausted */ null;
// Start of this dispatcher pass. The last completed pass timing is kept at the
// ledger root (no per-session data and no separate metrics subsystem).
const PASS_STARTED_AT = Date.now();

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
        "\nInvestigate the dispatcher and fix it or report it.";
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

// git refuses to remove a worktree that ever initialised a submodule
// ("working trees containing submodules cannot be moved or removed") even
// when the worktree and its submodules are clean. keepReason already proved
// the worktree disposable; re-check it right before the single forced retry,
// so a worktree that changed in the meantime is still kept and never forced.
// Returns the keep reason when the removal must not proceed, or "" once the
// worktree is removed.
const SUBMODULE_REMOVE_REFUSAL = "working trees containing submodules cannot be moved or removed";

function removeWorktree(repo, worktree) {
  // stderr is captured (it carries the refusal text) instead of inherited, so
  // the expected submodule refusal is not echoed to the service journal.
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  try {
    execFileSync("git", ["-C", repo, "worktree", "remove", worktree], options);
    return "";
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    if (message.indexOf(SUBMODULE_REMOVE_REFUSAL) === -1) throw err;
  }
  const reason = keepReason(worktree);
  if (reason) return reason;
  execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree], options);
  return "";
}

// Remove worktrees no session owns. The pass holds the worktree lock, so no
// provisioning runs concurrently. A complete inventory, a canonical ownership
// comparison, an ownership revalidation and a final keep check make the
// removal safe; `git worktree remove` (never --force, except the submodule
// refusal retried by removeWorktree after re-checking) is the last guard, and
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
      const removalReason = removeWorktree(worktree.repo, worktree.path);
      if (removalReason) {
        log("orphan worktree kept (" + removalReason + "): " + worktree.path);
        if (/unreadable/.test(removalReason)) reportFailure("inspect orphan worktree", removalReason, worktree.path);
      } else {
        log("orphan worktree removed: " + worktree.path);
      }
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

// A lock-busy trigger skips the pass, so its empty output would replace the
// dispatcher's last protocol line. Republish the cached acknowledgement from
// the ledger so the poller still sees the previous pass's delivery acks while
// long passes overlap their triggers.
function republishCachedAck() {
  if (!fs.existsSync(LEDGER)) return;
  let ledger;
  try {
    ledger = readLedger(LEDGER);
  } catch (err) {
    return;
  }
  if (typeof ledger.lastAck === "string" && ledger.lastAck) console.log(ledger.lastAck);
}

// The worktree lock nests inside the pass lock: a pass keeps its ledger
// exclusive and keeps cleanup away while it provisions.
function main() {
  bindLock(LOCK_NAME, "another dispatcher pass is active", "dispatcher lock failed", (passLock) => {
    if (!passLock) {
      republishCachedAck();
      return;
    }
    bindLock(WORKTREE_LOCK_NAME, "worktree coordination lock is busy", "worktree lock failed", (worktreeLock) => {
      try {
        if (worktreeLock) pass();
        else republishCachedAck();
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

// The dispatcher owns central block-watch automations, one per MCP server.
// Each runs the backend's static template in the system session's automation
// location with the blocked items in its args; it records resolved sessions in
// its state and never runs in a blocked session's Location.
function blockWatcherName(mcp) {
  return BLOCK_WATCH_PREFIX + mcp;
}

// The watcher template whose MCP namespace prefix matches the blocker's
// namespace, or null for an unknown backend. The longest matching prefix wins.
function watcherTemplate(mcp) {
  let best = null;
  for (const entry of BLOCK_WATCH_PREFIXES) {
    if (!entry.template) continue;
    if (mcp !== entry.prefix && !mcp.startsWith(entry.prefix + "-") && !mcp.startsWith(entry.prefix + "_")) continue;
    if (!best || entry.prefix.length > best.prefix.length) best = entry;
  }
  return best ? best.template : null;
}

// The code of one central watcher: the backend template with its static MCP
// adapter bound. The blocked items travel in the automation args, so the code
// itself never changes while the blocked set does.
function watcherCode(mcp) {
  const template = watcherTemplate(mcp);
  if (!template) throw new Error("block watcher template missing for MCP server " + mcp);
  const code = template.replace("__MCP__", JSON.stringify(mcp));
  if (code.includes("__MCP__")) {
    throw new Error("block watcher template placeholders were not replaced");
  }
  return code;
}

// One blocked record as a watcher item: the blockers plus the session and the
// block instant closures are compared against. Throws when the record cannot
// be watched by a backend template.
function watcherItem(sessionID, record) {
  if (!Array.isArray(record.blockers) || record.blockers.length === 0) {
    throw new Error("blocked record has no blockers");
  }
  const mcp = record.blockers[0].mcp;
  if (!record.blockers.every((blocker) => blocker.mcp === mcp)) {
    throw new Error("blocked record mixes MCP servers");
  }
  if (!watcherTemplate(mcp)) throw new Error("block watcher template missing for MCP server " + mcp);
  return {
    mcp,
    item: {
      sessionID,
      blockedAt: Number.isFinite(record.blockedAtMs) ? record.blockedAtMs : 0,
      blockers: record.blockers.map((blocker) => ({
        path: blocker.path,
        type: blocker.type,
        number: blocker.number
      }))
    }
  };
}

// The reference text of a blocked record for the wake prompt.
function blockerRefs(record) {
  return record.blockers.map((blocker) =>
    blocker.mcp + ":" + blocker.path + "#" + blocker.type + "/" + blocker.number).join(", ");
}

// The central watcher automation of one MCP server. It is anchored to the
// system session, which supplies the permanently loaded automation location
// the code action runs in.
function desiredWatcher(mcp, items) {
  return {
    name: blockWatcherName(mcp),
    sessionID: SYSTEM_SESSION,
    trigger: { type: "every", every: BLOCK_WATCH_INTERVAL },
    expires: BLOCK_WATCH_EXPIRES,
    action: { type: "code", code: watcherCode(mcp), args: { items } }
  };
}

function watcherMatches(entry, desired) {
  return Boolean(entry && entry.name === desired.name && entry.sessionID === desired.sessionID &&
    entry.status === "active" &&
    entry.trigger && entry.trigger.type === "every" && entry.trigger.every === desired.trigger.every &&
    entry.action && entry.action.type === "code" && entry.action.code === desired.action.code &&
    JSON.stringify(entry.action.args || null) === JSON.stringify(desired.action.args));
}

// Converge the central block-watch automations against the recovery ledger and
// deliver the wakes a watcher reported. A watcher never wakes a session by
// itself: it records resolved sessions in its state and the dispatcher sends
// the wake prompt, so resuming a session stays an explicit dispatcher action.
// Legacy per-session `block-watch-<sessionID>` automations match no desired
// name and are removed on the first pass.
function reconcileBlockWatchers(skip, inventory) {
  let records;
  try {
    records = loadRecoveryRecords().records;
  } catch (err) {
    log("block watcher reconciliation skipped: " + sanitize(err && err.message ? err.message : err));
    return;
  }
  let activeNow;
  try {
    activeNow = activeSessions();
  } catch (err) {
    reportFailure("reconcile block watcher", err, "active sessions");
    return;
  }
  let automations;
  try {
    automations = data(api("get", "/api/experimental/automation"), "automations", true);
  } catch (err) {
    reportFailure("reconcile block watcher", err, "list automations");
    return;
  }
  const known = new Set();
  const canCheckInventory = Boolean(inventory && inventory.ok === true && Array.isArray(inventory.sessions));
  if (canCheckInventory) for (const session of inventory.sessions) if (session && session.id) known.add(session.id);
  const save = () => { if (!DRY) writeLedgerAtomic(RECOVERY_LEDGER, { sessions: records }); };

  // Resolutions reported by the watchers' state, keyed by session.
  const resolvedBySession = new Map();
  for (const entry of automations) {
    if (!entry || typeof entry.name !== "string" || entry.name.indexOf(BLOCK_WATCH_PREFIX) !== 0) continue;
    const resolved = entry.state && typeof entry.state === "object" && !Array.isArray(entry.state)
      ? entry.state.resolved
      : undefined;
    if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) continue;
    for (const [sessionID, blockedAt] of Object.entries(resolved)) {
      if (!resolvedBySession.has(sessionID)) resolvedBySession.set(sessionID, blockedAt);
    }
  }

  // Deliver one wake per blocked record whose watcher reported it resolved.
  let woke = false;
  for (const [sessionID, record] of Object.entries(records)) {
    if (!record || record.status !== "blocked") continue;
    if (!OWNED_SESSION_PATTERN.test(sessionID)) continue;
    if (record.wakeMessageId) continue;
    if (!Array.isArray(record.blockers) || record.blockers.length === 0) continue;
    if (skip.has(sessionID)) continue;
    if (Object.prototype.hasOwnProperty.call(activeNow, sessionID)) continue;
    if (canCheckInventory && !known.has(sessionID)) continue;
    let built;
    try {
      built = watcherItem(sessionID, record);
    } catch (err) {
      reportFailure("wake blocked session", err, sessionID);
      continue;
    }
    if (resolvedBySession.get(sessionID) !== built.item.blockedAt) continue;
    const id = promptID(sessionID, "unblock:" + built.item.blockedAt, 0);
    try {
      const accepted = data(api("post", "/api/session/" + sessionID + "/prompt", {
        id,
        text: fillPlaceholders(WAKE_PROMPT, { refs: blockerRefs(record) }),
        metadata: { blockWatch: true },
        resume: true
      }), "wake prompt", false);
      if (accepted.id !== id) throw new Error("unexpected wake prompt ID");
      record.wakeMessageId = id;
      // The wake prompt changes the session: make the next recovery pass
      // inspect it regardless of the previously observed revision.
      delete record.observedUpdated;
      woke = true;
      save();
      log("woke " + sessionID + " after " + blockerRefs(record));
    } catch (err) {
      reportFailure("wake " + sessionID, err, blockerRefs(record));
    }
  }
  // Desired watcher items: every blocked, not-yet-woken record with a known
  // session. Active sessions stay in the items (their wake is deferred above)
  // so the automation is not churned while they run; `skip` sessions received
  // new work or were removed and are dropped.
  const itemsByMcp = new Map();
  for (const [sessionID, record] of Object.entries(records)) {
    if (!OWNED_SESSION_PATTERN.test(sessionID)) continue;
    if (!record || record.status !== "blocked") continue;
    if (record.wakeMessageId) continue;
    if (!Array.isArray(record.blockers) || record.blockers.length === 0) continue;
    if (skip.has(sessionID)) continue;
    if (canCheckInventory && !known.has(sessionID)) continue;
    let built;
    try {
      built = watcherItem(sessionID, record);
    } catch (err) {
      reportFailure("build block watcher", err, sessionID);
      continue;
    }
    if (!itemsByMcp.has(built.mcp)) itemsByMcp.set(built.mcp, []);
    itemsByMcp.get(built.mcp).push(built.item);
  }
  const desiredByName = new Map();
  for (const [mcp, items] of itemsByMcp) {
    // Deterministic order keeps the args equal across passes.
    items.sort((left, right) =>
      left.sessionID < right.sessionID ? -1 : left.sessionID > right.sessionID ? 1 : 0);
    desiredByName.set(blockWatcherName(mcp), desiredWatcher(mcp, items));
  }

  const candidates = automations.filter((entry) =>
    entry && typeof entry.id === "string" && entry.id &&
    typeof entry.name === "string" && entry.name.indexOf(BLOCK_WATCH_PREFIX) === 0);
  const byName = new Map();
  for (const entry of candidates) {
    if (!byName.has(entry.name)) byName.set(entry.name, []);
    byName.get(entry.name).push(entry);
  }
  const names = new Set([...byName.keys(), ...desiredByName.keys()]);
  for (const name of names) {
    const existing = byName.get(name) || [];
    const desired = desiredByName.get(name);
    try {
      if (!desired) {
        for (const entry of existing) {
          api("delete", "/api/experimental/automation/" + encodeURIComponent(entry.id));
          log("deleted block watcher " + entry.id + " " + name);
        }
        continue;
      }
      let kept = false;
      for (const entry of existing) {
        if (!kept && watcherMatches(entry, desired)) {
          kept = true;
          continue;
        }
        api("delete", "/api/experimental/automation/" + encodeURIComponent(entry.id));
        log("deleted block watcher " + entry.id + " " + name);
      }
      if (!kept) {
        api("post", "/api/experimental/automation", desired);
        log("created block watcher " + desired.name);
      }
    } catch (err) {
      reportFailure("reconcile block watcher", err, name);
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
        const removalReason = removeWorktree(repo, legacy);
        if (removalReason) {
          throw new Error("legacy worktree is not safe to remove (" + removalReason + "); deferring: " + legacy);
        }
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
  resetRecoveryRecord(sessionID);
  return true;
}

// A delivered assignment supersedes the recovery record of the previous task.
// The record is dropped so the next recovery pass gives the new assignment a
// fresh budget and never skips the session under the previous task's settled
// watermark.
function resetRecoveryRecord(sessionID) {
  let ledger;
  try {
    ledger = readLedger(RECOVERY_LEDGER);
  } catch {
    // A corrupt ledger is reported by recovery; never overwrite it here.
    return;
  }
  const records = ledger.sessions;
  if (!records || typeof records !== "object" || Array.isArray(records)) return;
  if (!Object.prototype.hasOwnProperty.call(records, sessionID)) return;
  delete records[sessionID];
  if (DRY) return;
  try {
    writeLedgerAtomic(RECOVERY_LEDGER, { sessions: records });
  } catch (err) {
    reportFailure("reset recovery record", err, sessionID);
  }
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

// A blocked session is woken by a dispatcher-delivered prompt (metadata
// blockWatch) or, in ledgers from before the central watcher, by a synthetic
// message from a per-session block-watch automation (identified by the
// automation name prefix).
function isUnblockWake(message) {
  if (!message || typeof message.metadata !== "object" || !message.metadata) return false;
  if (message.metadata.blockWatch === true) return true;
  if (message.type !== "synthetic") return false;
  const metadata = message.metadata;
  if (metadata.source !== "automation") return false;
  const automation = metadata.automation;
  return Boolean(automation && typeof automation === "object" &&
    typeof automation.name === "string" && automation.name.indexOf(BLOCK_WATCH_PREFIX) === 0);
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

// Legacy blocker references from before the structured dispatcher result.
// They are accepted only when migrating an existing recovery ledger.
function validLegacyBlockerRef(ref) {
  return typeof ref === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/.test(ref);
}

// A machine blocker from the `dispatcher.blocked` JSON list.
function validBlocker(item) {
  return Boolean(item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.mcp === "string" && /^[A-Za-z0-9_.-]+$/.test(item.mcp) &&
    typeof item.path === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(item.path) &&
    typeof item.type === "string" && item.type.length > 0 && item.type.length <= 128 && !/[\s\u0000-\u001f]/.test(item.type) &&
    Number.isSafeInteger(item.number) && item.number > 0);
}

// Parse the only machine-readable result the dispatcher accepts. The root is
// `{ "dispatcher": { "status": "completed" } }` or
// `{ "dispatcher": { "status": "blocked", "blocked": [
//   { "mcp": ..., "path": ..., "type": ..., "number": ... } ] } }`.
function parseDispatcherResult(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { error: "the final reply is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "the dispatcher result must be a JSON object" };
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "dispatcher") {
    return { error: "the root object must contain only the dispatcher key" };
  }
  const body = parsed.dispatcher;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "dispatcher must be a JSON object" };
  }
  if (body.status === "completed") {
    if (Object.prototype.hasOwnProperty.call(body, "blocked")) {
      return { error: "a completed result must not include the blocked field" };
    }
    return { result: { status: "completed" } };
  }
  if (body.status !== "blocked") {
    return { error: "dispatcher.status must be \"completed\" or \"blocked\"" };
  }
  if (!Array.isArray(body.blocked) || body.blocked.length === 0) {
    return { error: "a blocked result requires a non-empty blocked list" };
  }
  if (body.blocked.length > MAX_BLOCKERS) {
    return { error: "the blocked list exceeds " + MAX_BLOCKERS + " items" };
  }
  const blockers = [];
  const seen = new Set();
  for (let index = 0; index < body.blocked.length; index += 1) {
    const raw = body.blocked[index];
    const fail = (message) => ({ error: "blocked[" + index + "]." + message });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "blocked[" + index + "] must be an object" };
    for (const field of ["mcp", "path", "type", "number"]) {
      if (!Object.prototype.hasOwnProperty.call(raw, field)) return fail(field + " is required");
    }
    if (!validBlocker(raw)) {
      if (typeof raw.mcp !== "string" || !/^[A-Za-z0-9_.-]+$/.test(raw.mcp)) return fail("mcp must be an MCP server name");
      if (!watcherTemplate(raw.mcp)) return fail("mcp is not a configured MCP server");
      if (typeof raw.path !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.path)) return fail("path must be owner/repo");
      if (typeof raw.type !== "string" || raw.type.length === 0 || raw.type.length > 128 || /[\s\u0000-\u001f]/.test(raw.type)) return fail("type must be a non-empty token");
      if (!Number.isSafeInteger(raw.number) || raw.number < 1) return fail("number must be a positive integer");
    }
    if (!watcherTemplate(raw.mcp)) return fail("mcp is not a configured MCP server");
    const key = [raw.mcp, raw.path, raw.type, raw.number].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    blockers.push({ mcp: raw.mcp, path: raw.path, type: raw.type, number: raw.number });
  }
  return { result: { status: "blocked", blockers } };
}

// The newest assistant reply must carry the dispatcher JSON result. No other
// completion or block marker is accepted, and no evidence beyond the structured
// result is verified by the dispatcher.
function finalResult(messages, task, wake) {
  const assistantIndex = messages.findIndex((m) => m && m.type === "assistant");
  const taskIndex = messages.indexOf(task);
  if (assistantIndex === -1 || assistantIndex >= taskIndex) {
    return { error: "no assistant reply for this assignment" };
  }
  if (messages.slice(0, assistantIndex).some((m) => m.type === "user" && !isUnblockWake(m))) {
    return { error: "no assistant reply after the latest prompt" };
  }
  if (wake && assistantIndex > messages.indexOf(wake)) {
    return { error: "no assistant reply after the unblock prompt" };
  }
  const assistant = messages[assistantIndex];
  if (!Array.isArray(assistant.content)) return { error: "the assistant reply has no content" };
  if (assistant.content.some((part) => part && part.type === "tool")) {
    return { error: "the final assistant reply contains tool output" };
  }
  const text = assistant.content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text || "")
    .join("")
    .trim();
  if (!text) return { error: "the final assistant reply is empty" };
  const parsed = parseDispatcherResult(text);
  if (parsed.error) return { error: parsed.error, assistantId: assistant.id };
  return {
    result: parsed.result,
    assistantId: assistant.id,
    completedAt: Number.isFinite(assistant.time?.completed) ? assistant.time.completed : Date.now()
  };
}

// The text of an assistant message, independent of tool parts.
function assistantText(assistant) {
  if (!assistant || !Array.isArray(assistant.content)) return "";
  return assistant.content.filter(p => p.type === "text").map(p => p.text || "").join("").trim();
}

// Replace {name} placeholders of a dispatcher text template. Unknown placeholders
// stay visible instead of being silently dropped.
function fillPlaceholders(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match);
}

// The facts a recovery prompt names: the last reply and why the previous
// attempt was not a valid dispatcher result.
function recoveryEvidence(session, messages, task, resultError) {
  const reply = assistantText(messages.find(m => m.type === "assistant"));
  const lines = [
    "- Execution outcome: " + (session.outcome || "unknown"),
    "- Current time: " + new Date().toISOString(),
    "- Last assistant reply: " + (reply ? sanitize(reply).slice(0, 600) : "none")
  ];
  if (resultError) lines.push("- Result validation error: " + sanitize(resultError));
  if (task && typeof task.text === "string" && task.text) {
    lines.push("- Assignment mentions a pull request: " + (/pull request/i.test(task.text) ? "yes" : "no"));
  }
  return lines.join("\n");
}

function promptID(sessionID, taskID, attempt) {
  return "msg_" + crypto.createHash("sha256").update([sessionID, taskID, attempt].join("|")).digest("hex").slice(0, 26);
}

function loadRecoveryRecords() {
  const ledger = readLedger(RECOVERY_LEDGER);
  const records = ledger.sessions === undefined ? {} : ledger.sessions;
  if (!records || typeof records !== "object" || Array.isArray(records)) {
    throw new Error("ledger corrupt: sessions");
  }
  let migrated = false;
  for (const record of Object.values(records)) {
    if (!record || typeof record.taskId !== "string" || !Number.isSafeInteger(record.recoveryPrompts) ||
        record.recoveryPrompts < 0 || !["tracking", "blocked", "completed", "exhausted"].includes(record.status) ||
        (record.lastWake !== undefined && (typeof record.lastWake !== "string" || !record.lastWake)) ||
        (record.resultMessageId !== undefined && (typeof record.resultMessageId !== "string" || !record.resultMessageId)) ||
        (record.wakeMessageId !== undefined && (typeof record.wakeMessageId !== "string" || !record.wakeMessageId)) ||
        (record.observedUpdated !== undefined && (typeof record.observedUpdated !== "number" || !Number.isFinite(record.observedUpdated))) ||
        (record.blockedAtMs !== undefined && (typeof record.blockedAtMs !== "number" || !Number.isFinite(record.blockedAtMs)))) {
      throw new Error("ledger corrupt: recovery record");
    }
    if (record.status === "blocked" && (!Array.isArray(record.blockers) || record.blockers.length === 0)) {
      // A blocked state without a machine blocker list is not a valid
      // dispatcher state; drop legacy/empty data and nudge the assignment.
      delete record.blockers;
      delete record.blockedAtMs;
      delete record.resultMessageId;
      record.status = "tracking";
      migrated = true;
      continue;
    }
    if (record.blockers === undefined) continue;
    if (Array.isArray(record.blockers) && record.blockers.every(validBlocker)) continue;
    if (Array.isArray(record.blockers) && record.blockers.every(validLegacyBlockerRef)) {
      // Old blocked-by marker references cannot be watched by the new
      // dispatcher; drop them and nudge the assignment again.
      delete record.blockers;
      delete record.blockedAtMs;
      delete record.resultMessageId;
      if (record.status === "blocked") record.status = "tracking";
      migrated = true;
      continue;
    }
    throw new Error("ledger corrupt: recovery blockers");
  }
  return { records, migrated };
}

function recoverSessions(sessions, active, skip) {
  if (!/^\d+$/.test(MAX_RECOVERY_RAW) || !Number.isSafeInteger(Number(MAX_RECOVERY_RAW))) {
    throw new Error("invalid NUDGER_MAX_RECOVERY_PROMPTS: expected a nonnegative integer");
  }
  const max = Number(MAX_RECOVERY_RAW);
  const loaded = loadRecoveryRecords();
  const records = loaded.records;
  const save = () => { if (!DRY) writeLedgerAtomic(RECOVERY_LEDGER, { sessions: records }); };
  if (loaded.migrated) save();
  let actions = 0;

  for (const session of sessions) {
    if (actions >= MAX_ACTIONS) break;
    if (!session || typeof session.id !== "string") throw new Error("invalid session inventory");
    if (skip.has(session.id) || !owned(session) || Object.prototype.hasOwnProperty.call(active, session.id)) continue;
    // A settled assignment stays settled, and a blocked one stays waiting,
    // until the session changes: the inventory's time.updated is the cheap
    // signal (a listing read never boots a Location), so an unchanged session
    // costs no API call per pass - a pass otherwise rereads every historical
    // session forever.
    const settled = records[session.id];
    if (settled && (settled.status === "completed" || settled.status === "exhausted" || settled.status === "blocked") &&
        typeof settled.observedUpdated === "number" &&
        session.time && session.time.updated === settled.observedUpdated) {
      continue;
    }
    // A session can outlive its checkout. Reading it still works, but a prompt
    // is rejected (404) and retrying every pass only repeats the failure.
    const directory = session.location && session.location.directory;
    if (typeof directory !== "string" || !fs.existsSync(directory)) {
      log("session " + session.id + " checkout missing; skipping recovery");
      continue;
    }
    const endpoint = "/api/session/" + session.id;
    try {
      const current = data(api("get", endpoint), "session", false);
      if (!owned(current) || current.revert) continue;
      const inbox = data(api("get", endpoint + "/inbox"), "inbox", true);
      const messages = pages(endpoint + "/message?limit=100&order=desc", isTask);
      const task = messages.find(isTask);
      const taskIndex = task ? messages.indexOf(task) : messages.length;
      const wake = messages.slice(0, taskIndex).find(isUnblockWake) || null;
      // A newer non-recovery, non-wake user message is direct human
      // conversation, not a dispatched assignment: leave the session to the
      // human until the next assignment arrives.
      const newestUser = messages.find(m => m.type === "user" && !recoveryMessage(m) && !isUnblockWake(m));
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
      if (record.status === "completed" || record.status === "exhausted") {
        // Record the inspected session revision so later passes skip it until
        // the session changes; legacy records get the mark on their first read.
        const updated = current.time && current.time.updated;
        if (typeof updated === "number" && record.observedUpdated !== updated) {
          record.observedUpdated = updated;
          save();
        }
      }
      if (record.status === "completed") continue;
      if (record.status === "exhausted") {
        if (!DRY) {
          const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
            ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome || "unknown" })[key]);
          recoveryReports.reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        }
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(activeSessions(), session.id)) continue;
      const retryAfter = messages.find(m => m.type === "idle")?.error?.retryAfterMs;
      const idle = current.time?.idle || 0;
      if (Number.isFinite(retryAfter) && Date.now() < idle + retryAfter) continue;

      if (record.pendingPrompt && (messages.some(m => m.id === record.pendingPrompt) ||
          inbox.some(m => m.id === record.pendingPrompt))) {
        record.recoveryPrompts++;
        delete record.pendingPrompt;
        save();
      }

      if (inbox.length) {
        const head = inbox[0];
        if (record.nativeWake !== head.id) {
          if (head.delivery === "steer") {
            record.nativeWake = head.id;
            save();
            continue;
          }
          actions++;
          try {
            api("patch", endpoint + "/inbox/" + encodeURIComponent(head.id), { delivery: "steer" });
          } catch (err) {
            if (!/409|Conflict/.test(String(err && err.message ? err.message : err))) throw err;
          }
          record.nativeWake = head.id;
          save();
          continue;
        }
        recoveryReports.reportFailure("stuck inbox " + session.id + " " + head.id,
          "Pending input did not drain after native wake", session.title);
        continue;
      }

      const fresh = data(api("get", endpoint), "session", false);
      if (!owned(fresh) || fresh.revert || fresh.time?.busy !== current.time?.busy ||
          fresh.time?.idle !== current.time?.idle || fresh.time?.updated !== current.time?.updated ||
          fresh.outcome !== current.outcome) continue;
      if (DRY) { log("would investigate " + session.id); continue; }

      let resultError = null;
      if (task) {
        const outcome = finalResult(messages, task, wake);
        if (outcome.result) {
          const latestAssistant = messages.find(m => m.type === "assistant");
          const wakeNewer = Boolean(wake && latestAssistant && messages.indexOf(wake) < messages.indexOf(latestAssistant));
          if (record.status === "blocked" && outcome.result.status === "blocked" &&
              record.resultMessageId === outcome.assistantId && !wakeNewer) {
            const updated = fresh.time && fresh.time.updated;
            if (typeof updated === "number" && record.observedUpdated !== updated) {
              record.observedUpdated = updated;
              save();
            }
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(activeSessions(), session.id)) continue;
          if (outcome.result.status === "completed") {
            record.status = "completed";
            record.resultMessageId = outcome.assistantId;
            const updated = fresh.time && fresh.time.updated;
            if (typeof updated === "number") record.observedUpdated = updated;
            delete record.pendingPrompt;
            delete record.blockers;
            delete record.blockedAtMs;
            delete record.resultError;
            delete record.wakeMessageId;
            save();
            log("session reported completed: " + session.id);
            continue;
          }
          record.status = "blocked";
          record.blockers = outcome.result.blockers;
          record.blockedAtMs = outcome.completedAt;
          record.resultMessageId = outcome.assistantId;
          const updated = fresh.time && fresh.time.updated;
          if (typeof updated === "number") record.observedUpdated = updated;
          delete record.pendingPrompt;
          delete record.resultError;
          delete record.wakeMessageId;
          save();
          log("session reported blocked: " + session.id);
          continue;
        }
        const latestAssistant = messages.find(m => m.type === "assistant");
        const wakeNewer = Boolean(wake && latestAssistant && messages.indexOf(wake) < messages.indexOf(latestAssistant));
        if (record.status === "blocked" && latestAssistant && latestAssistant.id === record.resultMessageId &&
            !wakeNewer) {
          // An unchanged blocked result stays waiting until the session
          // changes; record the inspected revision for the skip above.
          const updated = fresh.time && fresh.time.updated;
          if (typeof updated === "number" && record.observedUpdated !== updated) {
            record.observedUpdated = updated;
            save();
          }
          continue;
        }
        resultError = outcome.error || "invalid dispatcher result";
      } else {
        resultError = "no assignment task message";
      }

      if (record.recoveryPrompts >= max && !record.pendingPrompt) {
        record.status = "exhausted";
        record.lastOutcome = current.outcome || "unfinished";
        const updated = fresh.time && fresh.time.updated;
        if (typeof updated === "number") record.observedUpdated = updated;
        save();
        const message = EXHAUSTED.replace(/\{(\w+)\}/g, (_, key) =>
          ({ session: session.id, task: taskId, attempts: record.recoveryPrompts, outcome: record.lastOutcome })[key]);
        recoveryReports.reportFailure("recovery exhausted " + session.id + " " + taskId, message, session.title);
        continue;
      }
      const id = record.pendingPrompt || promptID(session.id, taskId, record.recoveryPrompts + 1);
      record.pendingPrompt = id;
      record.resultError = sanitize(resultError);
      save();
      actions++;
      const accepted = data(api("post", endpoint + "/prompt", {
        id,
        text: fillPlaceholders(NUDGE, {
          evidence: recoveryEvidence(current, messages, task, resultError)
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
  reconcileBlockWatchers(skip, inventory);
  recordPassMetrics(ack);
  // The machine protocol is published last, after the delivery ledger is
  // durable: a lost acknowledgement only delays a prune, while the next pass
  // or a lock-busy republish publishes the same entries again from the
  // ledger. console.log is the automation's stdout; everything else goes to
  // the journal or stderr.
  if (ack) console.log(ack);
}

// Persist the pass timing and the last published acknowledgement at the
// ledger root. A missing ledger stays missing (nothing has been acknowledged
// yet); a corrupt or unreadable one is never replaced, since keeping it is
// what protects the delivered stamps.
function recordPassMetrics(ack) {
  if (!fs.existsSync(LEDGER)) return;
  let ledger;
  try {
    ledger = readLedger(LEDGER);
  } catch (err) {
    return;
  }
  const metrics = {
    lastPassStartedAt: PASS_STARTED_AT,
    lastPassDurationMs: Math.max(0, Date.now() - PASS_STARTED_AT)
  };
  if (typeof ack === "string" && ack) metrics.lastAck = ack;
  try {
    writeLedgerAtomic(LEDGER, { ...ledger, ...metrics });
  } catch (err) {
    reportFailure("write dispatcher pass metrics", err);
  }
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
  if (queue.changed) writeLedgerAtomic(LEDGER, { ...ledger, ...queue.toLedger() });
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
        (record.pollerOk === false ? " lastPass=failed" : record.pollerStopped ? " lastPass=stopped" : record.pollerIncomplete ? " lastPass=incomplete" : "") +
        (record.pollerIncomplete ? " deferred=\"" + record.pollerIncomplete + "\"" : "")
    );
  }
}

main();
