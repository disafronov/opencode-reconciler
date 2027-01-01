// Tests for the dispatcher queue handling.
//
// The payload in dist/dispatcher.automation.json is the deployed artifact, so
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
const PAYLOAD = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "dispatcher.automation.json"), "utf8"));
const { isolate } = require("./helpers");

// Minimal stand-in for the opencode CLI: it answers the endpoints the dispatcher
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
else if (method === "post" && /^\\/api\\/session\\/[^/]+\\/model$/.test(endpoint)) {
  const id = endpoint.split("/")[3];
  const target = (fixture.sessions || []).find(s => s.id === id);
  if (!target) { process.stderr.write("HTTP 404 Not Found\\n"); process.exit(1); }
  target.model = payload.model;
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
// which is exactly the crash window the dispatcher documents. Injected instead of
// hoping for a permission error: the failure must be deterministic.
const LEDGER_FAULT = `"use strict";
const fs = require("node:fs");
const renameSync = fs.renameSync;
fs.renameSync = function (from, to) {
  if (String(to).endsWith("/runner.json")) throw new Error("injected ledger commit failure");
  return renameSync.apply(this, arguments);
};
`;

const { BOT_LOGIN, MAINTAINER_LOGIN } = require("./identity.js");
const REPO = MAINTAINER_LOGIN + "/opencode-worker";
const KEY = REPO + "#28";
// The pre-source-scoped worktree name the dispatcher still recognizes.
const LEGACY_WORKTREE = MAINTAINER_LOGIN + "-opencode-worker-issue28";
const LEDGER_KEY = "poller-github|" + KEY;
const STAMP = "2026-12-14T08:00:00.000Z";

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatcher-test-"));
  const box = {
    dir,
    state: path.join(dir, "state"),
    bin: path.join(dir, "bin"),
    // The item directory is a subdirectory of the workspace, like in the
    // deployment (/srv/<host>/<owner>/<repo>).
    work: path.join(dir, "srv", "github.com", "acme", "demo"),
    workspace: path.join(dir, "srv"),
    automationLocation: path.join(dir, "automations"),
    worktrees: path.join(dir, "worktrees"),
    ledger: path.join(dir, "state", "runner.json"),
    calls: path.join(dir, "calls.jsonl"),
    fixture: path.join(dir, "fixture.json"),
    dispatcherLock: "dispatcher-queue-" + path.basename(dir) + "-dispatcher",
    worktreeLock: "dispatcher-queue-" + path.basename(dir) + "-worktree"
  };
  for (const sub of [box.state, box.bin, box.workspace, box.automationLocation, box.worktrees]) fs.mkdirSync(sub);
  // Real Git repository and linked worktrees; only the OpenCode API is mocked.
  fs.mkdirSync(box.work, { recursive: true });
  fs.writeFileSync(path.join(box.work, "README.md"), "demo\n");
  const git = args => execFileSync("git", ["-C", box.work, ...args], { encoding: "utf8" });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Dispatcher Test"]);
  git(["config", "user.email", "dispatcher@example.test"]);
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
    url: "https://github.com/" + REPO + "/issues/28",
    title: "opencode-worker#28: fix pending activity",
    repo: REPO,
    kind: "issue assigned",
    author: MAINTAINER_LOGIN,
    event: { at: STAMP, author: MAINTAINER_LOGIN, source: "comment", id: 555 },
    dispatch: true,
    directory: box.work,
    text: "Follow-up: please also handle the failed delivery."
  }, overrides);
}

// Poller state with one pending item from the maintainer. `seen` deliberately
// describes a newer bot event in some tests: the dispatcher must not use it.
function workerId(entry, poller = "poller-github") {
  const service = poller.replace(/^poller-/, "").replace(/[^A-Za-z0-9]+/g, "_");
  const repo = entry.repo.replace(/[^A-Za-z0-9]+/g, "_");
  const digest = crypto.createHash("sha1").update([poller,entry.repo,entry.ticketType,entry.number].join("|")).digest("hex").slice(0,8);
  return ("ses_" + service + "_" + repo + "_" + entry.ticketType + "_" + entry.number + "_" + digest).toLowerCase();
}
// The source-scoped worktree path the dispatcher derives for an item.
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
        seen: { [entry.key]: { u: "2026-12-14T08:30:00.000Z", c: 2, e: "2026-12-14T08:30:00.000Z|" + BOT_LOGIN } },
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

