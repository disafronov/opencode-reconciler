// Regression tests for the payload build: text-template embedding and its
// fail-fast validation.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { embedTexts } = require("../build-payload.js");

// A program file plus the templates next to it, in a throwaway directory.
function program(t, source, templates) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(templates || {})) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  const file = path.join(dir, "program.js");
  fs.writeFileSync(file, source);
  return file;
}

test("a text template becomes a string and a json template an object", (t) => {
  const file = program(t,
    "const A = /* DISPATCHER_TEXT:instructions */ null;\nconst B = /* DISPATCHER_TEXT:sources */ null;\n",
    { "instructions.txt": "line one\nline two\n", "sources.json": JSON.stringify({ ci: "x" }) });
  const code = embedTexts(file, "dispatcher", ["instructions", "sources"]);
  assert.match(code, /const A = "line one\\nline two";/);
  assert.match(code, /const B = \{"ci":"x"\};/);
});

test("a dotted template name is embedded", (t) => {
  const file = program(t,
    "const W = /* DISPATCHER_TEXT:watcher.github */ null;\n",
    { "watcher.github.js": "const github = true;\n" });
  const code = embedTexts(file, "dispatcher", ["watcher.github"]);
  assert.match(code, /const W = "const github = true;";/);
});

test("a missing required marker fails the build", (t) => {
  const file = program(t, "const A = 1;\n", { "instructions.txt": "x" });
  assert.throws(() => embedTexts(file, "dispatcher", ["instructions"]),
    /expected exactly one instructions marker, found 0/);
});

test("a duplicated required marker fails the build", (t) => {
  const file = program(t, "const A = /* DISPATCHER_TEXT:instructions */ null;\nconst B = /* DISPATCHER_TEXT:instructions */ null;\n",
    { "instructions.txt": "x" });
  assert.throws(() => embedTexts(file, "dispatcher", ["instructions"]),
    /expected exactly one instructions marker, found 2/);
});

test("a marker without a template fails the build", (t) => {
  const file = program(t, "const A = /* DISPATCHER_TEXT:missing */ null;\n", {});
  assert.throws(() => embedTexts(file, "dispatcher", []), /no text template named missing/);
});

test("an empty template fails the build", (t) => {
  const file = program(t, "const A = /* DISPATCHER_TEXT:instructions */ null;\n", { "instructions.txt": "  \n" });
  assert.throws(() => embedTexts(file, "dispatcher", ["instructions"]), /instructions\.txt must not be empty/);
});

test("no automation payload carries a dotenv-file-like token", () => {
  // The workspace env guard rejects shell commands that name something shaped
  // like a dotenv file (for example the JS property chain `process.env.NAME`).
  const directory = path.join(__dirname, "..", "dist");
  for (const file of ["dispatcher.automation.json", "poller-github.automation.json"]) {
    const payload = JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
    assert.doesNotMatch(JSON.stringify(payload.action), /\.env\./, file);
  }
});
