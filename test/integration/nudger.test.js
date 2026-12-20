// Black-box integration tests for Runner recovery against a real
// OpenCode server and CLI. Only the external model provider is mocked.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  cli,
  createSession,
  drain,
  inbox,
  messages,
  mockProvider,
  ownedSessionID,
  readLedger,
  recoveryMessages,
  runRunner,
  sandbox,
  sessionInfo,
  startServer,
  waitFor,
  writeConfig,
} = require("./opencode-harness.js");

const MARKER = "[DISPATCH:COMPLETED]";

// The deterministic recovery prompt ID the Nudger derives from the session,
// the assignment and the attempt number.
function recoveryPromptID(sessionID, taskID, attempt) {
  return "msg_" + crypto.createHash("sha256").update([sessionID, taskID, attempt].join("|")).digest("hex").slice(0, 26);
}

// A system session the Nudger reports failures to.
async function createSystemSession(server, id = "ses_system") {
  return createSession(server, { id, title: "System (DO NOT TOUCH)" });
}

// A dispatcher-owned ticket session with one settled ordinary assignment.
async function ownedSession(server, options = {}) {
  const session = await createSession(server, {
    id: options.id || ownedSessionID("issue", 4),
    title: options.title || "integration ticket",
  });
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: options.task || "Implement the ticket.",
  });
  assert.equal(admitted.status, 200);
  await drain(server, session.id);
  return { session, task: admitted.json.data };
}

test("a final reply that is exactly the marker needs no recovery", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER }));

  const { session } = await ownedSession(server);
  runRunner(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0);
  assert.deepEqual(await inbox(server, session.id), []);
  assert.equal(readLedger(box), null, "a completed session leaves no ledger entry");
  assert.equal(mock.chatRequests().length, 1, "the completed session is not prompted again");
});

test("a marker is not accepted while the worktree has unpushed commits", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER }));

  // A runner-managed worktree with one local commit no remote has: the marker
  // claims delivery the git state contradicts.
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
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", { text: "Implement the ticket." });
  assert.equal(admitted.status, 200);
  await drain(server, session.id);

  runRunner(box, server);
  await drain(server, session.id);

  const recovery = recoveryMessages(await messages(server, session.id));
  assert.equal(recovery.length, 1, "the contradicted marker gets a recovery prompt");
  assert.match(recovery[0].text, /Unpushed commits: 1/);
  assert.match(recovery[0].text, /branch dispatch-issue-9-deadbeef/);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);
});

test("ordinary text triggers exactly one verification prompt", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "I changed some files but I am not done." }));

  const { session, task } = await ownedSession(server);
  runRunner(box, server);
  await drain(server, session.id);

  const recovery = recoveryMessages(await messages(server, session.id));
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].id, recoveryPromptID(session.id, task.id, 1));
  assert.match(recovery[0].text, /^Critically review the original assignment/);
  const record = readLedger(box).sessions[session.id];
  assert.equal(record.taskId, task.id);
  assert.equal(record.recoveryPrompts, 1);
  assert.equal(record.status, "tracking");
});

test("a marker with extra text is not accepted as completion", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: MARKER + " but there is more to do" }));

  const { session } = await ownedSession(server);
  runRunner(box, server);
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
  runRunner(box, server);
  await drain(server, session.id);
  runRunner(box, server);

  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);
});

test("exhaustion is persisted and reported to the system session exactly once", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "never finished" }));

  const { session } = await ownedSession(server);
  runRunner(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);
  runRunner(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, "ses_system");
  runRunner(box, server, { maxRecoveryPrompts: 1 });

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.status, "exhausted");
  assert.equal(record.recoveryPrompts, 1);
  const reports = (await messages(server, "ses_system")).filter(
    (message) => message.type === "user" && /runner recovery automation failure: recovery exhausted/.test(message.text || ""),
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
  runRunner(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);
  runRunner(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, "ses_system");
  assert.equal(readLedger(box).sessions[session.id].status, "exhausted");

  const next = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A completely new assignment.",
  });
  assert.equal(next.status, 200);
  await drain(server, session.id);

  runRunner(box, server, { maxRecoveryPrompts: 1 });
  await drain(server, session.id);

  const record = readLedger(box).sessions[session.id];
  assert.equal(record.taskId, next.json.data.id);
  assert.equal(record.status, "tracking");
  assert.equal(record.recoveryPrompts, 1);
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
    delivery: "queue",
    resume: false,
  });
  assert.equal(admitted.status, 200);
  const pendingID = admitted.json.data.id;
  assert.equal((await inbox(server, session.id)).length, 1);

  runRunner(box, server);
  await drain(server, session.id);

  assert.deepEqual(await inbox(server, session.id), []);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0);
  assert.equal(readLedger(box).sessions[session.id].nativeWake, pendingID);
  assert.equal(mock.chatRequests().length, 1, "the pending task ran once, with no extra prompt");
});

test("a pending steer item is left to its own delivery instead of a rejected patch", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "done with the steered task" }));

  const session = await createSession(server, { id: ownedSessionID("pr", 8), title: "steered ticket" });
  // A steer item admitted without resuming waits in the inbox. Patching it to
  // the delivery it already has is rejected with 409 and wakes nothing, so the
  // Nudger must not attempt it.
  const admitted = await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A task steered in advance.",
    delivery: "steer",
    resume: false,
  });
  assert.equal(admitted.status, 200);
  const pendingID = admitted.json.data.id;
  assert.equal((await inbox(server, session.id))[0].delivery, "steer");

  runRunner(box, server);

  assert.equal(readLedger(box, "nudger-reports.json"), null, "the rejected patch is not reported as a failure");
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0, "no prompt is added while input is pending");
  assert.equal(readLedger(box).sessions[session.id].nativeWake, pendingID);
  assert.equal((await inbox(server, session.id)).length, 1, "the steer item keeps waiting for its own delivery");
});

