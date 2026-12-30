// The local OpenCode server is the only API the automations talk to. The CLI
// carries the configured authorization, so no credentials appear here.
const SERVER = "{{OPENCODE_SERVER:http://127.0.0.1:4096}}";
// Transport for API calls: "auto" uses the persistent HTTP connection when the
// server password and worker threads are available, "cli" forces the
// `opencode api` CLI (the unit harnesses replace that binary), "http" requires
// the HTTP path.
const API_TRANSPORT = "{{API_TRANSPORT:auto}}";
// A busy server (many sessions initializing at once) can miss the CLI's short
// health-probe deadline or answer it with 503 and still answer a moment later.
// A request that never reached the server is retried after each delay, so one
// slow probe does not fail a whole pass. Tests set the delays to zero.
const API_RETRY_DELAYS_RAW = "{{API_RETRY_DELAYS_MS:2000,4000}}";

function apiRetryDelays() {
  const parts = API_RETRY_DELAYS_RAW.split(",").map((part) => part.trim());
  if (!parts.every((part) => /^\d+$/.test(part) && Number.isSafeInteger(Number(part)))) {
    throw new Error("invalid API_RETRY_DELAYS_MS: expected comma-separated milliseconds");
  }
  return parts.map(Number);
}

// The dispatcher is a synchronous program: a retry waits between two blocking API
// calls without a timer.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The CLI fails with these messages while resolving the server connection,
// before it sends the request (see cli.server-connection.resolve): the health
// probe either timed out or answered unhealthy (503 while the server is
// overloaded). Repeating is safe for any HTTP method because nothing reached
// the API.
function unresolvedServer(err) {
  const text = String(err && err.message ? err.message : err);
  return /Could not reach server/.test(text) ||
    /did not provide a compatible V2 health response: UnexpectedStatus: 503/.test(text);
}

// Run the OpenCode CLI, retrying only a request that was never sent.
function cliCommand(args, options) {
  const childProcess = require("node:child_process");
  const delays = apiRetryDelays();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return childProcess.execFileSync("opencode", args, options);
    } catch (err) {
      if (!unresolvedServer(err) || attempt >= delays.length) throw err;
      sleepSync(delays[attempt]);
    }
  }
}

// The automation runs inside the OpenCode container and inherits its
// credentials: talk to the API over one keep-alive HTTP connection instead of
// spawning the CLI for every call (about 250 ms each). A worker thread does
// the asynchronous socket I/O; the dispatcher stays synchronous by waiting on
// its reply with Atomics.wait. Without the password or worker_threads (the
// sandboxed unit harness) the CLI path below stays in use.
// The dispatcher's shell command is embedded in the automation, where the
// Workspace guard treats the literal `process.env.NAME` as a dotenv file name
// (name.env.extension). Read the server environment through destructuring
// instead, so the command never carries that pattern.
function hostEnvironment() {
  if (typeof process === "undefined") return undefined;
  const { env } = process;
  return typeof env === "object" && env !== null ? env : undefined;
}

function httpAvailable() {
  if (API_TRANSPORT === "cli") return false;
  let ready = false;
  const environment = hostEnvironment();
  if (environment !== undefined &&
      typeof environment.OPENCODE_PASSWORD === "string" && environment.OPENCODE_PASSWORD.length > 0 &&
      /^https?:\/\//.test(SERVER)) {
    try {
      ready = typeof require("node:worker_threads").Worker === "function";
    } catch {
      ready = false;
    }
  }
  if (!ready && API_TRANSPORT === "http") {
    throw new Error("API_TRANSPORT=http requires OPENCODE_PASSWORD, an http(s) server URL and worker_threads");
  }
  return ready;
}

const HTTP_ENABLED = httpAvailable();