// Run one dispatcher pass. `options.ledger` seeds the ledger (an object or a raw
// string); without it, whatever the previous pass left on disk is reused, like
// a real restart. `options.env` adds environment variables (fault injection).
function run(box, payload, options) {
  const opts = options || {};
  if (opts.ledger !== undefined) {
    fs.writeFileSync(box.ledger, typeof opts.ledger === "string" ? opts.ledger : JSON.stringify(opts.ledger));
  }
  fs.writeFileSync(box.fixture, JSON.stringify(payload));
  fs.writeFileSync(box.calls, "");
  const result = spawnSync("bash", ["-c", isolate(opts.command || PAYLOAD.action.command, box)], {
    encoding: "utf8",
    env: Object.assign({}, process.env, {
      PATH: box.bin + ":" + process.env.PATH,
      FAKE_OPENCODE_FIXTURE: box.fixture,
      FAKE_OPENCODE_CALLS: box.calls,
      DISPATCH_STATE_DIR: box.state,
      WORKTREE_LOCK_NAME: "dispatcher-queue-test-" + path.basename(box.dir) + "-worktree",
      OPENCODE_SERVER: "http://dispatcher.test"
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

// The machine protocol the dispatcher publishes for the pollers: the last JSON
// line on stdout (diagnostics may precede it).
function ackOf(result) {
  const lines = String(result.stdout || "").split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index]);
      if (value && value.version === 1 && value.ack && typeof value.ack === "object") return value.ack;
    } catch (err) {
      // A diagnostic line, not the protocol.
    }
  }
  return null;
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
  assert.ok(workPrompts(result)[0].payload.text.startsWith(entry.text));
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("the dispatcher starts the oldest queued activity first", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  // The poller may have detected the subtasks first (the inbox is listed
  // newest first): the queue drains by the age of the activity, not by the
  // order the entries were appended.
  const entries = [
    item(box, { key: REPO + "#31", number: 31, title: "newest", stamp: "2026-12-14T08:03:00.000Z" }),
    item(box, { key: REPO + "#32", number: 32, title: "older", stamp: "2026-12-14T08:01:00.000Z" }),
    item(box, { key: REPO + "#33", number: 33, title: "oldest", stamp: "2026-12-14T07:59:00.000Z" }),
    item(box, { key: REPO + "#34", number: 34, title: "middle", stamp: "2026-12-14T08:02:00.000Z" })
  ];
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: entries } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  // MAX_START bounds the sessions started per pass: the three oldest go first.
  const started = posts(result)
    .filter((call) => call.endpoint === "/api/session")
    .map((call) => call.payload.title);
  assert.deepEqual(started, ["oldest", "older", "middle"]);
  const ledger = JSON.parse(result.ledgerText);
  assert.equal(ledger.processed["poller-github|" + REPO + "#31"], undefined, "the newest entry waits for the next pass");
});

test("the delivered prompt carries the instruction of the event source", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { event: { at: STAMP, author: MAINTAINER_LOGIN, source: "review_comment", id: 556 } });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const text = workPrompts(result)[0].payload.text;
  // The guidance for the event source precedes the common execution contract.
  assert.match(text, /review thread comment/);
  assert.ok(text.indexOf("review thread comment") < text.indexOf("Execution contract:"));
});

test("a CI failure is instructed by its kind, not by the latest PR activity", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { kind: "CI failed" });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const text = workPrompts(result)[0].payload.text;
  assert.match(text, /failed CI run/);
  assert.doesNotMatch(text, /The trigger is a human comment/);
});

