// Upgrade the real OpenCode registrations without running a scheduled job.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  createAutomation, createSession, listAutomations, sandbox, startServer
} = require("./opencode-harness.js");
const { BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN } = require("../identity.js");

test("upgrade replaces Runner, retires the managed Nudger and converges", { timeout: 90000 }, async t => {
  const box = sandbox(t);
  const server = await startServer(t, box);
  const session = await createSession(server, {
    id: "ses_system", title: "System (DO NOT TOUCH)", location: { directory: box.workspace },
    permissions: [{ action: "shell", resource: "*", effect: "allow" }]
  });
  const trigger = { type: "every", every: "1 hour" };
  const legacy = "node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode, from a git\nNUDGER_EOF";
  for (const [name, command] of [["nudger", legacy], ["runner", "true"]]) {
    await createAutomation(server, {
      name, trigger, sessionID: session.id, action: { type: "shell", command }
    });
  }

  const root = path.resolve(__dirname, "../..");
  const file = "runner.automation.json";
  fs.copyFileSync(path.join(root, "dist", file), path.join(box.root, file));
  const reconcile = () => execFileSync(process.execPath, [path.join(root, "reconciler.js"), "--once"], {
    env: {
      ...box.env, OPENCODE_SERVER: server.base, DISPATCH_DIR: box.root,
      DISPATCH_STATE_DIR: box.state, DISPATCH_WORKSPACE_ROOT: box.workspace,
      DISPATCH_WORKTREE_ROOT: path.join(box.root, "worktrees"), SYSTEM_SESSION_DIRECTORY: box.workspace,
      BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN
    }
  });
  reconcile();
  const list = await listAutomations(server);
  assert.deepEqual(list.map(a => a.name), ["runner"]);
  assert.equal(list[0].status, "active");
  assert.match(list[0].action.command, /function recoverSessions\(/);
  reconcile();
  assert.deepEqual((await listAutomations(server)).map(a => a.id), [list[0].id]);
});
