// Regenerate the automation payloads from the component sources in poller/,
// runner/ and nudger/.
//
// The OpenCode automation API takes the whole code action as one JSON string,
// so the payload is generated here instead of being escaped by hand in shell.

const fs = require("node:fs");
const path = require("node:path");

const here = __dirname;
// The generated payloads are the deployment bundle shipped in the image.
const out = path.join(here, "dispatch");
function embedInstructions(file, marker) {
  const source = fs.readFileSync(file, "utf8");
  const pattern = new RegExp("/\\* " + marker.toUpperCase() + "_TEXT:instructions \\*/ null", "g");
  const matches = source.match(pattern) || [];
  if (matches.length !== 1) {
    throw new Error(marker + ": expected exactly one instructions marker, found " + matches.length);
  }
  const instructions = fs.readFileSync(path.join(path.dirname(file), "instructions.txt"), "utf8").trimEnd();
  if (!instructions.trim()) throw new Error(marker + ": instructions must not be empty");
  return source.replace(pattern, () => JSON.stringify(instructions));
}
const code = embedInstructions(path.join(here, "poller", "github", "code.js"), "poller");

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
    code: bundle([], code),
  },
};

fs.writeFileSync(path.join(out, "poller-github.automation.json"), JSON.stringify(payload, null, 2) + "\n");
console.log("poller-github.automation.json written");

// Maintenance roles run as model-free shell automations: their programs are
// embedded in the command, so they need no file at runtime. One role per
// automation: the nudger only nudges, the cleaner only cleans.
function shellPayload(name, source, interval, heredoc, libs) {
  let body = fs.readFileSync(path.join(here, source), "utf8");
  if (name === "nudger") {
    body = body.replace(/\/\* NUDGER_TEXT:(recovery|exhausted) \*\/ null/g, (_, name) =>
      JSON.stringify(fs.readFileSync(path.join(here, "nudger", name + ".txt"), "utf8").trimEnd()));
  }
  const program = bundle(libs || [], body);
  return {
    name,
    trigger: { type: "every", every: interval },
    action: { type: "shell", command: "node <<'" + heredoc + "'\n" + program + heredoc },
  };
}

const maintenance = [
  ["nudger.automation.json", shellPayload("nudger", "nudger/code.js", "{{NUDGER_INTERVAL:10 minutes}}", "NUDGER_EOF", ["log", "api", "ledger"])],
];
for (const [file, payload] of maintenance) {
  fs.writeFileSync(path.join(out, file), JSON.stringify(payload, null, 2) + "\n");
  console.log(file + " written");
}

// The runner drains the poller queue: a model-free shell automation.
const runner = bundle(["log", "api", "ledger"], embedInstructions(path.join(here, "runner", "code.js"), "runner"));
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