test("a review request is instructed to review, not to implement", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { kind: "PR review requested", event: null });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const text = workPrompts(result)[0].payload.text;
  assert.match(text, /review, not an implementation/);
  // The findings must be submitted as a review, not as a plain comment.
  assert.match(text, /formal pull request review/);
  assert.match(text, /instead of a plain comment/);
  assert.match(text, /Execution contract:/);
});

test("an entry without a known source keeps only the common contract", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { event: null });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] } }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const text = workPrompts(result)[0].payload.text;
  assert.doesNotMatch(text, /The trigger is/);
  assert.match(text, /Execution contract:/);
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
  assert.ok(prompts(next)[0].payload.text.startsWith(entry.text));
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
  assert.ok(prompts(retried)[0].payload.text.startsWith(entry.text));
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

test("a delivered pass records timing metrics at the ledger root", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const before = Date.now();
  const result = run(box, fixture(box));
  const after = Date.now();
  const ledger = JSON.parse(result.ledgerText);
  assert.equal(ledger.processed[LEDGER_KEY], entry.stamp);
  assert.equal(typeof ledger.lastPassStartedAt, "number");
  assert.ok(ledger.lastPassStartedAt >= before && ledger.lastPassStartedAt <= after);
  assert.equal(typeof ledger.lastPassDurationMs, "number");
  assert.ok(Number.isFinite(ledger.lastPassDurationMs));
  assert.ok(ledger.lastPassDurationMs >= 0);
  // Only pass timing and the cached protocol line are added: no per-session
  // duration data.
  assert.deepEqual(Object.keys(ledger).sort(), ["ackCursor", "lastAck", "lastPassDurationMs", "lastPassStartedAt", "processed"]);
  assert.equal(ledger.lastAck, JSON.stringify({ version: 1, ack: ackOf(result) }));
});

test("a legacy ledger migrates without losing delivered stamps", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const result = run(box, fixture(box), { ledger: { processed: { [LEDGER_KEY]: entry.stamp } } });
  const ledger = JSON.parse(result.ledgerText);
  assert.equal(ledger.processed[LEDGER_KEY], entry.stamp);
  assert.equal(typeof ledger.lastPassStartedAt, "number");
  assert.equal(typeof ledger.lastPassDurationMs, "number");
  assert.ok(ledger.lastPassDurationMs >= 0);
});

test("an existing ledger records each pass even without new work", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const result = run(box, fixture(box), { ledger: { processed: { [LEDGER_KEY]: entry.stamp } } });
  const ledger = JSON.parse(result.ledgerText);
  assert.equal(workPrompts(result).length, 0, "nothing is delivered again");
  assert.equal(ledger.processed[LEDGER_KEY], entry.stamp);
  assert.equal(typeof ledger.lastPassStartedAt, "number");
  assert.equal(typeof ledger.lastPassDurationMs, "number");
  assert.ok(ledger.lastPassDurationMs >= 0);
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
  assert.ok(prompts(retried)[0].payload.text.startsWith(entry.text));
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


test("dispatcher moves an inactive session from the shared checkout into a dedicated worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const result = run(box, fixture(box,{sessions:[systemSession(),{id:workerId(entry),title:entry.title,location:{directory:box.work},time:{updated:Date.now()}}]}));
  assert.equal(result.status, 0, result.stderr);
  const moves = posts(result).filter((call) => call.endpoint.endsWith("/move"));
  assert.equal(moves.length, 1, "the inactive session is relocated");
  assert.ok(moves[0].payload.directory.startsWith(box.worktrees + "/dispatch-issue-28-"));
  assert.equal(workPrompts(result).length, 1, "the recovered session receives its work");
  assert.ok(!result.calls.some(call => call.endpoint.endsWith("/inbox")),
    "recovery leaves the just-dispatched session alone until the next pass");
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
});

