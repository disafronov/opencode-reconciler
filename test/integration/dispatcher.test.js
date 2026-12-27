// Black-box integration tests for the Dispatcher automation against a real
// OpenCode server and CLI. Only the external model provider is mocked.
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  createSession,
  messages,
  mockProvider,
  readLedger,
  runDispatcher,
  sandbox,
  sessionInfo,
  startServer,
  waitFor,
  writeConfig,
} = require("./opencode-harness.js");

const REPO = "acme/demo";
const KEY = REPO + "#1";
const { MAINTAINER_LOGIN } = require("../identity.js");
const LEDGER_KEY = "poller-github|" + KEY;
const STAMP = "2026-12-14T08:00:00.000Z";

// The deterministic worker session ID the Dispatcher derives from the item.
function workerId(entry, poller = "poller-github") {
  const service = poller.replace(/^poller-/, "").replace(/[^A-Za-z0-9]+/g, "_");
  const repo = entry.repo.replace(/[^A-Za-z0-9]+/g, "_");
  const digest = crypto.createHash("sha1").update([poller, entry.repo, entry.ticketType, entry.number].join("|")).digest("hex").slice(0, 8);
  return ("ses_" + service + "_" + repo + "_" + entry.ticketType + "_" + entry.number + "_" + digest).toLowerCase();
}

// A real project checkout in the sandbox workspace, shaped like the
// deployment (/srv/<host>/<owner>/<repo> -> box.workspace/<host>/<owner>/<repo>).
function projectRepo(box) {
  const repo = path.join(box.workspace, "github.com", "acme", "demo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  const git = (args) => require("node:child_process").execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Dispatcher Test"]);
  git(["config", "user.email", "dispatcher@example.test"]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return repo;
}

// One queued activity as the GitHub poller emits it under queue contract v2.
function queuedEntry(box, overrides = {}) {
  return Object.assign({
    key: KEY,
    contractVersion: 2,
    ticketType: "issue",
    number: 1,
    stamp: STAMP,
    url: "https://github.com/acme/demo/issues/1",
    title: REPO + "#1: fix it",
    repo: REPO,
    kind: "issue assigned",
    author: MAINTAINER_LOGIN,
    event: { at: STAMP, author: MAINTAINER_LOGIN, source: "comment", id: 10 },
    dispatch: true,
    directory: path.join(box.workspace, "github.com", "acme", "demo"),
    text: "Follow-up: please also handle the failed delivery."
  }, overrides);
}

// Seed a poller automation whose state the Dispatcher drains. A code action
// returns the state literally; replacing it deletes the old automation and
// mounts a new one with the next state, exactly like a Poller rewriting its
// queue between passes.
async function seedPoller(server, box, state) {
  const seedSession = await createSession(server, { title: "poller state seed" });
  const mount = async (next) => {
    const created = await server.call("POST", "/api/experimental/automation", {
      name: "poller-github",
      sessionID: seedSession.id,
      trigger: { type: "every", every: "1 hour" },
      action: { type: "code", code: "return { state: " + JSON.stringify(next) + " };" }
    });
    if (created.status !== 200) throw new Error("automation create failed: " + created.text);
    const automation = created.json.data;
    const run = await server.call("POST", "/api/experimental/automation/" + automation.id + "/run");
    if (run.status !== 200) throw new Error("automation run failed: " + run.text);
    await waitFor(async () => {
      const current = await server.call("GET", "/api/experimental/automation/" + automation.id);
      return JSON.stringify((current.json || {}).data && current.json.data.state) === JSON.stringify(next);
    }, "the poller state to update");
    return automation.id;
  };
  const first = await mount(state);
  return async (next) => {
    await server.call("DELETE", "/api/experimental/automation/" + first);
    return mount(next);
  };
}

// A poller automation that has stopped with its state kept, like the output
// budget's explicit recovery path returns it (done, no state in the result).
async function seedStoppedPoller(server, state) {
  const seedSession = await createSession(server, { title: "stopped poller seed" });
  const created = await server.call("POST", "/api/experimental/automation", {
    name: "poller-github",
    sessionID: seedSession.id,
    trigger: { type: "every", every: "1 hour" },
    action: { type: "code", code: "return { state: " + JSON.stringify(state) + ", done: true };" }
  });
  if (created.status !== 200) throw new Error("automation create failed: " + created.text);
  const id = created.json.data.id;
  const run = await server.call("POST", "/api/experimental/automation/" + id + "/run");
  if (run.status !== 200) throw new Error("automation run failed: " + run.text);
  await waitFor(async () => {
    const current = (await server.call("GET", "/api/experimental/automation/" + id)).json.data;
    return current.status === "done" && JSON.stringify(current.state) === JSON.stringify(state);
  }, "the poller to stop with its state kept");
  return (await server.call("GET", "/api/experimental/automation/" + id)).json.data;
}

// The system session is part of every real session inventory.
function systemSession(server) {
  return createSession(server, { id: "ses_system", title: "System (DO NOT TOUCH)" });
}

// Prompt texts delivered to a session, oldest first.
async function userTexts(server, sessionID) {
  const list = await messages(server, sessionID);
  return list.filter((message) => message.type === "user").map((message) => message.text || "");
}

