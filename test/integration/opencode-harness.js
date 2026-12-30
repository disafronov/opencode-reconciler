// Black-box integration harness for the dispatch automations.
//
// Every scenario runs against a real OpenCode server and the real CLI from
// the pinned distribution. Only the external model provider is mocked: a
// small OpenAI-compatible HTTP server with scripted, deterministic replies.
// The sandbox is fully isolated - its own HOME, XDG config/data/cache/state
// roots, workspace, server port and password - so a test never touches an
// existing OpenCode installation.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { loadCommand } = require("../helpers.js");

// A throwaway credential for the loopback server. The real CLI reads it from
// OPENCODE_PASSWORD, exactly like a deployment.
const { OPENCODE_PASSWORD: PASSWORD } = require("../identity.js");

// The exact machine-readable results the dispatcher accepts from a session.
const MARKER = JSON.stringify({ dispatcher: { status: "completed" } });
const BLOCKED = JSON.stringify({
  dispatcher: {
    status: "blocked",
    blocked: [{ mcp: "github", path: "owner/repo", type: "issue", number: 1 }],
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Ask the kernel for an unused loopback port, then release it for the child.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Poll a predicate until it is truthy. Readiness uses predicates instead of
// fixed sleeps wherever the process exposes observable state.
async function waitFor(predicate, what, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (true) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await sleep(50);
  }
}

// Environment for every child process: the host OpenCode variables
// (password, session, terminal) are dropped so nothing leaks in from the
// installation that happens to run the tests.
function baseEnv() {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_")),
  );
  return inherited;
}

// One isolated test environment. `t.after` removes it even when the test
// fails, and every child process a test starts is registered on it.
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-integration-"));
  const box = {
    root,
    home: path.join(root, "home"),
    config: path.join(root, "config"),
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    state: path.join(root, "state"),
    workspace: path.join(root, "workspace"),
    automationLocation: path.join(root, "automations"),
    env: baseEnv(),
    children: [],
  };
  for (const dir of [box.home, box.config, box.data, box.cache, box.state, box.workspace, box.automationLocation]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  Object.assign(box.env, {
    HOME: box.home,
    XDG_CONFIG_HOME: box.config,
    XDG_DATA_HOME: box.data,
    XDG_CACHE_HOME: box.cache,
    XDG_STATE_HOME: box.state,
    // No update checks, catalog downloads or bundled free models: the run is
    // offline apart from the loopback mock provider.
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_PASSWORD: PASSWORD,
  });
  t.after(() => {
    for (const child of box.children.splice(0)) {
      try { child.kill("SIGKILL"); } catch (ignored) { /* Already gone. */ }
    }
    // Keep the sandbox for inspection when a run needs the server/provider
    // logs: OPENCODE_INTEGRATION_KEEP=1 node --test test/integration/*.test.js
    if (process.env.OPENCODE_INTEGRATION_KEEP) {
      console.error("keeping integration sandbox " + root);
      return;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return box;
}

// Write the isolated OpenCode configuration. The only provider is the mock,
// so no real credential can be reached even by accident.
function writeConfig(box, providerURL, extra = {}) {
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "mock/mock-chat",
    provider: {
      mock: {
        npm: "@ai-sdk/openai-compatible",
        name: "Mock",
        options: { baseURL: providerURL + "/v1" },
        models: { "mock-chat": { name: "Mock Chat" } },
      },
    },
    ...(extra.mcp === undefined ? {} : { mcp: extra.mcp }),
  };
  fs.mkdirSync(path.join(box.config, "opencode"), { recursive: true });
  fs.writeFileSync(path.join(box.config, "opencode", "opencode.json"), JSON.stringify(config, null, 2) + "\n");
}

// The last user-role text of an OpenAI chat request. Scripts key their
// replies on it, so a test can tell a task prompt from a recovery prompt.
function lastUserText(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message && message.role === "user") {
      if (typeof message.content === "string") return message.content;
      if (Array.isArray(message.content)) {
        return message.content.filter((part) => part && part.type === "text").map((part) => part.text).join("");
      }
    }
  }
  return "";
}

// A scripted OpenAI-compatible model provider. `respond` receives the request
// body, its zero-based index and the recorded request, and returns
// { text, delayMs, abort }:
//   - text: the assistant reply (streamed when the client asked for a stream);
//   - delayMs: hold the response to keep a turn running;
//   - abort: write `text` and then destroy the connection, which produces a
//     real failed assistant message.
class MockProvider {
  constructor() {
    this.requests = [];
    this.respond = () => ({ text: "mock reply" });
    this.server = null;
    this.port = null;
  }

  async start() {
    this.port = await freePort();
    this.server = http.createServer((request, response) => this.#handle(request, response));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", resolve);
    });
    return this;
  }

  get url() {
    return "http://127.0.0.1:" + this.port;
  }

  // Replace the scripted replies.
  script(respond) {
    this.respond = respond;
  }

  // The recorded chat requests, oldest first.
  chatRequests() {
    return this.requests.filter((request) => request.url.endsWith("/chat/completions"));
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  #handle(request, response) {
    // A client that goes away (a crashed server, a killed turn) must not turn a
    // delayed scripted reply into an uncaught stream error.
    response.on("error", () => {});
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      const body = raw ? JSON.parse(raw) : {};
      const recorded = { url: request.url, body, index: this.requests.length };
      this.requests.push(recorded);
      if (!request.url.endsWith("/chat/completions")) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "not found: " + request.url } }));
        return;
      }
      let reply;
      try {
        reply = (await this.respond(body, recorded.index, recorded)) || {};
      } catch (err) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: String(err && err.message ? err.message : err) } }));
        return;
      }
      if (reply.delayMs) await sleep(reply.delayMs);
      // The connection died while the scripted reply was held: nothing to say.
      if (response.destroyed) return;
      const text = reply.text === undefined ? "mock reply" : reply.text;
      const id = "chatcmpl-mock-" + recorded.index;
      const created = Math.floor(Date.now() / 1000);
      const model = body.model || "mock-chat";
      if (body.stream) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const chunk = (delta, finish) => "data: " + JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta, finish_reason: finish || null }],
        }) + "\n\n";
        response.write(chunk({ role: "assistant", content: "" }));
        if (text) response.write(chunk({ content: text }));
        if (reply.abort) {
          response.destroy();
          return;
        }
        response.write(chunk({}, "stop"));
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id, object: "chat.completion", created, model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  }
}

