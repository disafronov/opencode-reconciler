// Real-runtime evidence for the automation output budget.
//
// OpenCode serializes the complete value a code automation returns and rejects
// it above 32768 UTF-8 bytes. The GitHub Poller keeps its result within 32000
// bytes; these scenarios run the real server and prove the boundary and the
// multibyte measurement instead of mocking a serialization check.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  createAutomation,
  createSession,
  sandbox,
  startServer,
  waitAutomation,
} = require("./opencode-harness");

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
    await createAutomation(server, {
      name: entry.name,
      sessionID: "ses_probe",
      trigger: { type: "every", every: "15 seconds" },
      action: { type: "code", code: entry.code },
    });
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
