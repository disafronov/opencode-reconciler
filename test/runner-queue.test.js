// Tests for the runner queue handling.
//
// The payload in dispatch/runner.automation.json is the deployed artifact, so
// the tests run its exact shell command against a test double of the
// `opencode` CLI and a temporary state directory. No server, network or real
// home directory is touched.
"use strict";

const assert = require("node:assert/strict");
const { spawnSync, spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const PAYLOAD = JSON.parse(fs.readFileSync(path.join(ROOT, "dispatch", "runner.automation.json"), "utf8"));
const { isolate } = require("./helpers");

// Minimal stand-in for the opencode CLI: it answers the endpoints the runner
// uses from a JSON fixture and records every call in a JSON-lines file.
const FAKE_CLI = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
const method = args[3];
const endpoint = args[4];
const dataIndex = args.indexOf("--data");
const payload = dataIndex === -1 ? null : JSON.parse(args[dataIndex + 1]);
const fixture = JSON.parse(fs.readFileSync(process.env.FAKE_OPENCODE_FIXTURE, "utf8"));
fs.appendFileSync(process.env.FAKE_OPENCODE_CALLS, JSON.stringify({ method, endpoint, payload }) + "\\n");
const route = (fixture.routes || {})[method + " " + endpoint];
if (route && route.error) {
  process.stderr.write(route.error + "\\n");
  process.exit(1);
}
let response;
if (route) response = route.data;
else if (method === "get" && endpoint === "/api/experimental/automation") response = fixture.automations || [];
else if (method === "get" && endpoint === "/api/session/active") response = fixture.active || {};
else if (method === "get" && (endpoint === "/api/session" || endpoint.indexOf("/api/session?") === 0)) response = fixture.sessions || [];
else if (method === "get" && endpoint === "/api/model/default") response = fixture.model || null;
else if (method === "get" && endpoint.startsWith("/api/session/")) {
  const id = endpoint.split("/").pop();
  response = (fixture.sessions || []).find(s => s.id === id);
  if (!response) { process.stderr.write("HTTP 404 Not Found\\n"); process.exit(1); }
}
else if (method === "post" && endpoint === "/api/session") response = { id: payload.id, location: payload.location };
else if (method === "post" && /^\\/api\\/session\\/[^/]+\\/move$/.test(endpoint)) {
  const id = endpoint.split("/")[3];
  const target = (fixture.sessions || []).find(s => s.id === id);
  if (!target) { process.stderr.write("HTTP 404 Not Found\\n"); process.exit(1); }
  target.location = { directory: payload.directory };
  fs.writeFileSync(process.env.FAKE_OPENCODE_FIXTURE, JSON.stringify(fixture));
  response = {};
}
else if (method === "post" && endpoint.indexOf("/api/session/") === 0 && endpoint.endsWith("/prompt")) {
  if (fixture.failPrompt) {
    process.stderr.write("prompt failed\\n");
    process.exit(1);
  }
  response = {};
}
process.stdout.write(JSON.stringify({ data: response, cursor: { previous: null, next: null } }));
`;

// Preload that fails the atomic ledger commit after the prompt was accepted,
// which is exactly the crash window the runner documents. Injected instead of
// hoping for a permission error: the failure must be deterministic.
const LEDGER_FAULT = `"use strict";
const fs = require("node:fs");
const renameSync = fs.renameSync;
fs.renameSync = function (from, to) {
  if (String(to).endsWith("/runner.json")) throw new Error("injected ledger commit failure");
  return renameSync.apply(this, arguments);
};
`;

const KEY = "disafronov/opencode-worker#28";
const LEDGER_KEY = "poller-github|" + KEY;
const STAMP = "2026-12-14T08:00:00.000Z";

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-test-"));
  const box = {
    dir,
    state: path.join(dir, "state"),
    bin: path.join(dir, "bin"),
    // The item directory is a subdirectory of the workspace, like in the
    // deployment (/srv/<host>/<owner>/<repo>).
    work: path.join(dir, "srv", "github.com", "acme", "demo"),
    workspace: path.join(dir, "srv"),
    worktrees: path.join(dir, "worktrees"),
    ledger: path.join(dir, "state", "runner.json"),
    calls: path.join(dir, "calls.jsonl"),
    fixture: path.join(dir, "fixture.json"),
    runnerLock: "runner-queue-" + path.basename(dir) + "-runner",
    worktreeLock: "runner-queue-" + path.basename(dir) + "-worktree"
  };
  for (const sub of [box.state, box.bin, box.workspace, box.worktrees]) fs.mkdirSync(sub);
  // Real Git repository and linked worktrees; only the OpenCode API is mocked.
  fs.mkdirSync(box.work, { recursive: true });
  fs.writeFileSync(path.join(box.work, "README.md"), "demo\n");
  const git = args => execFileSync("git", ["-C", box.work, ...args], { encoding: "utf8" });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Runner Test"]);
  git(["config", "user.email", "runner@example.test"]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fs.writeFileSync(path.join(box.bin, "opencode"), FAKE_CLI, { mode: 0o755 });
  return box;
}

// The deployment's operations console session; it is part of every real
// session inventory.
function systemSession() {
  return { id: "ses_system", title: "System (DO NOT TOUCH)", location: { directory: "/srv" }, time: { updated: 0 } };
}

// One queued activity, shaped like a poller pending entry. It is
// self-contained: its own stamp, event and dispatch intent.
function item(box, overrides) {
  return Object.assign({
    key: KEY,
    contractVersion: 2,
    ticketType: "issue",
    number: 28,
    stamp: STAMP,
    url: "https://github.com/disafronov/opencode-worker/issues/28",
    title: "opencode-worker#28: fix pending activity",
    repo: "disafronov/opencode-worker",
    kind: "issue assigned",
    author: "disafronov",
    event: { at: STAMP, author: "disafronov", source: "comment", id: 555 },
    dispatch: true,
    directory: box.work,
    text: "Follow-up: please also handle the failed delivery."
  }, overrides);
}

// Poller state with one pending item from the maintainer. `seen` deliberately
// describes a newer bot event in some tests: the runner must not use it.
function workerId(entry, poller = "poller-github") {
  const service = poller.replace(/^poller-/, "").replace(/[^A-Za-z0-9]+/g, "_");
  const repo = entry.repo.replace(/[^A-Za-z0-9]+/g, "_");
  const digest = crypto.createHash("sha1").update([poller,entry.repo,entry.ticketType,entry.number].join("|")).digest("hex").slice(0,8);
  return ("ses_" + service + "_" + repo + "_" + entry.ticketType + "_" + entry.number + "_" + digest).toLowerCase();
}
// The source-scoped worktree path the runner derives for an item.
function sourceWorktree(box, entry) {
  const token = crypto.createHash("sha256").update(workerId(entry)).digest("hex").slice(0, 24);
  return path.join(box.worktrees, "dispatch-" + entry.ticketType + "-" + entry.number + "-" + token);
}
function fixture(box, overrides) {
  const entry = item(box);
  return Object.assign({
    automations: [{
      name: "poller-github",
      state: {
        seen: { [entry.key]: { u: "2026-12-14T08:30:00.000Z", c: 2, e: "2026-12-14T08:30:00.000Z|disafronov-bot" } },
        pending: [entry]
      }
    }],
    active: {},
    // The real deployment always has the system session; its absence is a
    // failed-closed cleanup, not the normal case.
    sessions: [systemSession()],
    model: { id: "test-model", providerID: "test" }
  }, overrides);
}

// Run one runner pass. `options.ledger` seeds the ledger (an object or a raw
// string); without it, whatever the previous pass left on disk is reused, like
// a real restart. `options.env` adds environment variables (fault injection).
function run(box, payload, options) {
  const opts = options || {};
  if (opts.ledger !== undefined) {
    fs.writeFileSync(box.ledger, typeof opts.ledger === "string" ? opts.ledger : JSON.stringify(opts.ledger));
  }
  fs.writeFileSync(box.fixture, JSON.stringify(payload));
  fs.writeFileSync(box.calls, "");
  const result = spawnSync("bash", ["-c", isolate(PAYLOAD.action.command, box)], {
    encoding: "utf8",
    env: Object.assign({}, process.env, {
      PATH: box.bin + ":" + process.env.PATH,
      FAKE_OPENCODE_FIXTURE: box.fixture,
      FAKE_OPENCODE_CALLS: box.calls,
      DISPATCH_STATE_DIR: box.state,
      WORKTREE_LOCK_NAME: "runner-queue-test-" + path.basename(box.dir) + "-worktree",
      OPENCODE_SERVER: "http://runner.test"
    }, opts.env || {})
  });
  const calls = fs.readFileSync(box.calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const hasLedger = fs.existsSync(box.ledger) && fs.statSync(box.ledger).isFile();
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls,
    ledgerText: hasLedger ? fs.readFileSync(box.ledger, "utf8") : null
  };
}

function posts(result) {
  return result.calls.filter((call) => call.method === "post");
}

function prompts(result) {
  return result.calls.filter((call) => call.method === "post" && call.endpoint.endsWith("/prompt"));
}

// Work calls only: the failure report to the system session is not work.
function workPosts(result) {
  return posts(result).filter((call) => call.endpoint.indexOf("/api/session/ses_system/") === -1);
}

function workPrompts(result) {
  return prompts(result).filter((call) => call.endpoint.indexOf("/api/session/ses_system/") === -1);
}

test("a pending entry is delivered even when seen describes a newer bot event", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);

  // The poller preserved the human entry while seen moved on to a bot event.
  // Consulting seen here would silently acknowledge undelivered human work.
  const result = run(box, fixture(box));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(workPrompts(result).length, 1, "the queued human activity is delivered");
  assert.ok(workPrompts(result)[0].payload.text.startsWith(entry.text + "\n\nExecution contract:"));
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("a follow-up during active work stays pending until a worker receives it", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const oldStamp = "2026-12-14T07:00:00.000Z";
  const ledger = { processed: { [LEDGER_KEY]: oldStamp } };

  // An active session owns the item. Its update time proves nothing, so both
  // a stale and a fresh timestamp must leave the follow-up pending.
  for (const updated of [0, Date.now()]) {
    const busy = fixture(box, {
      active: { [workerId(entry)]: true },
      sessions: [systemSession(), { id: workerId(entry), title: entry.title, location: {directory:box.work}, time: { updated } }]
    });
    const result = run(box, busy, { ledger });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(workPosts(result).length, 0, "no second session while the worker is active");
    assert.match(result.stdout, /pending/);
    assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], oldStamp, "the follow-up is not acknowledged");
  }

  // The worker finished: the preserved follow-up is delivered now.
  const next = run(box, fixture(box));
  const created = posts(next).filter((call) => call.endpoint === "/api/session");
  assert.equal(created.length, 1);
  assert.ok(prompts(next)[0].payload.text.startsWith(entry.text + "\n\nExecution contract:"));
  assert.equal(JSON.parse(next.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("a failed delivery is retried and never acknowledged", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);

  const failed = run(box, fixture(box, { failPrompt: true }));
  assert.equal(posts(failed).filter((call) => call.endpoint === "/api/session").length, 1);
  assert.match(failed.stdout, /failed/);
  assert.equal(failed.ledgerText, null, "nothing was delivered, so nothing is acknowledged");

  // The next pass delivers the same activity.
  const retried = run(box, fixture(box));
  assert.ok(prompts(retried)[0].payload.text.startsWith(entry.text + "\n\nExecution contract:"));
  assert.equal(JSON.parse(retried.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("an acknowledgement-only pass persists the ledger atomically", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { dispatch: false });

  // An explicit no-dispatch entry is acknowledged without a session.
  const result = run(box, fixture(box, { automations: [{ name: "poller-github", state: { pending: [entry] } }] }));
  assert.equal(workPosts(result).length, 0);
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
  // The atomic publish leaves only the ledger, never a temporary file.
  assert.deepEqual(fs.readdirSync(box.state).sort(), ["runner.json"]);
});

test("a restart keeps delivered stamps from re-waking an item", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  // A previous process already delivered this stamp.
  const ledger = { processed: { [LEDGER_KEY]: entry.stamp } };

  const result = run(box, fixture(box), { ledger });
  assert.equal(workPosts(result).length, 0);
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("a corrupt ledger stops the pass instead of being overwritten", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const corrupt = "{ this is not json";

  const result = run(box, fixture(box), { ledger: corrupt });
  assert.equal(workPosts(result).length, 0, "no work starts without known delivered stamps");
  assert.equal(result.ledgerText, corrupt, "the corrupt ledger is preserved for recovery");
  assert.match(result.stdout, /ledger corrupt/);
});

test("an unreadable ledger is not treated as a missing one", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  fs.mkdirSync(box.ledger);

  const result = run(box, fixture(box));
  assert.equal(workPosts(result).length, 0);
  assert.match(result.stdout, /ledger unreadable/);
});

// A ledger that parses but has the wrong shape is as dangerous as an
// unparsable one: replacing it would forget the delivered stamps.
for (const [name, raw] of [
  ["null", "null"],
  ["an array", "[]"],
  ["a non-object processed map", '{"processed": []}'],
  ["a non-string processed value", '{"processed": {"poller-github|' + KEY + '": 7}}']
]) {
  test("a ledger with " + name + " stops the pass", (t) => {
    const box = sandbox();
    t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));

    const result = run(box, fixture(box), { ledger: raw });
    assert.equal(workPosts(result).length, 0, "no work starts with an invalid ledger");
    assert.equal(result.ledgerText, raw, "the invalid ledger is preserved for recovery");
    assert.match(result.stdout, /ledger corrupt/);
  });
}

test("a crash between the accepted prompt and the ledger commit re-delivers", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const fault = path.join(box.dir, "ledger-fault.js");
  fs.writeFileSync(fault, LEDGER_FAULT);

  // The prompt is accepted, then the ledger commit fails: the pass exits
  // non-zero and the delivered stamp is not recorded.
  const crashed = run(box, fixture(box), { env: { NODE_OPTIONS: "--require " + fault } });
  assert.notEqual(crashed.status, 0, "the failed commit is not swallowed");
  // The item prompt plus the error report to the console session.
  const workPromptCalls = prompts(crashed).filter((call) => call.endpoint.indexOf("ses_system") === -1);
  assert.equal(workPromptCalls.length, 1, "the prompt was already accepted");
  assert.equal(prompts(crashed).length, 2, "the error is reported to the console");
  assert.equal(crashed.ledgerText, null, "nothing was committed");
  // The report ledger for the console is expected; no ledger temp file is.
  assert.deepEqual(fs.readdirSync(box.state).filter((name) => name !== "runner-reports.json"), [], "no temporary ledger is left behind");

  // Delivery is at-least-once: the next pass sends the same activity again.
  const retried = run(box, fixture(box));
  assert.equal(prompts(retried).length, 1, "the activity is re-delivered");
  assert.ok(prompts(retried)[0].payload.text.startsWith(entry.text + "\n\nExecution contract:"));
  assert.equal(JSON.parse(retried.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("a stale finished ticket session is removed, a recent one is kept", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const stale = {
    id: "ses_github_acme_demo_issue_7_abc12345",
    title: "acme/demo#7: old work",
    location: { directory: path.join(box.dir, "gone") },
    time: { updated: Date.now() - 8 * 24 * 60 * 60 * 1000 }
  };
  const fresh = {
    id: "ses_github_acme_demo_issue_8_def67890",
    title: "acme/demo#8: recent work",
    location: { directory: path.join(box.dir, "fresh") },
    time: { updated: Date.now() }
  };
  const result = run(box, fixture(box, { sessions: [systemSession(), stale, fresh] }));
  const deletes = result.calls.filter((call) => call.method === "delete").map((call) => call.endpoint);
  assert.deepEqual(deletes, ["/api/session/" + stale.id]);
});


test("runner moves an inactive session from the shared checkout into a dedicated worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const result = run(box, fixture(box,{sessions:[systemSession(),{id:workerId(entry),title:entry.title,location:{directory:box.work},time:{updated:Date.now()}}]}));
  assert.equal(result.status, 0, result.stderr);
  const moves = posts(result).filter((call) => call.endpoint.endsWith("/move"));
  assert.equal(moves.length, 1, "the inactive session is relocated");
  assert.ok(moves[0].payload.directory.startsWith(box.worktrees + "/dispatch-issue-28-"));
  assert.equal(workPrompts(result).length, 1, "the recovered session receives its work");
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("runner never moves an active session out of the shared checkout", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const id = workerId(entry);
  const result = run(box, fixture(box,{
    active: { [id]: true },
    sessions: [systemSession(), { id, title: entry.title, location: { directory: box.work }, time: { updated: Date.now() } }]
  }));
  assert.equal(posts(result).filter((call) => call.endpoint.endsWith("/move")).length, 0);
  assert.equal(workPrompts(result).length, 0);
  assert.equal(result.ledgerText, null);
});

test("runner adopts an orphan legacy worktree that holds unfinished work", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, "disafronov-opencode-worker-issue28");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  fs.writeFileSync(path.join(legacy, "unfinished.txt"), "wip\n");
  const result = run(box, fixture(box));
  assert.equal(result.status, 0, result.stderr);
  const creates = posts(result).filter((call) => call.endpoint === "/api/session");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.location.directory, legacy, "the session continues in the legacy worktree");
  assert.equal(workPrompts(result).length, 1);
  assert.ok(fs.existsSync(path.join(legacy, "unfinished.txt")), "unfinished work is preserved");
});

test("runner removes only a clean, fully pushed orphan legacy worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, "disafronov-opencode-worker-issue28");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  const result = run(box, fixture(box));
  assert.equal(result.status, 0, result.stderr);
  const creates = posts(result).filter((call) => call.endpoint === "/api/session");
  assert.equal(creates.length, 1);
  assert.ok(creates[0].payload.location.directory.startsWith(box.worktrees + "/dispatch-issue-28-"));
  assert.equal(fs.existsSync(legacy), false, "the clean, pushed legacy worktree is gone");
});

test("runner defers a legacy worktree with live processes even when it is dirty", async (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, "disafronov-opencode-worker-issue28");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  fs.writeFileSync(path.join(legacy, "unfinished.txt"), "wip\n");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: legacy, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  for (let i = 0; i < 100 && !(child.pid && fs.existsSync("/proc/" + child.pid)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const result = run(box, fixture(box));
  assert.equal(posts(result).filter((call) => call.endpoint === "/api/session").length, 0, "no session starts there");
  assert.equal(workPrompts(result).length, 0);
  assert.equal(result.ledgerText, null);
  assert.match(result.stdout, /live processes/);
});

test("runner defers a legacy worktree whose safety cannot be read", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, "disafronov-opencode-worker-issue28");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  // Make the unpushed-commit check fail for this worktree only.
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(box.bin, "git");
  fs.writeFileSync(wrapper,
    "#!/bin/sh\ncase \"$*\" in\n  *\"-C " + legacy + " rev-list --count HEAD --not --remotes\"*) echo \"history unavailable\" >&2; exit 1;;\nesac\nexec " +
    JSON.stringify(realGit) + " \"$@\"\n",
    { mode: 0o755 });
  const result = run(box, fixture(box));
  assert.equal(posts(result).filter((call) => call.endpoint === "/api/session").length, 0, "no session starts there");
  assert.equal(workPrompts(result).length, 0);
  assert.equal(result.ledgerText, null);
  assert.match(result.stdout, /not safe to adopt \(history unreadable\)/);
});

test("runner defers an existing source-scoped orphan worktree with a live process", async (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const worktree = sourceWorktree(box, entry);
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", path.basename(worktree), worktree, "origin/main"]);
  fs.writeFileSync(path.join(worktree, "unfinished.txt"), "wip\n");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: worktree, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  for (let i = 0; i < 100 && !(child.pid && fs.existsSync("/proc/" + child.pid)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const result = run(box, fixture(box));
  assert.equal(posts(result).filter((call) => call.endpoint === "/api/session").length, 0, "no session starts there");
  assert.equal(workPrompts(result).length, 0);
  assert.equal(result.ledgerText, null);
  assert.match(result.stdout, /live processes/);
  assert.ok(fs.existsSync(path.join(worktree, "unfinished.txt")), "the work is left intact");
});

test("runner reuses a safe existing source-scoped worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const worktree = sourceWorktree(box, entry);
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", path.basename(worktree), worktree, "origin/main"]);
  const result = run(box, fixture(box));
  const creates = posts(result).filter((call) => call.endpoint === "/api/session");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.location.directory, worktree, "the safe orphan is reused, not duplicated");
  assert.equal(workPrompts(result).length, 1);
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], STAMP);
});

test("runner never adopts a legacy worktree owned by another session", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, "disafronov-opencode-worker-issue28");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  const other = { id: "ses_other", title: "other", location: { directory: legacy }, time: { updated: Date.now() } };
  const result = run(box, fixture(box, { sessions: [systemSession(), other] }));
  assert.equal(workPrompts(result).length, 0);
  assert.equal(result.ledgerText, null);
  assert.ok(prompts(result).some((call) => /owned by another session/.test(call.payload.text)));
});

test("runner delivers to a verified existing legacy worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const directory = path.join(box.worktrees,"legacy");
  execFileSync("git",["-C",box.work,"worktree","add","-b","issue-28",directory,"origin/main"]);
  const result=run(box,fixture(box,{sessions:[systemSession(),{id:workerId(entry),title:entry.title,location:{directory},time:{updated:Date.now()}}]}));
  assert.equal(workPrompts(result).length,1);
  assert.equal(workPosts(result).filter(p=>p.endpoint==="/api/session").length,0);
  assert.ok(workPrompts(result)[0].payload.text.includes("Never emit [DISPATCH:COMPLETED] on your own."));
  assert.ok(workPrompts(result)[0].payload.text.includes("Only emit it when explicitly asked to do so"));
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY],entry.stamp);
});

test("runner cannot provision a worktree from a non-repository checkout", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  fs.rmSync(path.join(box.work,".git"),{recursive:true,force:true});
  const result=run(box,fixture(box));
  assert.equal(workPosts(result).length,0);
  assert.equal(result.ledgerText,null);
  assert.ok(prompts(result).some(p=>/nonempty project directory/.test(p.payload.text)));
});

test("runner waits for producer migration without acknowledging legacy queue entries", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry=item(box,{contractVersion:undefined});
  const result=run(box,fixture(box,{automations:[{name:"poller-github",state:{pending:[entry]}}]}));
  assert.equal(workPosts(result).length,0);
  assert.equal(result.ledgerText,null);
  assert.match(result.stdout,/waiting for producer queue contract v2/);
});

test("runner identifies sessions by source and item, not the display title", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry=item(box);
  const other=workerId(entry,"poller-gitlab");
  const result=run(box,fixture(box,{active:{[other]:true},sessions:[systemSession(),{id:other,title:entry.title,location:{directory:box.work},time:{updated:Date.now()}}]}));
  assert.equal(workPrompts(result).length,1);
  assert.equal(workPrompts(result)[0].endpoint,"/api/session/"+workerId(entry)+"/prompt");
});

test("runner keeps different sources' worktrees and prompts isolated", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry=item(box);
  const result=run(box,fixture(box,{automations:[
    {name:"poller-github",state:{pending:[entry]}},
    {name:"poller-gitlab",state:{pending:[{...entry,text:"GitLab task"}]}}
  ]}));
  const creates=workPosts(result).filter(p=>p.endpoint==="/api/session");
  assert.equal(creates.length,2);
  assert.notEqual(creates[0].payload.location.directory,creates[1].payload.location.directory);
  assert.equal(workPrompts(result).length,2);
  assert.match(workPrompts(result)[1].payload.text,/^GitLab task\n\nExecution contract:/);
  assert.doesNotMatch(workPrompts(result)[1].payload.text,/Closes #N|GitHub task instructions/);
});

// A queued activity of a controlled size. dispatch:false keeps the pass free
// of session work, so the test observes only the queue pressure report.
function pressureEntry(box, number, textLength) {
  return item(box, {
    key: "acme/demo#" + number,
    number,
    title: "pressure " + number,
    dispatch: false,
    text: "x".repeat(textLength)
  });
}

function queueBytes(entries) {
  return Buffer.byteLength(JSON.stringify(entries), "utf8");
}

// The budget that puts this queue at the given ratio.
function budgetFor(entries, ratio) {
  return Math.ceil(queueBytes(entries) / ratio);
}

function systemPrompts(result) {
  return prompts(result).filter((call) => call.endpoint.indexOf("/api/session/ses_system/") !== -1);
}

test("queue pressure at the warning level is reported to the system session", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const pending = [pressureEntry(box, 1, 700), pressureEntry(box, 2, 700)];
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending, queueBudget: budgetFor(pending, 0.85) } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const reports = systemPrompts(result);
  assert.equal(reports.length, 1, "one aggregate report");
  assert.match(reports[0].payload.text, /queue pressure \(warning\)/);
  assert.doesNotMatch(reports[0].payload.text, /critical/);
});

test("queue pressure at the critical level is reported as critical", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const pending = [pressureEntry(box, 1, 700), pressureEntry(box, 2, 700)];
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending, queueBudget: budgetFor(pending, 0.95) } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const reports = systemPrompts(result);
  assert.equal(reports.length, 1);
  assert.match(reports[0].payload.text, /queue pressure \(critical\)/);
});

test("a queue well below the warning level is not reported", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const pending = [pressureEntry(box, 1, 100)];
  const result = run(box, fixture(box, { automations: [{ name: "poller-github", state: { pending } }] }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(systemPrompts(result).length, 0);
});

test("the default admission budget is the poller's 20000 bytes", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  // Far past 90% of 20000 bytes without an explicit budget in the state.
  const pending = Array.from({ length: 25 }, (_, index) => pressureEntry(box, index + 1, 800));
  assert.ok(queueBytes(pending) > 18000, "the fixture is past the critical level");
  const result = run(box, fixture(box, { automations: [{ name: "poller-github", state: { pending } }] }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(systemPrompts(result).length, 1);
  assert.match(systemPrompts(result)[0].payload.text, /queue pressure \(critical\)/);
});

test("the same queue pressure is reported once, not every pass", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const pending = [pressureEntry(box, 1, 700), pressureEntry(box, 2, 700)];
  const payload = fixture(box, {
    automations: [{ name: "poller-github", state: { pending, queueBudget: budgetFor(pending, 0.85) } }]
  });
  assert.equal(systemPrompts(run(box, payload)).length, 1);
  assert.equal(systemPrompts(run(box, payload)).length, 0, "the delivered report is deduplicated");
});