// Start the mock provider and register its teardown.
async function mockProvider(t) {
  const mock = await new MockProvider().start();
  t.after(() => mock.stop());
  return mock;
}

// Start a real `opencode serve` in the sandbox and wait until its HTTP API
// answers with the sandbox password. The returned handle can stop, crash and
// restart the same server against the same durable data.
async function startServer(t, box) {
  const server = {
    base: null,
    child: null,
    log: "",
    box,
    port: null,

    // One HTTP call with the server's Basic auth.
    async call(method, endpoint, payload) {
      let response;
      try {
        response = await fetch(this.base + endpoint, {
          method,
          headers: {
            authorization: "Basic " + Buffer.from("opencode:" + PASSWORD).toString("base64"),
            // One connection per call: a pooled keep-alive socket can be closed
            // by the server between calls and then fail the next request.
            connection: "close",
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          },
          body: payload === undefined ? undefined : JSON.stringify(payload),
        });
      } catch (err) {
        throw new Error(
          "OpenCode request failed (" + method + " " + endpoint + "): " + err.message +
          "\nserver log tail:\n" + this.log.slice(-2000),
        );
      }
      const text = await response.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (ignored) { /* Not JSON. */ }
      return { status: response.status, text, json };
    },

    // Spawn the server process. `state` keeps the log across restarts.
    async spawn() {
      this.port = await freePort();
      this.base = "http://127.0.0.1:" + this.port;
      const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(this.port)], {
        cwd: box.workspace,
        env: box.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      box.children.push(child);
      this.child = child;
      child.stdout.on("data", (chunk) => { this.log += chunk; });
      child.stderr.on("data", (chunk) => { this.log += chunk; });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      this.exited = exited;
      await waitFor(() => this.log.includes("server listening on " + this.base), "the OpenCode server to listen");
      await waitFor(async () => {
        try { return (await this.call("GET", "/api/session/active")).status === 200; } catch (err) { return false; }
      }, "the OpenCode HTTP API to answer");
      return this;
    },

    // Graceful stop.
    async stop() {
      if (!this.child || this.child.exitCode !== null) return;
      this.child.kill("SIGTERM");
      await this.exited;
    },

    // Abrupt crash: no shutdown hooks run, like a killed container.
    async crash() {
      if (!this.child || this.child.exitCode !== null) return;
      this.child.kill("SIGKILL");
      await this.exited;
    },

    // Restart against the same sandbox data (sessions, database, ledger).
    async restart() {
      await this.spawn();
      return this;
    },
  };
  t.after(() => server.stop());
  return server.spawn();
}

