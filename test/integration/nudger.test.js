// Black-box integration tests for Dispatcher recovery against a real
// OpenCode server and CLI. Only the external model provider is mocked.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  cli,
  createAutomation,
  createSession,
  drain,
  inbox,
  lastUserText,
  listAutomations,
  messages,
  mockProvider,
  ownedSessionID,
  readLedger,
  recoveryMessages,
  runAutomationNow,
  runDispatcher,
  sandbox,
  sessionInfo,
  startServer,
  waitFor,
  writeConfig,
  MARKER,
  BLOCKED,
  createSystemSession,
  ownedSession,
  recoveryPromptID,
} = require("./opencode-harness.js");

test("a final reply that is exactly the marker needs no recovery", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0);
  assert.deepEqual(await inbox(server, session.id), []);
  assert.equal(readLedger(box).sessions[session.id].status, "completed", "the completed assignment stops recovery");
  assert.equal(mock.chatRequests().length, 1, "the completed session is not prompted again");
});

test("a valid completed result is accepted without evidence checks", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER }));

  // A dispatcher-managed worktree with one local commit no remote has: the
  // dispatcher does not verify worktree or forge evidence.
  const worktree = path.join(box.root, "worktrees", "dispatch-issue-9-deadbeef");
  fs.mkdirSync(worktree, { recursive: true });
  execFileSync("git", ["-C", worktree, "init", "-q", "-b", "dispatch-issue-9-deadbeef"]);
  fs.writeFileSync(path.join(worktree, "work.txt"), "local work\n");
  execFileSync("git", ["-C", worktree, "add", "."]);
  execFileSync("git", ["-C", worktree, "-c", "user.name=test", "-c", "user.email=test@example.com",
    "commit", "-q", "-m", "local work"]);

  const session = await createSession(server, {
    id: ownedSessionID("issue", 9),
    title: "unpushed ticket",
    location: { directory: worktree },
  });
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "Implement the ticket.",
    metadata: { dispatch: true },
  });
  assert.equal(admitted.status, 200);
  await drain(server, session.id);

  runDispatcher(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0, "no evidence contradiction is raised");
  assert.equal(readLedger(box).sessions[session.id].status, "completed");
});

test("ordinary text triggers exactly one verification prompt", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "I changed some files but I am not done." }));

  const { session, task } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);

  const recovery = recoveryMessages(await messages(server, session.id));
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].id, recoveryPromptID(session.id, task.id, 1));
  assert.match(recovery[0].text, /^Review the assignment/);
  const record = readLedger(box).sessions[session.id];
  assert.equal(record.taskId, task.id);
  assert.equal(record.recoveryPrompts, 1);
  assert.equal(record.status, "tracking");
});

test("a result with extra text is not accepted as completion", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER + " but there is more to do" }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

test("a successful verification stops further prompts", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  // First the assignment answer, then the answer to the first recovery.
  mock.script((body, index) => ({ text: index === 0 ? "still working" : MARKER }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);
  runDispatcher(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);
  assert.equal(readLedger(box).sessions[session.id].status, "completed");
});

test("exhaustion is persisted and reported to the system session exactly once", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "never finished" }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);
  runDispatcher(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, "ses_system");
  runDispatcher(box, server, { maxRecoveryPrompts: 1 });

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.status, "exhausted");
  assert.equal(record.recoveryPrompts, 1);
  const reports = (await messages(server, "ses_system")).filter(
    (message) => message.type === "user" && /dispatcher recovery automation failure: recovery exhausted/.test(message.text || ""),
  );
  assert.equal(reports.length, 1, "the same exhaustion is reported once");
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

test("a new assignment resets an exhausted budget", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "never finished" }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);
  runDispatcher(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, "ses_system");
  assert.equal(readLedger(box).sessions[session.id].status, "exhausted");

  const next = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A completely new assignment.",
    metadata: { dispatch: true },
  });
  assert.equal(next.status, 200);
  await drain(server, session.id);

  runDispatcher(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.taskId, next.json.data.id);
  assert.equal(record.status, "tracking");
  assert.equal(record.recoveryPrompts, 1);
});