test("dispatcher creates a session with an explicit ID in a dedicated worktree and delivers the v2 prompt", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await systemSession(server);
  const repo = projectRepo(box);
  const entry = queuedEntry(box);
  await seedPoller(server, box, { pending: [entry] });

  runDispatcher(box, server);

  const id = workerId(entry);
  const info = await sessionInfo(server, id);
  assert.ok(info.location.directory.startsWith(path.join(box.root, "worktrees") + path.sep), "the session starts in a managed worktree");
  assert.notEqual(info.location.directory, repo, "never in the shared checkout");
  await waitFor(async () => (await userTexts(server, id)).some(
    (text) => text.includes(entry.text) && text.includes("Execution contract:") && text.includes("Never emit [DISPATCH:COMPLETED] or [DISPATCH:BLOCKED] on your own.") && text.includes("Only emit either marker when explicitly asked to do so")
  ), "the v2 prompt to be delivered");
  assert.equal(readLedger(box, "runner.json").processed[LEDGER_KEY], entry.stamp);
});

test("dispatcher reuses an existing valid legacy worktree instead of creating a session", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await systemSession(server);
  const repo = projectRepo(box);
  const entry = queuedEntry(box);
  const worktree = path.join(box.root, "worktrees", "legacy-issue1");
  require("node:child_process").execFileSync("git", ["-C", repo, "worktree", "add", "-b", "issue-1", worktree, "origin/main"]);
  const id = workerId(entry);
  await createSession(server, { id, title: entry.title, location: { directory: worktree } });
  await seedPoller(server, box, { pending: [entry] });

  runDispatcher(box, server);

  const listed = (await server.call("GET", "/api/session?limit=100")).json.data;
  assert.equal(listed.filter((session) => session.location.directory === worktree).length, 1, "no duplicate session is created");
  assert.ok((await userTexts(server, id)).some((text) => text.includes(entry.text)), "the existing session receives its work");
  assert.equal(readLedger(box, "runner.json").processed[LEDGER_KEY], entry.stamp);
});

test("dispatcher leaves a v1 queue entry pending until the producer migrates it", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await systemSession(server);
  projectRepo(box);
  const migrated = queuedEntry(box);
  const legacy = { ...migrated, text: "old mixed policy" };
  delete legacy.contractVersion;
  delete legacy.ticketType;
  const update = await seedPoller(server, box, { pending: [legacy] });

  const first = runDispatcher(box, server);
  assert.match(first, /waiting for producer queue contract v2/);
  assert.equal(readLedger(box, "runner.json"), null, "nothing is acknowledged");
  assert.equal((await server.call("GET", "/api/session/" + workerId(migrated))).status, 404, "no worker session is started");

  // The poller migrates its own queue: same identity and stamp, v2 contract.
  await update({ pending: [migrated] });
  runDispatcher(box, server);

  assert.ok((await userTexts(server, workerId(migrated))).some((text) => text.includes(migrated.text)));
  assert.equal(readLedger(box, "runner.json").processed[LEDGER_KEY], migrated.stamp);
});

test("dispatcher moves an inactive session from the shared checkout into a worktree before delivering", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await systemSession(server);
  const repo = projectRepo(box);
  const entry = queuedEntry(box);
  const id = workerId(entry);
  await createSession(server, { id, title: entry.title, location: { directory: repo } });
  await seedPoller(server, box, { pending: [entry] });

  runDispatcher(box, server);

  const info = await sessionInfo(server, id);
  assert.ok(info.location.directory.startsWith(path.join(box.root, "worktrees") + path.sep), "the session is relocated");
  assert.ok((await userTexts(server, id)).some((text) => text.includes(entry.text)), "the recovered session receives its work");
  assert.equal(readLedger(box, "runner.json").processed[LEDGER_KEY], entry.stamp);
});

test("dispatcher drains a stopped poller and a recreated poller keeps the remaining work without duplicate delivery", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await systemSession(server);
  projectRepo(box);
  const entry = queuedEntry(box);
  const stopped = await seedStoppedPoller(server, { pending: [entry] });
  assert.equal(stopped.status, "done", "the poller is stopped");

  // The recovery procedure starts by draining: the Dispatcher reads every poller's
  // durable state regardless of the automation status.
  runDispatcher(box, server);
  const id = workerId(entry);
  await waitFor(async () => (await userTexts(server, id)).some((text) => text.includes(entry.text)), "the queued work to be delivered");
  assert.equal(readLedger(box, "runner.json").processed[LEDGER_KEY], entry.stamp);

  // Then the automation is recreated with the live state as the bootstrap
  // seed, exactly like the reconciler carries it forward: the remaining work
  // survives.
  await server.call("DELETE", "/api/experimental/automation/" + stopped.id);
  const recreated = await server.call("POST", "/api/experimental/automation", {
    name: "poller-github",
    sessionID: stopped.sessionID,
    trigger: { type: "every", every: "1 hour" },
    action: { type: "code", code: "return { state: args };", args: stopped.state }
  });
  assert.equal(recreated.status, 200, recreated.text);
  const recreatedId = recreated.json.data.id;
  await server.call("POST", "/api/experimental/automation/" + recreatedId + "/run");
  await waitFor(async () => {
    const current = (await server.call("GET", "/api/experimental/automation/" + recreatedId)).json.data;
    return JSON.stringify(current.state) === JSON.stringify(stopped.state);
  }, "the recreated poller to adopt the live state");

  // The delivered stamp is in the Dispatcher ledger, so the recreated queue is not
  // delivered twice.
  runDispatcher(box, server);
  const texts = await userTexts(server, id);
  assert.equal(texts.filter((text) => text.includes(entry.text)).length, 1, "no duplicate delivery");
});