// Render the deployment parameters of a payload command. `{{NAME:default}}`
// uses the value from `parameters` when present, the default otherwise.
function renderParameters(source, parameters) {
  return source.replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) => {
    if (parameters[name] !== undefined) return parameters[name];
    return fallback === undefined ? match : fallback;
  });
}

// Run the real Dispatcher shell automation, extracted from the generated payload,
// with its deployment parameters pointed at the sandbox. This is exactly what
// the OpenCode runtime executes.
function runDispatcher(box, server, options = {}) {
  const command = loadCommand("dispatcher.automation.json");
  const worktrees = options.worktreeRoot || path.join(box.root, "worktrees");
  fs.mkdirSync(worktrees, { recursive: true });
  const rendered = renderParameters(command, {
    OPENCODE_SERVER: server.base,
    API_TRANSPORT: "http",
    DISPATCH_STATE_DIR: box.state,
    DISPATCH_WORKTREE_ROOT: worktrees,
    ...(options.maxRecoveryPrompts === undefined
      ? {}
      : { NUDGER_MAX_RECOVERY_PROMPTS: String(options.maxRecoveryPrompts) }),
    DISPATCH_WORKSPACE_ROOT: box.workspace,
    SYSTEM_SESSION_DIRECTORY: options.automationLocation || box.automationLocation,
    SYSTEM_SESSION_ID: options.systemSessionID || "ses_system",
    DISPATCHER_LOCK_NAME: "opencode-dispatcher-" + path.basename(box.root),
    WORKTREE_LOCK_NAME: "opencode-worktree-" + path.basename(box.root),
  })
    // The payload logs to the container journal (pid 1). In the sandbox that
    // is this test process, so keep the logs instead of failing on writes.
    .replaceAll("/proc/1/fd/1", "/proc/self/fd/1")
    .replaceAll("/proc/1/fd/2", "/proc/self/fd/2");
  return execFileSync("sh", ["-c", rendered], {
    cwd: box.workspace,
    env: box.env,
    encoding: "utf8",
  });
}

// Run the real OpenCode CLI against the sandbox server, as a deployment would.
function cli(box, server, args) {
  return execFileSync("opencode", ["--server", server.base, ...args], {
    env: box.env,
    encoding: "utf8",
  });
}

