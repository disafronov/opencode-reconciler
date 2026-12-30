"use strict";

// Regression tests for the dispatcher pass lock.
//
// Each test extracts the dispatcher script from dispatcher.automation.json - the
// artifact that is actually deployed - and runs it as independent processes
// against a stub `opencode` CLI that records every API call. A pass is inside
// the critical section exactly while its API call is served, so the recorded
// calls show whether two passes ever overlapped.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { isolate } = require("./helpers");

// The payload lives in the parent directory; the tests live here.
const HERE = path.join(__dirname, "..");

// Stub `opencode` CLI: logs each API call, then sleeps STUB_DELAY_MS so a
// test can keep a pass inside the critical section, and answers with empty
// data (an empty automation list ends the pass right after the first call).
const STUB = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
const endpoint = args[args.indexOf("api") + 2] || "";
fs.appendFileSync(process.env.STUB_LOG, "call " + process.pid + " " + Date.now() + " " + endpoint + "\\n");
const delay = Number(process.env.STUB_DELAY_MS || 0);
if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
const data = endpoint === "/api/experimental/automation" ? [] : {};
process.stdout.write(JSON.stringify({ data }));
`;

// Preload that makes the dispatcher's abstract-socket bind fail with a code other
// than EADDRINUSE. An oversized abstract name is not a reliable error (Node or
// the kernel may truncate it and bind successfully), so the failure is injected
// deterministically instead.
const BIND_FAULT = `"use strict";
const net = require("node:net");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const options = args[0];
  if (options && typeof options === "object" && typeof options.path === "string" && options.path.charCodeAt(0) === 0) {
    process.nextTick(() => this.emit("error", Object.assign(new Error("injected bind failure"), { code: "EACCES" })));
    return this;
  }
  return listen.apply(this, args);
};
`;

// The dispatcher source as deployed: the shell action is a DISPATCHER_EOF heredoc.
function dispatcherSource() {
  const payload = JSON.parse(fs.readFileSync(path.join(HERE, "dist", "dispatcher.automation.json"), "utf8"));
  const match = /<<'DISPATCHER_EOF'\n([\s\S]*)\nDISPATCHER_EOF/.exec(payload.action.command);
  assert.ok(match, "dispatcher.automation.json holds a DISPATCHER_EOF heredoc");
  return match[1];
}

// One isolated test environment: a stub bin dir, the extracted dispatcher, a
// unique lock name and the log of the API calls.
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatcher-lock-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "opencode"), STUB, { mode: 0o755 });
  const box = {
    dir,
    bin,
    dispatcher: path.join(dir, "dispatcher.js"),
    log: path.join(dir, "calls.log"),
    lockName: "opencode-dispatcher-test-" + path.basename(dir),
    children: [],
  };
  box.state = path.join(dir, "state");
  box.dispatcherLock = box.lockName;
  box.worktreeLock = box.lockName + "-worktree";
  box.workspace = path.join(dir, "srv");
  box.automationLocation = path.join(dir, "automations");
  box.worktrees = path.join(dir, "worktrees");
  fs.mkdirSync(box.workspace, { recursive: true });
  fs.mkdirSync(box.automationLocation, { recursive: true });
  fs.mkdirSync(box.worktrees, { recursive: true });
  // The production program is environment-free: the sandbox values are
  // injected into its text.
  fs.writeFileSync(path.join(dir, "dispatcher.js"), isolate(dispatcherSource(), box));
  t.after(() => {
    for (const child of box.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return box;
}

// Start one dispatcher pass; every API call of the stub takes delayMs. nodeArgs
// are inserted before the dispatcher script (used for fault injection).
function startDispatcher(box, delayMs, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, box.dispatcher], {
    env: {
      ...process.env,
      PATH: box.bin + path.delimiter + process.env.PATH,
      STUB_LOG: box.log,
      STUB_DELAY_MS: String(delayMs),
      DISPATCHER_LOCK_NAME: box.lockName,
      WORKTREE_LOCK_NAME: box.lockName + "-worktree",
      DISPATCH_STATE_DIR: path.join(box.dir, "state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  box.children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

// API calls recorded by the stub, oldest first.
function calls(box) {
  if (!fs.existsSync(box.log)) return [];
  return fs.readFileSync(box.log, "utf8").trim().split("\n").filter(Boolean).map((line) => {
    const [, pid, at] = line.split(" ");
    return { pid: Number(pid), at: Number(at) };
  });
}

async function waitFor(predicate, what) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("concurrent passes never enter the critical section together", async (t) => {
  const box = sandbox(t);
  const delay = 400;
  const dispatchers = Array.from({ length: 5 }, () => startDispatcher(box, delay));
  const results = await Promise.all(dispatchers.map((dispatcher) => dispatcher.done));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const recorded = calls(box);
  assert.ok(recorded.length >= 1, "at least one pass ran");
  // A pass holds the lock for the whole stub delay, so the next call can
  // only start after the previous one finished.
  for (let i = 1; i < recorded.length; i++) {
    assert.ok(recorded[i].at >= recorded[i - 1].at + delay,
      "pass " + i + " overlapped the previous pass");
  }
});

// The last JSON protocol line on stdout, as a poller would read it.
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

test("a long-running owner keeps the lock", async (t) => {
  const box = sandbox(t);
  const owner = startDispatcher(box, 3000);
  await waitFor(() => calls(box).length === 1, "the owner to enter the critical section");
  // Two contenders come and go while the owner is still inside: neither may
  // enter, and their exit must not release the owner's lock.
  for (let i = 0; i < 2; i++) {
    const contender = startDispatcher(box, 0);
    const result = await contender.done;
    assert.match(result.stdout, /another dispatcher pass is active/);
    assert.equal(calls(box).length, 1, "a contender entered the critical section");
  }
  const ownerResult = await owner.done;
  assert.equal(ownerResult.code, 0, ownerResult.stderr);
  // The lock is free again once the owner exits.
  const next = startDispatcher(box, 0);
  const nextResult = await next.done;
  assert.match(nextResult.stdout, /no poller-\* automation/);
});

test("a lock-busy pass republishes the last cached acknowledgement", async (t) => {
  const box = sandbox(t);
  fs.mkdirSync(box.state, { recursive: true });
  const cached = JSON.stringify({
    version: 1,
    ack: { "poller-github": { "owner/repo#1": "2026-12-30T10:00:00Z" } },
  });
  fs.writeFileSync(path.join(box.state, "runner.json"), JSON.stringify({
    processed: {},
    ackCursor: 0,
    lastAck: cached,
  }));
  const owner = startDispatcher(box, 3000);
  await waitFor(() => calls(box).length === 1, "the owner to enter the critical section");
  const contender = startDispatcher(box, 0);
  const result = await contender.done;
  assert.match(result.stdout, /another dispatcher pass is active/);
  assert.deepEqual(ackOf(result), { "poller-github": { "owner/repo#1": "2026-12-30T10:00:00Z" } });
  await owner.done;
});

test("an abruptly terminated owner does not wedge the lock", async (t) => {
  const box = sandbox(t);
  const owner = startDispatcher(box, 10000);
  await waitFor(() => calls(box).length === 1, "the owner to enter the critical section");
  owner.child.kill("SIGKILL");
  const ownerResult = await owner.done;
  assert.equal(ownerResult.signal, "SIGKILL");
  // The kernel released the lock with the process: the next pass runs at once.
  const next = startDispatcher(box, 0);
  const nextResult = await next.done;
  assert.match(nextResult.stdout, /no poller-\* automation/);
});

test("a lock error is not treated as a free lock", async (t) => {
  const box = sandbox(t);
  const fault = path.join(box.dir, "bind-fault.js");
  fs.writeFileSync(fault, BIND_FAULT);
  const dispatcher = startDispatcher(box, 0, ["--require", fault]);
  const result = await dispatcher.done;
  assert.notEqual(result.code, 0, "the pass must fail instead of running unlocked");
  assert.match(result.stderr, /dispatcher lock failed/);
  assert.equal(calls(box).length, 1, "only the failure report runs, no work passes without a lock");
});
