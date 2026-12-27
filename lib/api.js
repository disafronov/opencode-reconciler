// The local OpenCode server is the only API the automations talk to. The CLI
// carries the configured authorization, so no credentials appear here.
const SERVER = "{{OPENCODE_SERVER:http://127.0.0.1:4096}}";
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

// The dispatcher is a synchronous program: a retry waits between two blocking CLI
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

function api(method, endpoint, payload) {
  const args = ["--server", SERVER, "api", method, endpoint];
  if (payload !== undefined) args.push("--data", JSON.stringify(payload));
  // A whole API response is printed at once, and one message page of a long
  // session already approaches the 1 MiB child-process default. The larger
  // buffer matches the execution log read; without it a big page fails with
  // ENOBUFS instead of being parsed.
  const out = cliCommand(args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return out ? JSON.parse(out) : null;
}