test("the recovery attempt count persists across invocations", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  const { session, task } = await ownedSession(server);
  runRunner(box, server);
  await drain(server, session.id);
  runRunner(box, server);
  await drain(server, session.id);

  const ids = recoveryMessages(await messages(server, session.id)).map((message) => message.id).sort();
  assert.deepEqual(ids, [
    recoveryPromptID(session.id, task.id, 1),
    recoveryPromptID(session.id, task.id, 2),
  ].sort());
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 2);
});

test("a deliberate user interrupt is preserved when no interrupt reason is retained", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);

  mock.script(() => ({ text: "a normal reply" }));
  const { session } = await ownedSession(server);

  // A second turn runs slowly and is interrupted by the user.
  mock.script(() => ({ text: "slow reply", delayMs: 8000 }));
  await server.call("POST", "/api/session/" + session.id + "/prompt", { text: "A second task." });
  await waitFor(async () => {
    const active = await server.call("GET", "/api/session/active");
    return Boolean(active.json.data[session.id]);
  }, "the second execution to become active");
  const interrupted = await server.call("POST", "/api/session/" + session.id + "/interrupt");
  assert.deepEqual(interrupted.json, { interrupted: true });
  // Known limitation: the Nudger's guard reads session.execution.interrupted
  // with reason "user" from the durable session log, but the stock CLI server
  // keeps no durable event rows (the Bus persistence option defaults to false
  // and `opencode serve` never enables it), so the reason is never available.
  // The settled record is the remaining signal: a deliberate stop settles the
  // turn (idle newer than busy), while a crash or shutdown leaves it unsettled.
  await waitFor(async () => {
    const info = await sessionInfo(server, session.id);
    const active = (await server.call("GET", "/api/session/active")).json.data;
    const idle = (info.time && info.time.idle) || 0;
    const busy = (info.time && info.time.busy) || 0;
    return !active[session.id] && idle >= busy && info.outcome === "interrupted";
  }, "the interrupted execution to settle");

  const before = mock.chatRequests().length;
  runRunner(box, server);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0, "a deliberate stop is not overridden");
  assert.equal(readLedger(box), null, "a deliberate stop creates no recovery record");
  assert.equal(mock.chatRequests().length, before, "no recovery prompt runs");
});

test("the ledger and the attempt count survive a server crash and restart", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "still not finished" }));

  const { session } = await ownedSession(server);
  runRunner(box, server);
  await drain(server, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);

  await server.crash();
  await server.restart();
  // The session, its transcript and the ledger are durable state.
  assert.equal((await sessionInfo(server, session.id)).id, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);

  runRunner(box, server);
  await drain(server, session.id);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 2);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 2);
});

test("a turn killed mid-execution is recovered after the restart", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "slow reply", delayMs: 8000 }));

  const session = await createSession(server, { id: ownedSessionID("issue", 5), title: "crashed ticket" });
  await server.call("POST", "/api/session/" + session.id + "/prompt", { text: "A long task." });
  await waitFor(async () => Boolean((await server.call("GET", "/api/session/active")).json.data[session.id]), "the execution to become active");
  await server.crash();
  await server.restart();
  // The crashed turn never settled: no idle marker was written for it, so the
  // session still carries the busy watermark. `opencode serve` does not run the
  // managed server's restart sweep, so nothing resumes it on its own.
  const info = await sessionInfo(server, session.id);
  assert.ok((info.time.busy || 0) > (info.time.idle || 0), "the crashed execution is unsettled");

  mock.script(() => ({ text: "recovered" }));
  const since = Date.now();
  runRunner(box, server);
  await drain(server, session.id, { since });
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);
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
  await server.call("POST", "/api/session/" + session.id + "/prompt", { text: "A task whose provider fails." });
  await drain(server, session.id);
  assert.equal((await sessionInfo(server, session.id)).outcome, "failed");

  mock.script(() => ({ text: "recovered" }));
  runRunner(box, server);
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

  runRunner(box, server);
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

  // Runner reads the newest page first. Put the ticket behind 100 newer sessions.
  const { session } = await ownedSession(server);
  for (let index = 0; index < 100; index++) {
    const created = await server.call("POST", "/api/session", { id: "ses_filler_" + String(index).padStart(3, "0") });
    assert.equal(created.status, 200);
  }
  runRunner(box, server);
  await drain(server, session.id);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
});

test("the durable session log speaks SSE and retains no execution events", { timeout: 120000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "a reply" }));

  const { session } = await ownedSession(server);
  const raw = cli(box, server, ["api", "get", "/api/experimental/session/" + session.id + "/log?follow=false"]);
  const frames = raw.split(/\r?\n\r?\n/).flatMap((frame) =>
    frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5).trimStart())),
  );
  const synced = frames.find((frame) => frame.type === "log.synced");
  assert.ok(synced, "the log ends with a synced watermark");
  assert.equal(synced.aggregateID, session.id);
  assert.equal(typeof synced.seq, "number");
  // Pinned stock server: the event table is not retained, so only the
  // watermark is replayed. This is why the interrupt guard cannot fire.
  assert.equal(frames.filter((frame) => String(frame.type).startsWith("session.execution.")).length, 0);
});
