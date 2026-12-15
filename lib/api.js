// The local OpenCode server is the only API the automations talk to. The CLI
// carries the configured authorization, so no credentials appear here.
const SERVER = "{{OPENCODE_SERVER:http://127.0.0.1:4096}}";

function api(method, endpoint, payload) {
  const args = ["--server", SERVER, "api", method, endpoint];
  if (payload !== undefined) args.push("--data", JSON.stringify(payload));
  const out = require("node:child_process").execFileSync("opencode", args, { encoding: "utf8" });
  return out ? JSON.parse(out) : null;
}