test("dispatcher never moves an active session out of the shared checkout", (t) => {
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

test("dispatcher adopts an orphan legacy worktree that holds unfinished work", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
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

test("dispatcher removes only a clean, fully pushed orphan legacy worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  const result = run(box, fixture(box));
  assert.equal(result.status, 0, result.stderr);
  const creates = posts(result).filter((call) => call.endpoint === "/api/session");
  assert.equal(creates.length, 1);
  assert.ok(creates[0].payload.location.directory.startsWith(box.worktrees + "/dispatch-issue-28-"));
  assert.equal(fs.existsSync(legacy), false, "the clean, pushed legacy worktree is gone");
});

test("dispatcher defers a legacy worktree with live processes even when it is dirty", async (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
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

test("dispatcher defers a legacy worktree whose safety cannot be read", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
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

test("dispatcher defers an existing source-scoped orphan worktree with a live process", async (t) => {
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

test("dispatcher reuses a safe existing source-scoped worktree", (t) => {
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

test("dispatcher leaves a legacy worktree owned by another session alone", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  const other = { id: "ses_other", title: "other", location: { directory: legacy }, time: { updated: Date.now() } };
  const result = run(box, fixture(box, { sessions: [systemSession(), other] }));
  assert.equal(result.status, 0, result.stderr);
  const creates = posts(result).filter((call) => call.endpoint === "/api/session");
  assert.equal(creates.length, 1);
  assert.ok(creates[0].payload.location.directory.startsWith(box.worktrees + "/dispatch-issue-28-"),
    "the new session gets its own source-scoped worktree");
  assert.notEqual(creates[0].payload.location.directory, legacy);
  assert.equal(workPrompts(result).length, 1, "the ticket is still delivered");
  assert.ok(fs.existsSync(legacy), "the other session's worktree is untouched");
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], STAMP);
});

test("dispatcher relocates a session that shares its legacy worktree with another session", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const legacy = path.join(box.worktrees, LEGACY_WORKTREE);
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28", legacy, "origin/main"]);
  const id = workerId(entry);
  const other = { id: "ses_other", title: "other", location: { directory: legacy }, time: { updated: Date.now() } };
  const mine = { id, title: entry.title, location: { directory: legacy }, time: { updated: Date.now() } };
  const result = run(box, fixture(box, { sessions: [systemSession(), other, mine] }));
  assert.equal(result.status, 0, result.stderr);
  const moves = posts(result).filter((call) => call.endpoint.endsWith("/move"));
  assert.equal(moves.length, 1, "the blocked session is relocated");
  assert.ok(moves[0].payload.directory.startsWith(box.worktrees + "/dispatch-issue-28-"));
  assert.equal(workPrompts(result).length, 1, "the relocated session receives its work");
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY], entry.stamp);
  assert.ok(fs.existsSync(legacy), "the other session's worktree is untouched");
});

test("dispatcher deletes a block watcher when a new task is delivered to its session", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const id = workerId(entry);
  const result = run(box, fixture(box, {
    automations: [
      { name: "poller-github", state: { pending: [entry] } },
      { id: "aut_watch", name: "block-watch-" + id, sessionID: id, status: "active" }
    ],
    routes: { ["delete /api/experimental/automation/aut_watch"]: { data: {} } }
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(workPrompts(result).length, 1);
  assert.equal(
    result.calls.some((call) => call.method === "delete" && call.endpoint === "/api/experimental/automation/aut_watch"),
    true,
    "the old block watcher must not wake the session while it works on the new task"
  );
});

test("dispatcher delivers to a verified existing legacy worktree", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry = item(box);
  const directory = path.join(box.worktrees,"legacy");
  execFileSync("git",["-C",box.work,"worktree","add","-b","issue-28",directory,"origin/main"]);
  const result=run(box,fixture(box,{sessions:[systemSession(),{id:workerId(entry),title:entry.title,location:{directory},time:{updated:Date.now()}}]}));
  assert.equal(workPrompts(result).length,1);
  const prompt = workPrompts(result)[0];
  assert.equal(workPosts(result).filter(p=>p.endpoint==="/api/session").length,0);
  assert.equal(prompt.payload.metadata.dispatch.key, entry.key);
  assert.equal(prompt.payload.metadata.dispatch.stamp, entry.stamp);
  assert.ok(prompt.payload.text.includes("Never return a dispatcher JSON result on your own."));
  assert.ok(prompt.payload.text.includes("Return it only when explicitly asked to in a verification prompt"));
  assert.equal(JSON.parse(result.ledgerText).processed[LEDGER_KEY],entry.stamp);
});

test("dispatcher switches an existing session to the default model before delivery", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const directory = path.join(box.worktrees, "legacy-model");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28-model", directory, "origin/main"]);
  const id = workerId(entry);
  const result = run(box, fixture(box, {
    sessions: [systemSession(), {
      id,
      title: entry.title,
      location: { directory },
      time: { updated: Date.now() },
      model: { id: "retired-model", providerID: "test" }
    }]
  }));
  assert.equal(result.status, 0, result.stderr);
  const switches = result.calls.filter((call) => call.method === "post" && call.endpoint === "/api/session/" + id + "/model");
  assert.equal(switches.length, 1);
  assert.deepEqual(switches[0].payload, { model: { id: "test-model", providerID: "test" } });
  const switchAt = result.calls.findIndex((call) => call.endpoint === "/api/session/" + id + "/model");
  const promptAt = result.calls.findIndex((call) => call.endpoint === "/api/session/" + id + "/prompt");
  assert.ok(switchAt !== -1 && promptAt !== -1 && switchAt < promptAt, "the model switch precedes delivery");
  assert.equal(workPrompts(result).length, 1);
});

test("dispatcher leaves a matching session model untouched", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const directory = path.join(box.worktrees, "legacy-model-same");
  execFileSync("git", ["-C", box.work, "worktree", "add", "-b", "issue-28-model-same", directory, "origin/main"]);
  const id = workerId(entry);
  const result = run(box, fixture(box, {
    sessions: [systemSession(), {
      id,
      title: entry.title,
      location: { directory },
      time: { updated: Date.now() },
      model: { id: "test-model", providerID: "test", variant: "default" }
    }]
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.filter((call) => call.endpoint === "/api/session/" + id + "/model").length, 0);
  assert.equal(workPrompts(result).length, 1);
});

test("dispatcher cannot provision a worktree from a non-repository checkout", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  fs.rmSync(path.join(box.work,".git"),{recursive:true,force:true});
  const result=run(box,fixture(box));
  assert.equal(workPosts(result).length,0);
  assert.equal(result.ledgerText,null);
  assert.ok(prompts(result).some(p=>/nonempty project directory/.test(p.payload.text)));
});

test("dispatcher waits for producer migration without acknowledging legacy queue entries", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry=item(box,{contractVersion:undefined});
  const result=run(box,fixture(box,{automations:[{name:"poller-github",state:{pending:[entry]}}]}));
  assert.equal(workPosts(result).length,0);
  assert.equal(result.ledgerText,null);
  assert.match(result.stdout,/waiting for producer queue contract v2/);
});

// ---- queue acknowledgement ------------------------------------------------

test("the dispatcher publishes an acknowledgement for a delivered entry", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const result = run(box, fixture(box));
  assert.deepEqual(ackOf(result), { "poller-github": { [entry.key]: entry.stamp } });
});

test("an already delivered entry is acknowledged without a second prompt", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const result = run(box, fixture(box), { ledger: { processed: { [LEDGER_KEY]: STAMP } } });
  assert.equal(workPrompts(result).length, 0, "nothing is delivered again");
  assert.deepEqual(ackOf(result), { "poller-github": { [entry.key]: entry.stamp } });
});

