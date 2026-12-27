// Assemble the deployment bundle in dist/ from the component sources in
// poller/, dispatcher/ and the shared lib/.
//
// The OpenCode automation API takes the whole code action as one JSON string,
// so the payload is generated here instead of being escaped by hand in shell.

const fs = require("node:fs");
const path = require("node:path");

const here = __dirname;

// Text templates are embedded at build time: a /* <MARKER>_TEXT:<name> */ null
// marker becomes the JSON literal of <name>.txt or <name>.js (a string) or
// <name>.json (an object) from the component directory. Prompts live in .txt
// files and automation templates in .js files so the two stay visually
// distinct. A required template must appear exactly once, so a marker lost or
// duplicated by an edit fails the build instead of shipping a program with a
// null constant. The artifact is self-contained: nothing is read at runtime.
function embedTexts(file, marker, required) {
  const source = fs.readFileSync(file, "utf8");
  const directory = path.dirname(file);
  const seen = {};
  const embedded = source.replace(new RegExp("/\\* " + marker.toUpperCase() + "_TEXT:([a-z][a-z0-9.]*) \\*/ null", "g"), (match, name) => {
    seen[name] = (seen[name] || 0) + 1;
    for (const extension of [".txt", ".js", ".json"]) {
      const template = path.join(directory, name + extension);
      if (!fs.existsSync(template)) continue;
      const content = fs.readFileSync(template, "utf8");
      if (!content.trim()) throw new Error(marker + ": " + name + extension + " must not be empty");
      return JSON.stringify(extension === ".json" ? JSON.parse(content) : content.trimEnd());
    }
    throw new Error(marker + ": no text template named " + name);
  });
  for (const name of required || []) {
    if (seen[name] !== 1) throw new Error(marker + ": expected exactly one " + name + " marker, found " + (seen[name] || 0));
  }
  return embedded;
}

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

// Backend block-watch templates use the watcher.<type>.js naming convention.
// Discovering them here keeps adding a backend to its template file and the
// dispatcher's prefix mapping only.
function watcherTemplates(directory) {
  return fs.readdirSync(directory)
    .filter((name) => /^watcher\.[a-z][a-z0-9.]*\.js$/.test(name))
    .map((name) => name.slice(0, -".js".length))
    .sort();
}

// The complete deployment bundle.
function build() {
  // The assembled payloads are shipped in the runtime image next to the
  // reconciler.
  const out = path.join(here, "dist");
  // A fresh bundle every time: a stale payload from an older layout must not
  // survive in dist/.
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const code = embedTexts(path.join(here, "poller", "github", "code.js"), "poller", ["instructions"]);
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

  const dispatcherDirectory = path.join(here, "dispatcher");
  const source = embedTexts(path.join(dispatcherDirectory, "code.js"), "dispatcher", [
    "instructions",
    "nudge",
    "exhausted",
    "sources",
    "wake",
    ...watcherTemplates(dispatcherDirectory)
  ]);
  const dispatcher = bundle(["log", "api", "ledger", "queue"], source);
  const dispatcherPayload = {
    name: "dispatcher",
    trigger: {
      type: "every",
      every: "{{DISPATCHER_INTERVAL:1 minute}}",
    },
    action: {
      type: "shell",
      command: "node <<'DISPATCHER_EOF'\n" + dispatcher + "DISPATCHER_EOF",
    },
  };

  fs.writeFileSync(path.join(out, "dispatcher.automation.json"), JSON.stringify(dispatcherPayload, null, 2) + "\n");
  console.log("dispatcher.automation.json written");
}

if (require.main === module) build();

module.exports = { embedTexts, stripComments, bundle, build };