test("a blocked reply stops recovery without a failure report", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script((body, index) => ({ text: index === 0 ? "blocked on upstream" : BLOCKED }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);
  runDispatcher(box, server);

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.status, "blocked");
  assert.equal(record.recoveryPrompts, 1);
  assert.equal(readLedger(box, "nudger-reports.json"), null, "a declared block is not an automation failure");
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1, "no further recovery prompt");

  runDispatcher(box, server);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

test("a central block watcher wakes its blocked session and is cleaned up", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  const stateFile = path.join(box.root, "github-state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ issue: { state: "open" } }));
  writeConfig(box, mock.url, {
    mcp: {
      servers: {
        github: {
          type: "local",
          command: [process.execPath, path.join(__dirname, "mock-github-mcp.js")],
          environment: { MOCK_GITHUB_STATE: stateFile },
          timeout: { startup: 30000 },
        },
      },
    },
  });
  const server = await startServer(t, box);
  await createSystemSession(server);
  // The reply depends on the prompt, so unrelated turns (failure reports on
  // the system session) cannot consume the scripted sequence.
  mock.script((body) => {
    const text = lastUserText(body);
    if (text.includes("Blocked item(s) are now closed")) return { text: MARKER };
    if (text.includes("Review the assignment")) return { text: BLOCKED };
    if (text.includes("automation failure")) return { text: "noted" };
    return { text: "blocked on upstream" };
  });

  const { session } = await ownedSession(server);
  const sinceRecovery = Date.now();
  runDispatcher(box, server);
  await drain(server, session.id, { since: sinceRecovery });

  // The watcher is created once the mock GitHub MCP server is connected; a
  // pass that runs before that reports the failure and the next pass retries.
  let watcher = null;
  await waitFor(async () => {
    runDispatcher(box, server);
    watcher = (await listAutomations(server)).find((entry) => entry.name === "block-watch-github") || null;
    return Boolean(watcher);
  }, "the central block watcher", 60000);
  assert.equal(watcher.sessionID, "ses_system", "the watcher runs in the system session, not in the blocked worktree");
  assert.deepEqual(watcher.action.args.items.map((item) => item.sessionID), [session.id]);
  const blockedAt = watcher.action.args.items[0].blockedAt;
  assert.equal(readLedger(box).sessions[session.id].status, "blocked");

  // The blocker is still open: running the watcher reports nothing resolved.
  await runAutomationNow(server, watcher.id);
  await waitFor(async () => {
    const entry = (await listAutomations(server)).find((item) => item.id === watcher.id);
    return Boolean(entry && entry.runCount >= 1);
  }, "the open blocker check");
  let listed = (await listAutomations(server)).find((item) => item.id === watcher.id);
  assert.deepEqual(listed.state && listed.state.resolved, {});

  // Close the blocker after the block; the watcher reports the session resolved
  // and the dispatcher delivers the wake prompt itself.
  fs.writeFileSync(stateFile, JSON.stringify({ issue: { state: "closed", closed_at: new Date(blockedAt + 60000).toISOString() } }));
  await runAutomationNow(server, watcher.id);
  await waitFor(async () => {
    const entry = (await listAutomations(server)).find((item) => item.id === watcher.id);
    return Boolean(entry && entry.state && entry.state.resolved && entry.state.resolved[session.id] === blockedAt);
  }, "the watcher to report the closed blocker");

  const sinceWake = Date.now();
  runDispatcher(box, server);
  await drain(server, session.id, { since: sinceWake });
  runDispatcher(box, server);

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.status, "completed");
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1, "no extra recovery prompt was sent");
  const all = await messages(server, session.id);
  assert.ok(
    all.some((message) => message.type === "user" && message.metadata && message.metadata.blockWatch === true &&
      /^Blocked item\(s\) are now closed:/.test(message.text || "")),
    "the dispatcher delivers the wake prompt with its metadata",
  );
  assert.equal(
    (await listAutomations(server)).some((entry) => entry.name === "block-watch-github"),
    false,
    "the central watcher is deleted once nothing is blocked",
  );
});

test("a direct interactive message pauses recovery nudges", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script((body, index) => ({ text: index === 0 ? "still working" : "I need the poller path and dmesg output." }));

  const { session } = await ownedSession(server);
  const direct = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "Without my poller switching does not work.",
    metadata: { agent: "build", model: { providerID: "mock", modelID: "mock" } },
  });
  assert.equal(direct.status, 200);
  await drain(server, session.id);

  runDispatcher(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0);
  assert.equal(readLedger(box), null, "direct chat creates no recovery record");
  assert.equal(readLedger(box, "nudger-reports.json"), null, "direct chat is not an automation failure");
});