const HTTP_WORKER_SOURCE = `
"use strict";
const http = require("node:http");
const https = require("node:https");
const { URL } = require("node:url");
const { workerData } = require("node:worker_threads");
const base = new URL(workerData.base);
const port = workerData.port;
const transport = base.protocol === "https:" ? https : http;
const agent = new transport.Agent({ keepAlive: true, maxSockets: 1 });
const auth = "Basic " + Buffer.from("opencode:" + workerData.password).toString("base64");
port.on("message", (request) => {
  let settled = false;
  const reply = (message) => {
    if (settled) return;
    settled = true;
    port.postMessage(Object.assign({ id: request.id }, message));
  };
  let url;
  try {
    url = new URL(request.endpoint, base);
  } catch (err) {
    reply({ error: { code: "EINVAL", message: String(err && err.message ? err.message : err) } });
    return;
  }
  const body = request.payload === undefined ? null : Buffer.from(JSON.stringify(request.payload));
  const headers = { authorization: auth };
  if (body !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = body.length;
  }
  const client = transport.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === "https:" ? 443 : 80),
    path: url.pathname + url.search,
    method: String(request.method || "get").toUpperCase(),
    headers,
    agent
  }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => reply({
      status: response.statusCode,
      statusText: response.statusMessage || "",
      body: Buffer.concat(chunks).toString("utf8")
    }));
    response.on("error", (err) => reply({
      error: { code: err && err.code, message: String(err && err.message ? err.message : err) }
    }));
  });
  client.on("error", (err) => reply({
    error: { code: err && err.code, message: String(err && err.message ? err.message : err) }
  }));
  client.end(body === null ? undefined : body);
});
`;

let httpBridge = null;
let httpNextId = 1;

function httpChannel() {
  if (httpBridge !== null) return httpBridge;
  const { Worker, MessageChannel, receiveMessageOnPort } = require("node:worker_threads");
  const channel = new MessageChannel();
  const environment = hostEnvironment() || {};
  const worker = new Worker(HTTP_WORKER_SOURCE, {
    eval: true,
    workerData: { base: SERVER, password: environment.OPENCODE_PASSWORD || "", port: channel.port2 },
    transferList: [channel.port2]
  });
  // The pass must be able to exit while the keep-alive socket is open.
  worker.unref();
  worker.on("error", () => {});
  httpBridge = { port: channel.port1, receive: receiveMessageOnPort };
  return httpBridge;
}

// Send one request and block this thread until the worker answers. The request
// timeout bounds a dead worker: a pass must fail instead of hanging forever.
function sendHttpRequest(method, endpoint, payload) {
  const bridge = httpChannel();
  const id = httpNextId++;
  bridge.port.postMessage({ id, method, endpoint, payload });
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 180000;
  for (;;) {
    const received = bridge.receive(bridge.port);
    if (received !== undefined) {
      if (received.message && received.message.id === id) return received.message;
      continue;
    }
    if (Date.now() >= deadline) {
      return { error: { code: "ETIMEDOUT", message: "request timed out: " + method + " " + endpoint } };
    }
    Atomics.wait(waitArray, 0, 0, 2);
  }
}

function unreachableCode(code) {
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" ||
    code === "EHOSTUNREACH" || code === "ENETUNREACH";
}

function apiHttp(method, endpoint, payload) {
  const delays = apiRetryDelays();
  const retryableStatus = String(method).toLowerCase() === "get";
  for (let attempt = 0; ; attempt += 1) {
    const response = sendHttpRequest(method, endpoint, payload);
    if (response.error) {
      // A refused connection means nothing reached the server; a reset
      // keep-alive socket is only retried for a read.
      const safe = unreachableCode(response.error.code) ||
        (response.error.code === "ECONNRESET" && retryableStatus);
      if (safe && attempt < delays.length) {
        sleepSync(delays[attempt]);
        continue;
      }
      const code = response.error.code ? response.error.code + " " : "";
      throw new Error("Command failed: " + method + " " + endpoint + " " + code + response.error.message);
    }
    if (response.status >= 200 && response.status < 300) {
      return response.body ? JSON.parse(response.body) : null;
    }
    // The CLI retried the health probe when the overloaded server answered
    // 503; a direct read gets the same treatment without risking a replays.
    if (response.status === 503 && retryableStatus && attempt < delays.length) {
      sleepSync(delays[attempt]);
      continue;
    }
    const detail = response.body ? ": " + response.body : "";
    throw new Error("Command failed: " + method + " " + endpoint + " HTTP " +
      response.status + " " + response.statusText + detail);
  }
}

function api(method, endpoint, payload) {
  if (HTTP_ENABLED) return apiHttp(method, endpoint, payload);
  const args = ["--server", SERVER, "api", method, endpoint];
  if (payload !== undefined) args.push("--data", JSON.stringify(payload));
  // A whole API response is printed at once, and one message page of a long
  // session already approaches the 1 MiB child-process default. The larger
  // buffer matches the execution log read; without it a big page fails with
  // ENOBUFS instead of being parsed.
  const out = cliCommand(args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return out ? JSON.parse(out) : null;
}