test("a changed stamp is not acknowledged before it is delivered", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const result = run(box, fixture(box, { active: { [workerId(entry)]: true } }), {
    ledger: { processed: { [LEDGER_KEY]: "2026-12-14T07:00:00.000Z" } }
  });
  assert.deepEqual(ackOf(result), {}, "an old stamp never acknowledges the new activity");
});

test("acknowledgements are scoped to their poller even for the same key", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box);
  const other = item(box, { stamp: "2026-12-14T09:00:00.000Z" });
  const result = run(box, fixture(box, {
    automations: [
      { name: "poller-github", state: { pending: [entry] } },
      { name: "poller-gitlab", state: { pending: [other] } }
    ],
    active: { [workerId(entry)]: true, [workerId(other, "poller-gitlab")]: true }
  }), { ledger: { processed: { [LEDGER_KEY]: STAMP } } });
  assert.deepEqual(ackOf(result), { "poller-github": { [entry.key]: STAMP } });
});

test("no acknowledgement is published when the delivery ledger cannot be committed", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const fault = path.join(box.dir, "ledger-fault.js");
  fs.writeFileSync(fault, LEDGER_FAULT);
  const crashed = run(box, fixture(box), { env: { NODE_OPTIONS: "--require " + fault } });
  assert.notEqual(crashed.status, 0);
  assert.equal(ackOf(crashed), null, "the ACK waits for the durable ledger");
});

