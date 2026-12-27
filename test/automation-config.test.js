// Tests for the dispatcher-owned automation location configuration.
//
// Both automations execute their code actions in the automation location, so
// its OpenCode project config must keep the location services loaded: when an
// idle location unloads, its permission service closes and a code action that
// overlaps the unload fails with Permission.DeclinedError. The workspace root
// is left alone: project sessions there follow the normal idle timeout. Each
// test runs the deployed dispatcher payload from dist/ against a temporary
// sandbox and a fake OpenCode CLI.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const h = require("./helpers");

const DISPATCHER = h.loadCommand("dispatcher.automation.json");
const CONFIG_FILE = "opencode.jsonc";
const CONFIG = [
  "{",
  '  "$schema": "https://opencode.ai/config.json",',
  "  // The poller and dispatcher automations execute their code actions in this",
  "  // location. Keep its services loaded so an idle unload cannot race an",
  "  // automation run and close the permission service mid-run.",
  '  "experimental": {',
  '    "location_idle_timeout": false',
  "  }",
  "}",
  ""
].join("\n");

test("the automation location project config disables the idle timeout", () => {
  assert.deepEqual(JSON.parse(CONFIG.replace(/^\s*\/\/.*$/gm, "")), {
    $schema: "https://opencode.ai/config.json",
    experimental: { location_idle_timeout: false }
  });
});

test("a dispatcher pass creates the automation location config", (t) => {
  const box = h.sandbox(t);
  const file = path.join(box.automationLocation, CONFIG_FILE);
  assert.equal(fs.existsSync(file), false, "the sandbox starts without the config");

  const out = h.run(box, DISPATCHER);

  assert.equal(fs.readFileSync(file, "utf8"), CONFIG);
  assert.match(out, /automation config updated/);
  assert.equal(
    fs.existsSync(path.join(box.workspace, CONFIG_FILE)),
    false,
    "the workspace root is not pinned"
  );
});

test("a dispatcher pass restores a changed config and leaves a current file untouched", (t) => {
  const box = h.sandbox(t);
  const file = path.join(box.automationLocation, CONFIG_FILE);
  fs.writeFileSync(file, "{}\n");

  const repaired = h.run(box, DISPATCHER);
  assert.equal(fs.readFileSync(file, "utf8"), CONFIG);
  assert.match(repaired, /automation config updated/);

  const inode = fs.statSync(file).ino;
  const current = h.run(box, DISPATCHER);
  assert.equal(fs.readFileSync(file, "utf8"), CONFIG);
  assert.doesNotMatch(current, /automation config updated/, "a current config is not rewritten");
  assert.equal(fs.statSync(file).ino, inode, "a current config keeps its inode");
});

test("a config update failure is reported without failing the pass", (t) => {
  const box = h.sandbox(t);
  // A directory at the config path makes the read and the write fail.
  fs.mkdirSync(path.join(box.automationLocation, CONFIG_FILE));

  h.run(box, DISPATCHER);

  const reports = JSON.parse(fs.readFileSync(path.join(box.state, "runner-reports.json"), "utf8"));
  const keys = Object.keys(reports.notified);
  assert.ok(keys.some((key) => key.startsWith("dispatcher|update automation config|")), "the failure is reported");
  assert.deepEqual(reports.pending, {}, "the report was delivered");
});
