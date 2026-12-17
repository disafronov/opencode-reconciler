// Assemble the deployment bundle in dist/ from the component sources in
// poller/, runner/ and the shared lib/.
//
// The OpenCode automation API takes the whole code action as one JSON string,
// so the payload is generated here instead of being escaped by hand in shell.

const fs = require("node:fs");
const path = require("node:path");

const here = __dirname;
// The assembled payloads are shipped in the runtime image next to the
// reconciler.
const out = path.join(here, "dist");
// A fresh bundle every time: a stale payload from an older layout must not
// survive in dist/.
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
// Text templates are embedded at build time: a /* <MARKER>_TEXT:<name> */ null
// marker becomes the JSON literal of <name>.txt (a string) or <name>.json (an
// object) from the component directory. The artifact is self-contained, so
// nothing is read at runtime.
function embedTexts(file, marker) {
  const source = fs.readFileSync(file, "utf8");
  const directory = path.dirname(file);
  return source.replace(new RegExp("/\\* " + marker.toUpperCase() + "_TEXT:([a-z]+) \\*/ null", "g"), (match, name) => {
    for (const extension of [".txt", ".json"]) {
      const template = path.join(directory, name + extension);
      if (!fs.existsSync(template)) continue;
      const content = fs.readFileSync(template, "utf8");
      if (!content.trim()) throw new Error(marker + ": " + name + extension + " must not be empty");
      return JSON.stringify(extension === ".json" ? JSON.parse(content) : content.trimEnd());
    }
    throw new Error(marker + ": no text template named " + name);
  });
}
const code = embedTexts(path.join(here, "poller", "github", "code.js"), "poller");

// The deployed automation is a build artifact: a header that says so, then the
// shared library parts it uses, then the component program itself. There are
// no imports at runtime - the bundle is one self-contained program.
function lib(name) {
  return fs.readFileSync(path.join(here, "lib", name + ".js"), "utf8");
}
const HEADER = [
  "// This automation is reconciled from outside OpenCode, from a git",
  "// repository. Any change made here will be overwritten."
].join("\n");

// The artifact keeps no comments except the header: it is generated and
// nobody edits it in place. Lines inside template literals are data and are
// kept verbatim.
function stripComments(program) {
  const out = [];
  let inTemplate = false;
  for (const line of program.split("\n")) {
    const ticks = (line.match(/(^|[^\\])`/g) || []).length;
    if (!inTemplate && line.trim().startsWith("//")) continue;
    out.push(line);
    if (ticks % 2 === 1) inTemplate = !inTemplate;
  }
  return out.join("\n");
}

function bundle(libs, program) {
  const body = libs.map((name) => lib(name)).join("\n") + "\n" + program;
  return HEADER + "\n" + stripComments(body);
}

const payload = {
  name: "poller-github",
  sessionID: process.env.POLLER_SESSION_ID || "ses_github_assigned_work_poller",
  trigger: {
    type: "every",
    every: "{{POLLER_INTERVAL:5 minutes}}",
  },
  action: {
    type: "code",
    code: bundle(["queue"], code),
  },
};

fs.writeFileSync(path.join(out, "poller-github.automation.json"), JSON.stringify(payload, null, 2) + "\n");
console.log("poller-github.automation.json written");

// A local rebuild must not leave the previous deployment's trigger behind:
// dist/ is recreated at the start of the build.
const source = embedTexts(path.join(here, "runner", "code.js"), "runner");
const runner = bundle(["log", "api", "ledger", "queue"], source);
const runnerPayload = {
  name: "runner",
  trigger: {
    type: "every",
    every: "{{RUNNER_INTERVAL:1 minute}}",
  },
  action: {
    type: "shell",
    command: "node <<'RUNNER_EOF'\n" + runner + "RUNNER_EOF",
  },
};

fs.writeFileSync(path.join(out, "runner.automation.json"), JSON.stringify(runnerPayload, null, 2) + "\n");
console.log("runner.automation.json written");
