// Black-box integration tests for the documented pinned-version findings
// (test/integration/README.md, "Pinned-version findings"). They assert exact
// stock-server behavior that a patch release must not change, so CI runs this
// suite against the documented minor line instead of the floating major line
// of the general suite. Only the external model provider is mocked.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  cli,
  createAutomation,
  createSession,
  createSystemSession,
  drain,
  inbox,
  messages,
  mockProvider,
  ownedSession,
  ownedSessionID,
  readLedger,
  recoveryMessages,
  runAutomationNow,
  runDispatcher,
  sandbox,
  sessionInfo,
  startServer,
  waitAutomation,
  waitFor,
  writeConfig,
} = require("../opencode-harness.js");

// The return wrapper is `{ state: { padding } }`: 24 bytes around the padding.
const WRAPPER_BYTES = 24;

// One automation whose complete return value is `bytes` long. `char` and
// `repeat` decide the UTF-8 shape: "x" is one byte per unit, "\u00e9" two.
function paddingAutomation(name, bytes, char = "x") {
  const unit = char === "x" ? 1 : 2;
  const count = Math.floor((bytes - WRAPPER_BYTES) / unit);
  const code = "return { state: { padding: " + JSON.stringify(char) + ".repeat(" + count + ") } }";
  return { name, code, count };
}

test("the automation output limit is measured on the complete UTF-8 value", async (t) => {
  const box = sandbox(t);
  const server = await startServer(t, box);
  await createSession(server, { id: "ses_probe", location: { directory: box.workspace } });

  const cases = [
    // The poller's own budget is accepted.
    { ...paddingAutomation("output-budget", 32000), expected: "fired" },
    // One byte over the real limit is rejected, and nothing is persisted.
    { ...paddingAutomation("output-over", 32769), expected: "failed" },
    // 32770 bytes but only 16397 UTF-16 code units: only a byte measurement
    // rejects it.
    { ...paddingAutomation("output-multibyte-over", 32770, "\u00e9"), expected: "failed" },
  ];
  for (const entry of cases) {
    const created = await createAutomation(server, {
      name: entry.name,
      sessionID: "ses_probe",
      trigger: { type: "every", every: "15 seconds" },
      action: { type: "code", code: entry.code },
    });
    await runAutomationNow(server, created.id);
  }

  for (const entry of cases) {
    const record = await waitAutomation(server, entry.name);
    assert.equal(record.lastOutcome, entry.expected, entry.name + " outcome");
    if (entry.expected === "failed") {
      assert.match(String(record.lastOutput || ""), /exceeded the 32768-byte output limit/);
      assert.equal(record.state && record.state.padding, undefined, entry.name + " persists nothing");
    } else {
      assert.equal(record.state && record.state.padding.length, entry.count, entry.name + " state persisted");
    }
  }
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
    metadata: { dispatch: true },
    delivery: "steer",
    resume: false,
  });
  assert.equal(admitted.status, 200);
  const pendingID = admitted.json.data.id;
  assert.equal((await inbox(server, session.id))[0].delivery, "steer");

  runDispatcher(box, server);

  assert.equal(readLedger(box, "nudger-reports.json"), null, "the rejected patch is not reported as a failure");
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0, "no prompt is added while input is pending");
  assert.equal(readLedger(box).sessions[session.id].nativeWake, pendingID);
  assert.equal((await inbox(server, session.id)).length, 1, "the steer item keeps waiting for its own delivery");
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
  await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A second task.",
    metadata: { dispatch: true },
  });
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
  runDispatcher(box, server);
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 0, "a deliberate stop is not overridden");
  assert.equal(readLedger(box), null, "a deliberate stop creates no recovery record");
  assert.equal(mock.chatRequests().length, before, "no recovery prompt runs");
});

test("a turn killed mid-execution is recovered after the restart", { timeout: 180000 }, async (t) => {
  const box = sandbox(t);
  const mock = await mockProvider(t);
  writeConfig(box, mock.url);
  const server = await startServer(t, box);
  await createSystemSession(server);
  mock.script(() => ({ text: "slow reply", delayMs: 8000 }));

  const session = await createSession(server, { id: ownedSessionID("issue", 5), title: "crashed ticket" });
  await server.call("POST", "/api/session/" + session.id + "/prompt", {
    text: "A long task.",
    metadata: { dispatch: true },
  });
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
  runDispatcher(box, server);
  await drain(server, session.id, { since });
  assert.equal(recoveryMessages(await messages(server, session.id)).length, 1);
  assert.equal(readLedger(box).sessions[session.id].recoveryPrompts, 1);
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
