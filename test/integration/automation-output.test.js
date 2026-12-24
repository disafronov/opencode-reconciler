// Real-runtime evidence for the automation output contract.
//
// A code automation that returns `done` without new state must keep the state
// of its previous run: the terminal run does not clear durable automation
// state. The output boundary itself is pinned by the findings suite.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  createAutomation,
  createSession,
  listAutomations,
  runAutomationNow,
  sandbox,
  startServer,
  waitFor,
} = require("./opencode-harness");

test("an automation that returns done without state keeps its previous state", async (t) => {
  const box = sandbox(t);
  const server = await startServer(t, box);
  await createSession(server, { id: "ses_probe", location: { directory: box.workspace } });
  const created = await createAutomation(server, {
    name: "output-recovery",
    sessionID: "ses_probe",
    trigger: { type: "every", every: "15 seconds" },
    action: {
      type: "code",
      code: "if (!state || !state.kept) return { state: { kept: true } };\nreturn { done: true };",
    },
  });

  await runAutomationNow(server, created.id);
  await runAutomationNow(server, created.id);
  await waitFor(async () => {
    const record = (await listAutomations(server)).find((entry) => entry.name === "output-recovery");
    return record.status === "done";
  }, "the automation to stop");
  const record = (await listAutomations(server)).find((entry) => entry.name === "output-recovery");
  assert.equal(record.status, "done", "the automation is stopped explicitly");
  assert.equal(record.state && record.state.kept, true, "the previous state is preserved untouched");
});