// Read the Nudger ledger from the sandbox state root (null when absent).
function readLedger(box, name = "nudger.json") {
  try {
    return JSON.parse(fs.readFileSync(path.join(box.state, name), "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

// A dispatcher-owned session ID: the dispatcher's deterministic shape.
function ownedSessionID(kind, number, digest = "deadbeef") {
  return "ses_dispatch_" + kind + "_" + number + "_" + digest;
}

// Create a session through the real API.
async function createSession(server, input) {
  const result = await server.call("POST", "/api/session", input);
  if (result.status !== 200) throw new Error("session create failed: " + result.text);
  return result.json.data;
}

// Send a prompt and wait until its execution settles.
async function promptAndWait(server, sessionID, payload) {
  const result = await server.call("POST", "/api/session/" + sessionID + "/prompt", payload);
  if (result.status !== 200) throw new Error("prompt failed: " + result.text);
  return result.json.data;
}

// Wait until a session has no running execution.
async function waitIdle(server, sessionID) {
  const result = await server.call("POST", "/api/experimental/session/" + sessionID + "/wait");
  if (result.status !== 204) throw new Error("wait failed: " + result.text);
}

// Wait until an admitted prompt was delivered and its execution settled.
// Waiting for the inbox to drain first closes the race where `wait` returns
// before the execution that the prompt just started has registered; the final
// check requires an idle watermark newer than `since` (the timestamp taken
// before the action that started the execution, default now) so a stale idle
// from an earlier turn cannot be mistaken for the new one.
async function drain(server, sessionID, options = {}) {
  const since = options.since === undefined ? Date.now() : options.since;
  await waitFor(async () => (await inbox(server, sessionID)).length === 0, "the inbox of " + sessionID + " to drain");
  await waitIdle(server, sessionID);
  await waitFor(async () => {
    const info = await sessionInfo(server, sessionID);
    const active = (await server.call("GET", "/api/session/active")).json.data;
    const idle = (info.time && info.time.idle) || 0;
    const busy = (info.time && info.time.busy) || 0;
    return !active[sessionID] && idle >= since && idle >= busy;
  }, "the execution of " + sessionID + " to settle", 60000);
}

// The deterministic recovery prompt ID the Nudger derives from the session,
// the assignment and the attempt number.
function recoveryPromptID(sessionID, taskID, attempt) {
  return "msg_" + crypto.createHash("sha256").update([sessionID, taskID, attempt].join("|")).digest("hex").slice(0, 26);
}

// A system session the dispatcher reports failures to.
async function createSystemSession(server, id = "ses_system") {
  return createSession(server, { id, title: "System (DO NOT TOUCH)" });
}

// A dispatcher-owned ticket session with one settled ordinary assignment.
async function ownedSession(server, options = {}) {
  const session = await createSession(server, {
    id: options.id || ownedSessionID("issue", 4),
    title: options.title || "integration ticket",
  });
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: options.task || "Implement the ticket.",
    metadata: { dispatch: true },
  });
  assert.equal(admitted.status, 200);
  await drain(server, session.id);
  return { session, task: admitted.json.data };
}

// All messages of a session, newest first (the order the Nudger reads).
async function messages(server, sessionID) {
  const result = await server.call("GET", "/api/session/" + sessionID + "/message?limit=100&order=desc");
  if (result.status !== 200) throw new Error("message list failed: " + result.text);
  return result.json.data;
}

// Pending inbox items of a session, oldest first.
async function inbox(server, sessionID) {
  const result = await server.call("GET", "/api/session/" + sessionID + "/inbox");
  if (result.status !== 200) throw new Error("inbox failed: " + result.text);
  return result.json.data;
}

// The session record (outcome, timestamps, title).
async function sessionInfo(server, sessionID) {
  const result = await server.call("GET", "/api/session/" + sessionID);
  if (result.status !== 200) throw new Error("session get failed: " + result.text);
  return result.json.data;
}

// Recovery prompts recorded in the session transcript.
function recoveryMessages(list) {
  return list.filter((message) => message.type === "user" && message.metadata && message.metadata.nudgerRecovery === true);
}

// The text of the newest user message (empty when there is none).
function newestUserText(list) {
  const message = list.find((entry) => entry.type === "user");
  return message ? message.text || "" : "";
}

// Create a native automation through the real API.
async function createAutomation(server, input) {
  const result = await server.call("POST", "/api/experimental/automation", input);
  if (result.status !== 200) throw new Error("automation create failed: " + result.text);
  return result.json.data;
}

// The current automation records.
async function listAutomations(server) {
  const result = await server.call("GET", "/api/experimental/automation");
  if (result.status !== 200) throw new Error("automation list failed: " + result.text);
  return result.json.data;
}

// Run an active timer automation once now, awaiting the run.
async function runAutomationNow(server, id) {
  const result = await server.call("POST", "/api/experimental/automation/" + encodeURIComponent(id) + "/run");
  if (result.status !== 200) throw new Error("automation run failed: " + result.text);
  return result.json.data;
}

// Wait until a named automation has run once and reports an outcome.
async function waitAutomation(server, name, timeout = 90000) {
  let found = null;
  await waitFor(async () => {
    found = (await listAutomations(server)).find((entry) => entry.name === name) || null;
    return Boolean(found && found.lastOutcome);
  }, "automation " + name + " to run", timeout);
  return found;
}

module.exports = {
  PASSWORD,
  MARKER,
  BLOCKED,
  MockProvider,
  cli,
  createAutomation,
  createSession,
  createSystemSession,
  drain,
  inbox,
  lastUserText,
  listAutomations,
  messages,
  mockProvider,
  newestUserText,
  ownedSession,
  ownedSessionID,
  promptAndWait,
  readLedger,
  recoveryMessages,
  recoveryPromptID,
  renderParameters,
  runAutomationNow,
  runDispatcher,
  sandbox,
  sessionInfo,
  sleep,
  startServer,
  waitAutomation,
  waitFor,
  waitIdle,
  writeConfig,
};