test("a large acknowledgement set rotates across runs instead of starving a poller", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entries = Array.from({ length: 6 }, (_, index) =>
    item(box, { key: "acme/demo#" + (index + 1), number: index + 1, stamp: "2026-12-14T08:0" + index + ":00.000Z" }));
  const pollers = [
    { name: "poller-github", state: { pending: entries.slice(0, 3) } },
    { name: "poller-gitlab", state: { pending: entries.slice(3) } }
  ];
  const processed = {};
  for (const poller of pollers) for (const entry of poller.state.pending) processed[poller.name + "|" + entry.key] = entry.stamp;
  // Inject a budget far below the complete set: every run publishes a slice.
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "dispatcher.automation.json"), "utf8"));
  const command = raw.action.command.replace("const ACK_BUDGET_BYTES = 30000;", "const ACK_BUDGET_BYTES = 120;");
  const payload = { automations: pollers, active: {}, sessions: [systemSession()], model: { id: "test-model", providerID: "test" } };
  const delivered = {};
  let ledger = { processed };
  for (let pass = 0; pass < 10; pass += 1) {
    const result = run(box, payload, { ledger, command });
    ledger = JSON.parse(result.ledgerText);
    for (const [poller, acks] of Object.entries(ackOf(result) || {})) {
      delivered[poller] = { ...(delivered[poller] || {}), ...acks };
    }
    if (Object.keys(delivered["poller-github"] || {}).length === 3 &&
        Object.keys(delivered["poller-gitlab"] || {}).length === 3) break;
  }
  assert.deepEqual(delivered, {
    "poller-github": Object.fromEntries(entries.slice(0, 3).map((entry) => [entry.key, entry.stamp])),
    "poller-gitlab": Object.fromEntries(entries.slice(3).map((entry) => [entry.key, entry.stamp]))
  }, "every poller's acknowledgements are eventually published");
});

test("queue pressure is reported once per level, not every pass", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { text: "x".repeat(900) });
  const bytes = Buffer.byteLength(JSON.stringify([entry]), "utf8");
  const state = (budget) => ({ pending: [entry], queueBudget: budget });
  const payload = (budget) => ({
    automations: [{ name: "poller-github", state: state(budget) }],
    active: {},
    sessions: [systemSession()],
    model: { id: "test-model", providerID: "test" }
  });
  const ledger = { processed: { [LEDGER_KEY]: STAMP } };
  const consolePrompts = (result) => prompts(result).filter((call) => call.endpoint === "/api/session/ses_system/prompt");

  const warning = run(box, payload(Math.ceil(bytes / 0.85)), { ledger });
  assert.equal(consolePrompts(warning).length, 1);
  assert.match(consolePrompts(warning)[0].payload.text, /queue pressure \(warning\)/);
  const again = run(box, payload(Math.ceil(bytes / 0.85)), { ledger });
  assert.equal(consolePrompts(again).length, 0, "the same pressure is not reported twice");

  const critical = run(box, payload(Math.ceil(bytes / 0.95)), { ledger });
  assert.equal(consolePrompts(critical).length, 1, "a worse level is a new report");
  assert.match(consolePrompts(critical)[0].payload.text, /queue pressure \(critical\)/);
});