test("a pending inbox item is woken natively without a new prompt", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "done with the pending task" }));

  const session = await createSession(server, { id: ownedSessionID("pr", 7), title: "queued ticket" });
  // A queued item waits without running; changing its delivery to steer is
  // the native wake the Nudger performs (there is no resume endpoint).
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A task that waits in the inbox.",
    metadata: { dispatch: true },
    delivery: "queue",
    resume: false,
  });
  assert.equal(admitted.status, 200);
  const pendingID = admitted.json.data.id;
  assert.equal((await inbox(server, session.id)).length, 1);

  runDispatcher(box, server);
  await drain(server, session.id);

  assert.deepEqual(await inbox(server, session.id), []);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0);
  assert.equal(readLedger(box).sessions[session.id].nativeWake, pendingID);
  assert.equal(mock.chatRequests().length, 1, "the pending task ran once, with no extra prompt");
});

test("the recovery attempt count persists across invocations", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  const { session, task } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);
  runDispatcher(box, server);
  await drain(server, session.id);

  const ids = recoveryMessages(await messages(server, session.id)).map((message) => message.id).sort();
  assert.deepEqual(ids, [
    recoveryPromptID(session.id, task.id, 1),
    recoveryPromptID(session.id, task.id, 2),
  ].sort());
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 2);
});

test("the ledger and the attempt count survive a server crash and restart", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  const { session } = await ownedSession(server);
  runDispatcher(box, server);
  await drain(server, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);

  await server.crash();
  await server.restart();
  // The session, its transcript and the ledger are durable state.
  assert.equal((await sessionInfo(server, session.id)).id, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);

  runDispatcher(box, server);
  await drain(server, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 2);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 2);
});

test("a provider stream that fails after the marker text is not a completion", { timeout: 240000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  // The stream carries the exact marker and then dies: a failed execution,
  // not a successful one.
  mock.script(() => ({ text: MARKER, abort: true }));

  const session = await createSession(server, { id: ownedSessionID("issue", 6), title: "failing ticket" });
  await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A task whose provider fails.",
    metadata: { dispatch: true },
  });
  await drain(server, session.id);
  assert.equal((await sessionInfo(server, session.id)).outcome, "failed");

  mock.script(() => ({ text: "recovered" }));
  runDispatcher(box, server);
  await drain(server, session.id);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

test("an admitted recovery prompt is reconciled after an ambiguous failure", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  const { session, task } = await ownedSession(server);
  const admittedID = recoveryPromptID(session.id, task.id, 1);
  // Exactly the ledger a pass killed between admission and its own update
  // leaves behind: the prompt exists, the record still calls it pending.
  fs.writeFileSync(path.join(box.state, "nudger.json"), JSON.stringify({
    sessions: {
      [session.id]: { taskId: task.id, recoveryPrompts: 0, status: "tracking", pendingPrompt: admittedID },
    },
  }, null, 1) + "\n");
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    id: admittedID,
    text: "an already admitted recovery",
    metadata: { nudgerRecovery: true, taskId: task.id },
    delivery: "queue",
    resume: false,
  });
  assert.equal(admitted.status, 200);

  runDispatcher(box, server);
  await drain(server, session.id);

  const list = await messages(server, session.id);
  assert.equal(list.filter((message) => message.id === admittedID).length, 1, "the prompt is not admitted twice");
  assert.equal(recoveryMessages(list).length, 1);
  const record = readLedger(box).sessions[session.id];
  assert.equal(record.recoveryPrompts, 1);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(record.nativeWake, admittedID);
});

test("the session inventory is read across pages", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  // Dispatcher reads the newest page first. Put the ticket behind 100 newer sessions.
  const { session } = await ownedSession(server);
  for (let index = 0; index < 100; index++) {
    const created = await server.call("POST", "/api/session", { id: "ses_filler_" + String(index).padStart(3, "0") });
    assert.equal(created.status, 200);
  }
  runDispatcher(box, server);
  await drain(server, session.id);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

