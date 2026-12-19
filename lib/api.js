// The local OpenCode server is the only API the automations talk to. The CLI
// carries the configured authorization, so no credentials appear here.
const SERVER = "{{OPENCODE_SERVER:http://127.0.0.1:4096}}";

function api(method, endpoint, payload) {
  const args = ["--server", SERVER, "api", method, endpoint];
  if (payload !== undefined) args.push("--data", JSON.stringify(payload));
  // A whole API response is printed at once, and one message page of a long
  // session already approaches the 1 MiB child-process default. The larger
  // buffer matches the execution log read; without it a big page fails with
  // ENOBUFS instead of being parsed.
  const out = require("node:child_process").execFileSync("opencode", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return out ? JSON.parse(out) : null;
}