test("the poller's last output synchronizes the pressure report", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { text: "x".repeat(900) });
  const bytes = Buffer.byteLength(JSON.stringify([entry]), "utf8");
  // No queueBudget in the state: the budget comes from the poller's protocol
  // document, and its failed last pass is carried into the report context.
  const status = JSON.stringify({ version: 1, ok: false, queueBudget: Math.ceil(bytes / 0.85) });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] }, lastOutput: "noise\n" + status }]
  }), { ledger: { processed: { [LEDGER_KEY]: STAMP } } });
  const consolePrompts = prompts(result).filter((call) => call.endpoint === "/api/session/ses_system/prompt");
  assert.equal(consolePrompts.length, 1);
  assert.match(consolePrompts[0].payload.text, /queue pressure \(warning\)/);
  assert.match(consolePrompts[0].payload.text, /lastPass=failed/);
});

test("the poller's status reports a deliberate stop separately from a failure", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { text: "x".repeat(900) });
  const bytes = Buffer.byteLength(JSON.stringify([entry]), "utf8");
  const status = JSON.stringify({ version: 1, ok: true, stopped: true, queueBudget: Math.ceil(bytes / 0.85) });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] }, lastOutput: status }]
  }), { ledger: { processed: { [LEDGER_KEY]: STAMP } } });
  const consolePrompts = prompts(result).filter((call) => call.endpoint === "/api/session/ses_system/prompt");
  assert.equal(consolePrompts.length, 1);
  assert.match(consolePrompts[0].payload.text, /lastPass=stopped/);
  assert.doesNotMatch(consolePrompts[0].payload.text, /lastPass=failed/);
});

test("the poller's status carries deferred work into the pressure report", (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.dir, { recursive: true, force: true }));
  const entry = item(box, { text: "x".repeat(900) });
  const bytes = Buffer.byteLength(JSON.stringify([entry]), "utf8");
  const status = JSON.stringify({
    version: 1,
    ok: true,
    stopped: false,
    queueBudget: Math.ceil(bytes / 0.85),
    incomplete: "run budget exhausted"
  });
  const result = run(box, fixture(box, {
    automations: [{ name: "poller-github", state: { pending: [entry] }, lastOutput: status }]
  }), { ledger: { processed: { [LEDGER_KEY]: STAMP } } });
  const consolePrompts = prompts(result).filter((call) => call.endpoint === "/api/session/ses_system/prompt");
  assert.equal(consolePrompts.length, 1);
  assert.match(consolePrompts[0].payload.text, /lastPass=incomplete/);
  assert.match(consolePrompts[0].payload.text, /run budget exhausted/);
  assert.doesNotMatch(consolePrompts[0].payload.text, /lastPass=failed/);
});

test("dispatcher identifies sessions by source and item, not the display title", (t) => {
  const box=sandbox();
  t.after(()=>fs.rmSync(box.dir,{recursive:true,force:true}));
  const entry=item(box);
  const other=workerId(entry,"poller-gitlab");
  const result=run(box,fixture(box,{active:{[other]:true},sessions:[systemSession(),{id:other,title:entry.title,location:{directory:box.work},time:{updated:Date.now()}}]}));
  assert.equal(workPrompts(result).length,1);
  assert.equal(workPrompts(result)[0].endpoint,"/api/session/"+workerId(entry)+"/prompt");
});

test("dispatcher keeps different sources' worktrees and prompts isolated", (t) => {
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
  assert.match(workPrompts(result)[1].payload.text,/^GitLab task\n\n/);
  assert.match(workPrompts(result)[1].payload.text,/Execution contract:/);
  assert.doesNotMatch(workPrompts(result)[1].payload.text,/Closes #N|GitHub task instructions/);
});
