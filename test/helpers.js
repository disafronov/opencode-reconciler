// Test harness for the dispatch automations.
//
// The automations are shell payloads embedded in JSON, so the tests extract
// the exact command from the payload and run it with `sh -c` (or as a node
// process when a test needs to run several at once), exactly like the
// OpenCode runtime does. Everything the payload touches is redirected into a
// temporary sandbox: the state root, the workspace and the worktree root are
// environment overrides, the lock names are unique, and a fake `opencode`
// CLI replaces the server.
"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const DIST_DIR = path.resolve(__dirname, "..", "dist");
const { TEST_PARAMETERS } = require("./identity.js");

// The exact shell command of an automation payload.
function loadCommand(file) {
  const payload = JSON.parse(fs.readFileSync(path.join(DIST_DIR, file), "utf8"));
  if (!payload.action || payload.action.type !== "shell" || typeof payload.action.command !== "string") {
    throw new Error(file + " is not a shell automation");
  }
  return payload.action.command;
}

// The program inside a `node <<'MARKER' ... MARKER` heredoc.
function loadSource(file, marker) {
  const match = new RegExp("<<'" + marker + "'\\n([\\s\\S]*)\\n" + marker).exec(loadCommand(file));
  if (!match) throw new Error(file + " holds no " + marker + " heredoc");
  return match[1];
}

// The production programs are environment-free (the automation environment
// guard forbids env lookups in the embedded command), so the sandbox values
// are injected into the extracted source text instead of through process.env.
// Deployment parameters are written as {{NAME}} or {{NAME:default}}; the
// sandbox supplies the mandatory ones and uses the defaults for the rest.
function renderDefaults(source) {
  return source.replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) =>
    TEST_PARAMETERS[name] !== undefined ? TEST_PARAMETERS[name] : fallback !== undefined ? fallback : match
  );
}

