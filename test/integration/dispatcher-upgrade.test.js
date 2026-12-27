// Upgrade the real OpenCode registrations without running a scheduled job.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  createAutomation, createSession, listAutomations, sandbox, sessionInfo, sleep, startServer
} = require("./opencode-harness.js");
const { BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN } = require("../identity.js");

test("upgrade replaces Dispatcher, retires the managed Nudger and converges", { timeout: 90000 }, async t => {
  const box = sandbox(t);
  const server = await startServer(t, box);
  const session = await createSession(server, {
    id: "ses_system", title: "System (DO NOT TOUCH)", location: { directory: box.workspace },
    permissions: [{ action: "shell", resource: "*", effect: "allow" }]
  });
  const trigger = { type: "every", every: "1 hour" };
  const legacy = "node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode, from a git\nNUDGER_EOF";
  for (const [name, command] of [["nudger", legacy], ["dispatcher", "true"]]) {
    await createAutomation(server, {
      name, trigger, sessionID: session.id, action: { type: "shell", command }
    });
  }

  const root = path.resolve(__dirname, "../..");
  const file = "dispatcher.automation.json";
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
  assert.deepEqual(list.map(a => a.name), ["dispatcher"]);
  assert.equal(list[0].status, "active");
  assert.match(list[0].action.command, /function recoverSessions\(/);
  reconcile();
  assert.deepEqual((await listAutomations(server)).map(a => a.id), [list[0].id]);
});

test("moves the system session out of the workspace and relocates its automations", { timeout: 90000 }, async t => {
  const box = sandbox(t);
  const server = await startServer(t, box);
  const input = { id: "ses_system", title: "System (DO NOT TOUCH)", location: { directory: box.workspace } };
  const session = await createSession(server, {
    ...input,
    permissions: [{ action: "shell", resource: "*", effect: "allow" }]
  });
  const payload = {
    name: "dispatcher",
    trigger: { type: "every", every: "1 minute" },
    action: { type: "shell", command: "echo dispatcher" }
  };
  const old = await createAutomation(server, { ...payload, sessionID: session.id });
  assert.equal(old.directory, box.workspace, "the automation starts in the old location");

  const dispatch = path.join(box.root, "dispatch");
  fs.mkdirSync(dispatch);
  fs.writeFileSync(path.join(dispatch, "dispatcher.automation.json"), JSON.stringify(payload));
  const root = path.resolve(__dirname, "../..");
  const reconcile = () => execFileSync(process.execPath, [path.join(root, "reconciler.js"), "--once"], {
    env: {
      ...box.env,
      OPENCODE_SERVER: server.base,
      DISPATCH_DIR: dispatch,
      SYSTEM_SESSION_DIRECTORY: box.automationLocation,
      BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN
    }
  });

  // A move lands at a safe boundary; reconcile until both the session and the
  // automation are in the automation location.
  let located = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    reconcile();
    const moved = await sessionInfo(server, session.id);
    located = (await listAutomations(server)).find(a => a.name === "dispatcher");
    if (moved.location.directory === box.automationLocation &&
        located && located.directory === box.automationLocation) break;
    await sleep(200);
  }

  assert.equal(located.directory, box.automationLocation, "the automation runs in the new location");
  assert.notEqual(located.id, old.id, "the automation is recreated in the new project");
  assert.equal(located.sessionID, session.id);
  const id = located.id;
  reconcile();
  assert.deepEqual((await listAutomations(server)).map(a => a.id), [id], "a settled pair is not replaced again");
});