function isolate(source, box) {
  source = renderDefaults(source);
  // The programs log to the container journal (pid 1); in the sandbox that is
  // this test process's own output.
  source = source.replace('"/proc/1/fd/1"', '"/proc/self/fd/1"').replace('"/proc/1/fd/2"', '"/proc/self/fd/2"');
  if (box.workspace) {
    source = source.replace('const WORKSPACE_ROOT = "/srv";', "const WORKSPACE_ROOT = " + JSON.stringify(box.workspace) + ";");
  }
  if (box.automationLocation) {
    source = source.replace(
      'const AUTOMATION_LOCATION = "/home/node/opencode-automations";',
      "const AUTOMATION_LOCATION = " + JSON.stringify(box.automationLocation) + ";"
    );
  }
  if (box.state) source = source.replace('const STATE_DIR = "/home/node/.local/state";', "const STATE_DIR = " + JSON.stringify(box.state) + ";");
  if (box.worktrees) {
    source = source
      .replace(
        'const WORKTREE_ROOT = "/home/node/.local/share/opencode/worktree/dispatch";',
        "const WORKTREE_ROOT = " + JSON.stringify(box.worktrees) + ";"
      )
      .replace(
        'const WORKTREE_ROOTS = ["/home/node/.local/share/opencode/worktree/", "/tmp/opencode/worktrees/"];',
        "const WORKTREE_ROOTS = [" + JSON.stringify(box.worktrees) + "];"
      );
  }
  if (box.dispatcherLock) {
    source = source.replace('const LOCK_NAME = "\\0opencode-runner-lock";', "const LOCK_NAME = " + JSON.stringify("\0" + box.dispatcherLock) + ";");
  }
  if (box.worktreeLock) {
    source = source.replace('const WORKTREE_LOCK_NAME = "\\0opencode-worktree-lock";', "const WORKTREE_LOCK_NAME = " + JSON.stringify("\0" + box.worktreeLock) + ";");
  }
  return source;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

// The fake CLI: answers the OpenCode API calls the payloads make.
//
// /api/session is cursor-paginated like the real API. `control.sessions` is
// either an object keyed by cursor (each value a page) or an array of
// per-call responses, so a test can also simulate a listing that changes
// between two calls.
const FAKE_CLI = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
const control = JSON.parse(fs.readFileSync(process.env.FAKE_CONTROL, "utf8"));
if (process.env.FAKE_CALL_LOG) fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify(args) + "\\n");
const at = args.indexOf("api");
const method = args[at + 1];
const endpoint = args[at + 2];
const dataAt = args.indexOf("--data");
const payload = dataAt === -1 ? null : JSON.parse(args[dataAt + 1]);
function reply(value) { process.stdout.write(JSON.stringify(value)); process.exit(0); }
function fail(message) { process.stderr.write(message + "\\n"); process.exit(1); }
// Keep a call inside the critical section: used by the concurrency test to
// observe the dispatcher while it holds the worktree lock.
if (process.env.FAKE_DELAY_MS && endpoint === process.env.FAKE_DELAY_ENDPOINT &&
    (!process.env.FAKE_DELAY_METHOD || method === process.env.FAKE_DELAY_METHOD)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DELAY_MS));
}
if (method === "get" && endpoint === "/api/session/active") return reply(control.active || { data: {} });
if (method === "get" && (endpoint === "/api/session" || endpoint.indexOf("/api/session?") === 0)) {
  const query = endpoint.indexOf("?") === -1 ? "" : endpoint.slice(endpoint.indexOf("?") + 1);
  const cursor = new URLSearchParams(query).get("cursor") || "";
  let response;
  if (Array.isArray(control.sessions)) {
    let index = 0;
    try { index = Number(fs.readFileSync(process.env.FAKE_COUNTER, "utf8")) || 0; } catch (err) {}
    fs.writeFileSync(process.env.FAKE_COUNTER, String(index + 1));
    response = control.sessions[Math.min(index, control.sessions.length - 1)];
  } else {
    response = (control.sessions || {})[cursor];
  }
  if (response && response.error) fail(response.error);
  response = response || {};
  if (response.malformed) return reply({ data: response.data || [] });
  return reply({ data: response.data || [], cursor: response.cursor || { previous: null, next: null } });
}
if (method === "get" && endpoint === "/api/experimental/automation") return reply(control.automations || { data: [] });
if (method === "get" && endpoint === "/api/model/default") return reply(control.model || { data: { id: "test-model", providerID: "test" } });
if (method === "get" && endpoint.indexOf("/api/session/") === 0 && endpoint.indexOf("/message") !== -1) return reply({ data: control.messages || [] });
if (method === "get" && /^\\/api\\/session\\/[^/]+$/.test(endpoint)) {
  const id = endpoint.split("/")[3];
  const pages = Array.isArray(control.sessions) ? control.sessions : Object.values(control.sessions || {});
  const found = pages.map((page) => page && page.data || []).flat().find((session) => session && session.id === id);
  if (!found) fail("HTTP 404 Not Found");
  return reply({ data: found });
}
if (method === "post" && endpoint === "/api/session") {
  let count = 0;
  try { count = fs.readFileSync(process.env.FAKE_CREATED, "utf8").split("\\n").filter(Boolean).length; } catch (err) {}
  fs.appendFileSync(process.env.FAKE_CREATED, JSON.stringify(payload) + "\\n");
  return reply({ data: { id: control.newSessionId || payload.id || "ses_created_" + (count + 1), location: payload.location } });
}
if (method === "post" && endpoint.indexOf("/api/session/") === 0) {
  if (control.failPrompt && endpoint.indexOf("/prompt") !== -1) fail("prompt rejected");
  return reply({});
}
fail("fake opencode: unexpected call " + method + " " + endpoint);
`;

// A temporary environment: one repository in the workspace, a worktree root,
// a state root, unique lock names and the fake CLI on PATH.
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-worktree-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const box = {
    root,
    workspace: path.join(root, "srv"),
    automationLocation: path.join(root, "automations"),
    worktrees: path.join(root, "worktrees"),
    state: path.join(root, "state"),
    bin: path.join(root, "bin"),
    control: path.join(root, "control.json"),
    counter: path.join(root, "session-calls"),
    calls: path.join(root, "calls.log"),
    created: path.join(root, "created-sessions.log"),
    repo: path.join(root, "srv", "github.com", "acme", "demo"),
    lock: "dispatch-test-" + path.basename(root),
  };
  box.dispatcherLock = box.lock + "-dispatcher";
  box.worktreeLock = box.lock + "-worktree";
  for (const dir of [box.workspace, box.automationLocation, box.worktrees, box.state, box.bin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(box.bin, "opencode"), FAKE_CLI, { mode: 0o755 });
  fs.mkdirSync(box.repo, { recursive: true });
  fs.writeFileSync(path.join(box.repo, "README.md"), "demo\n");
  git(box.repo, ["init", "-b", "main"]);
  git(box.repo, ["config", "user.name", "Dispatch Test"]);
  git(box.repo, ["config", "user.email", "dispatch-test@example.com"]);
  git(box.repo, ["add", "."]);
  git(box.repo, ["commit", "-m", "init"]);
  // The dispatcher creates worktrees from origin/main.
  git(box.repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  setControl(box, { sessions: { "": { data: [systemSession()] } } });
  return box;
}

function setControl(box, control) {
  fs.writeFileSync(box.control, JSON.stringify(control, null, 2) + "\n");
}

function env(box, extra) {
  return {
    PATH: box.bin + ":" + process.env.PATH,
    DISPATCH_STATE_DIR: box.state,
    DISPATCH_WORKTREE_ROOT: box.worktrees,
    DISPATCH_WORKSPACE_ROOT: box.workspace,
    DISPATCH_WORKTREE_ROOTS: box.worktrees,
    DISPATCHER_LOCK_NAME: box.dispatcherLock,
    WORKTREE_LOCK_NAME: box.worktreeLock,
    FAKE_CONTROL: box.control,
    FAKE_COUNTER: box.counter,
    FAKE_CALL_LOG: box.calls,
    FAKE_CREATED: box.created,
    ...extra,
  };
}

// Run an automation payload exactly as the runtime would.
function run(box, command, extra) {
  return execFileSync("sh", ["-c", isolate(command, box)], {
    cwd: box.root,
    env: { ...process.env, ...env(box, extra) },
    encoding: "utf8",
  });
}

// Start one automation program as a separate node process, so a test can
// keep it inside the critical section (delay) or kill it abruptly.
function start(box, file, marker, extra) {
  const script = path.join(box.root, marker + "-" + Math.random().toString(16).slice(2) + ".js");
  fs.writeFileSync(script, isolate(loadSource(file, marker), box));
  const child = spawn(process.execPath, [script], {
    cwd: box.root,
    env: { ...process.env, ...env(box, extra) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

// Hold an abstract-namespace lock from the test process itself.
function holdLock(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen({ path: "\0" + name }, () => resolve(server));
  });
}

async function waitFor(predicate, what) {
  const deadline = Date.now() + 10000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Whether an abstract-namespace lock name is currently bound.
function isLockHeld(name) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", (err) => resolve(err.code === "EADDRINUSE"));
    server.listen({ path: "\0" + name }, () => server.close(() => resolve(false)));
  });
}

function systemSession() {
  return { id: "ses_system", title: "System (DO NOT TOUCH)", location: { directory: "/srv" }, time: { updated: 0 } };
}

function ownerSession(directory) {
  return { id: "ses_owner", title: "worktree owner", location: { directory }, time: { updated: Date.now() } };
}

function addWorktree(box, branch) {
  const worktree = path.join(box.worktrees, "demo-" + branch);
  git(box.repo, ["worktree", "add", "-b", branch, worktree, "origin/main"]);
  return worktree;
}

function createdSessions(box) {
  try {
    return fs.readFileSync(box.created, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (err) {
    return [];
  }
}

module.exports = {
  addWorktree,
  createdSessions,
  systemSession,
  git,
  holdLock,
  isLockHeld,
  loadCommand,
  loadSource,
  isolate,
  renderDefaults,
  ownerSession,
  run,
  sandbox,
  setControl,
  start,
  waitFor,
};
