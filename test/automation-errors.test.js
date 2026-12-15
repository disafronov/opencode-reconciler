// Regression tests for the automations' failure reporting to the system
// session.
//
// The payloads are self-contained scripts embedded in JSON, so the tests
// extract exactly the deployed code and run it in a sandbox with mocked
// OpenCode API, MCP tools and filesystem. They cover formerly log-only genuine
// failures, deduplication across runs and retry after a failed report delivery.
"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const DISPATCH = path.join(__dirname, "..", "dispatch");

// Render the deployment placeholders exactly like dispatch/reconciler.js.
function render(text, env) {
  return text.replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) => {
    if (env[name] !== undefined && env[name] !== "") return env[name];
    if (fallback !== undefined) return fallback;
    throw new Error("unknown parameter " + name);
  });
}

// The inner script of a shell automation: node <<'MARKER' ... MARKER.
function shellScript(file, marker) {
  const command = JSON.parse(fs.readFileSync(path.join(DISPATCH, file), "utf8")).action.command;
  const match = new RegExp("node <<'" + marker + "'\\n([\\s\\S]*)\\n" + marker + "$").exec(command);
  if (!match) throw new Error(file + ": no heredoc");
  return match[1];
}

// The code of a code automation.
function codeScript(file) {
  return JSON.parse(fs.readFileSync(path.join(DISPATCH, file), "utf8")).action.code;
}

// A tiny in-memory filesystem shared between runs, so a test can simulate
// persisted state across automation passes.
function createFileSystem(files) {
  return {
    readFileSync(file) {
      if (!files.has(file)) {
        const err = new Error("ENOENT: no such file or directory, open '" + file + "'");
        err.code = "ENOENT";
        throw err;
      }
      return files.get(file);
    },
    writeFileSync(file, data) {
      files.set(file, String(data));
    },
    appendFileSync(file, data) {
      files.set(file, (files.get(file) || "") + String(data));
    },
    mkdirSync() {},
    renameSync(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlinkSync(file) {
      files.delete(file);
    },
    existsSync(file) {
      return files.has(file);
    },
    readdirSync() {
      return [];
    },
    realpathSync(directory) {
      return directory;
    },
    readlinkSync() {
      throw new Error("not a link");
    }
  };
}

// The locks are abstract-namespace sockets; the mock acquires immediately.
function createNet() {
  return {
    createServer() {
      const lock = new EventEmitter();
      lock.listen = (options, callback) => callback();
      lock.close = () => {};
      return lock;
    }
  };
}

// Runs one shell automation pass and returns its API calls and logs.
function runShell(script, env, files, apiHandler, gitHandler) {
  const calls = [];
  const logs = [];
  const fileSystem = createFileSystem(files);
  const childProcess = {
    execFileSync(command, args) {
      if (command === "git") return gitHandler ? gitHandler(args) : "";
      if (command !== "opencode") throw new Error("unexpected command " + command);
      const index = args.indexOf("api");
      const method = args[index + 1];
      const endpoint = args[index + 2];
      const dataIndex = args.indexOf("--data");
      const payload = dataIndex === -1 ? undefined : JSON.parse(args[dataIndex + 1]);
      calls.push({ method, endpoint, payload });
      const result = apiHandler(method, endpoint, payload);
      return result === undefined || result === null ? "" : JSON.stringify(result);
    }
  };
  const sandbox = {
    require(name) {
      if (name === "node:fs") return fileSystem;
      if (name === "node:child_process") return childProcess;
      if (name === "node:net") return createNet();
      if (name === "node:path") return path;
      if (name === "node:crypto") return require("node:crypto");
      throw new Error("unexpected require " + name);
    },
    console: {
      log: (...parts) => logs.push(parts.join(" ")),
      error: (...parts) => logs.push(parts.join(" "))
    }
  };
  vm.runInNewContext(render(script, env), sandbox, { filename: "automation.js" });
  return { calls, logs };
}

// Runs one poller pass: the code automation is an async program that returns
// { state, send? }.
async function runPoller(tools, state, args = {}) {
  const script = render(codeScript("poller-github.automation.json"), {
    BOT_LOGIN: "test-bot",
    BOT_EMAIL: "test-bot@example.com",
    MAINTAINER_LOGIN: "test-maintainer"
  });
  const logs = [];
  const program = new Function("tools", "args", "state", "console", "return (async () => {" + script + "})()");
  const result = await program(tools, args, state, {
    log: (...parts) => logs.push(parts.join(" ")),
    error: (...parts) => logs.push(parts.join(" "))
  });
  return { result, logs };
}

// A GitHub MCP double: every tool succeeds unless the test overrides it.
function pollerTools(overrides = {}) {
  const ok = async () => ({ items: [] });
  return Object.assign(
    {
      github: {
        search_issues: ok,
        list_notifications: async () => [],
        issue_read: ok,
        pull_request_read: ok
      },
      "github-extra": {
        github_user_repository_invitations: async () => [],
        github_user_repository_invitations_invitation_id: async () => ({})
      }
    },
    overrides
  );
}

// A runner API double: a healthy server with no poller automations.
function runnerApi(overrides = {}) {
  const defaults = {
    "get /api/session?limit=100": () => ({ data: [{ id: "ses_system", location: { directory: "/srv" } }], cursor: { next: null } }),
    "get /api/session": () => ({ data: [{ id: "ses_system", location: { directory: "/srv" } }] }),
    "get /api/session/active": () => ({ data: {} }),
    "get /api/experimental/automation": () => ({ data: [] }),
    "get /api/model/default": () => ({ data: { id: "model", providerID: "provider" } }),
    "post /api/session/ses_system/prompt": () => null
  };
  return (method, endpoint, payload) => {
    const key = method + " " + endpoint;
    if (overrides[key]) return overrides[key](payload);
    if (defaults[key]) return defaults[key](payload);
    return null;
  };
}

const RUNNER_ENV = {
  OPENCODE_SERVER: "http://server",
  SYSTEM_SESSION_ID: "ses_system",
  DISPATCH_STATE_DIR: "/state",
  DISPATCH_WORKTREE_ROOT: "/worktrees",
  RUNNER_LOCK_NAME: "runner-lock",
  WORKTREE_LOCK_NAME: "worktree-lock"
};

const NUDGER_ENV = {
  OPENCODE_SERVER: "http://server",
  SYSTEM_SESSION_ID: "ses_system",
  DISPATCH_STATE_DIR: "/state"
};

function reportPrompts(calls) {
  return calls.filter((call) => call.method === "post" && call.endpoint === "/api/session/ses_system/prompt");
}

test("runner stays quiet on a healthy pass", () => {
  const { calls } = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, new Map(), runnerApi());
  assert.deepEqual(reportPrompts(calls), []);
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

// Runs one runner pass with one queued pending item; sessionLookup decides how
// the ticket session lookup answers.
function runPendingRunner(sessionLookup) {
  const files = new Map([["/srv/github.com/owner/repo/.git", ""]]);
  const base = runnerApi({
    "get /api/experimental/automation": () => ({
      data: [
        {
          name: "poller-github",
          state: {
            pending: [
              {
                stamp: "stamp-1",
                key: "owner/repo#17",
                title: "owner/repo#17: fix it",
                text: "fix it",
                number: 17,
                repo: "owner/repo",
                url: "https://github.com/owner/repo/issues/17",
                directory: "/srv/github.com/owner/repo"
              }
            ]
          }
        }
      ]
    }),
    "post /api/session": () => ({ data: { id: "ses_new" } }),
    "post /api/session/ses_new/prompt": () => null
  });
  const api = (method, endpoint, payload) => {
    if (method === "get" && endpoint.indexOf("/api/session/ses_github_") === 0) return sessionLookup(endpoint);
    return base(method, endpoint, payload);
  };
  return runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, api);
}

test("runner does not report a missing pending session", () => {
  const { calls } = runPendingRunner((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  });

  assert.deepEqual(reportPrompts(calls), [], "a session that does not exist yet is not a failure");
  assert.ok(calls.some((call) => call.method === "post" && call.endpoint === "/api/session"), "the session is provisioned");
  assert.ok(calls.some((call) => call.method === "post" && call.endpoint === "/api/session/ses_new/prompt"), "the work is delivered");
});

test("runner still reports a genuine pending session lookup failure", () => {
  const { calls } = runPendingRunner(() => {
    throw new Error("Command failed: opencode --server http://server api get /api/session/x HTTP 500 Internal Server Error");
  });

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /look up pending session/);
  assert.match(prompts[0].payload.text, /500/);
});

test("runner reports a formerly log-only cleanup failure", () => {
  const files = new Map();
  const api = runnerApi({
    // A page without a cursor is an incomplete inventory: cleanup is skipped
    // and the failure used to be logged only.
    "get /api/session?limit=100": () => ({ data: [] })
  });
  const { calls } = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, api);

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /runner automation failure:/);
  assert.match(prompts[0].payload.text, /read session inventory for cleanup/);
  assert.match(prompts[0].payload.text, /incomplete session page/);
  assert.equal(prompts[0].payload.resume, true);

  const report = JSON.parse(files.get("/state/runner-reports.json"));
  assert.equal(Object.keys(report.notified).length, 1);
});

test("runner reports each distinct failure independently", () => {
  const files = new Map();
  const api = runnerApi({
    "get /api/session?limit=100": () => ({ data: [] }),
    "get /api/session": () => ({
      data: [
        { id: "ses_system", location: { directory: "/srv" } },
        { id: "ses_github_old", title: "old", time: { updated: 0 }, location: { directory: "/worktrees/old" } }
      ]
    }),
    "delete /api/session/ses_github_old": () => {
      throw new Error("remove boom");
    }
  });
  const { calls } = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, api);

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 2, "one notification per distinct failure");
  assert.notEqual(prompts[0].payload.text, prompts[1].payload.text);
  assert.ok(prompts.some((prompt) => /read session inventory for cleanup/.test(prompt.payload.text)));
  assert.ok(prompts.some((prompt) => /remove stale session/.test(prompt.payload.text)));
});

test("runner deduplicates an unchanged failure across passes", () => {
  const files = new Map();
  const api = runnerApi({ "get /api/session?limit=100": () => ({ data: [] }) });

  const first = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, api);
  assert.equal(reportPrompts(first.calls).length, 1);

  const second = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, api);
  assert.equal(reportPrompts(second.calls).length, 0);
});

test("runner retries a report whose delivery failed before marking it notified", () => {
  const files = new Map();
  const failing = runnerApi({
    "get /api/session?limit=100": () => ({ data: [] }),
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1);
  const queued = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(queued.notified, {}, "nothing is marked notified before delivery succeeds");
  assert.equal(Object.keys(queued.pending).length, 1, "the undelivered report is persisted");

  const second = runShell(
    shellScript("runner.automation.json", "RUNNER_EOF"),
    RUNNER_ENV,
    files,
    runnerApi({ "get /api/session?limit=100": () => ({ data: [] }) })
  );
  assert.equal(reportPrompts(second.calls).length, 1, "the undelivered report is retried");
  const recorded = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);
});

test("runner retries a one-off report on a healthy pass", () => {
  const files = new Map();
  const failing = runnerApi({
    "get /api/session?limit=100": () => ({ data: [] }),
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1);

  // The failure does not recur, yet its undelivered report is retried.
  const second = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, runnerApi());
  assert.equal(reportPrompts(second.calls).length, 1);
  const recorded = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);

  const third = runShell(shellScript("runner.automation.json", "RUNNER_EOF"), RUNNER_ENV, files, runnerApi());
  assert.equal(reportPrompts(third.calls).length, 0, "the delivered report is not repeated");
});

// ---------------------------------------------------------------------------
// Nudger
// ---------------------------------------------------------------------------

function nudgerApi(overrides = {}) {
  const defaults = {
    "get /api/session/active": () => ({ data: {} }),
    "get /api/session": () => ({
      data: [{ id: "ses_ticket", title: "owner/repo#1: work", time: { updated: Date.now() } }]
    }),
    "get /api/session/ses_ticket/message?limit=20&order=desc": () => ({
      data: [{ type: "assistant", content: [{ type: "text", text: "still working" }] }]
    }),
    "post /api/session/ses_ticket/prompt": () => {
      throw new Error("nudge delivery failed");
    },
    "post /api/session/ses_system/prompt": () => null
  };
  return (method, endpoint, payload) => {
    const key = method + " " + endpoint;
    if (overrides[key]) return overrides[key](payload);
    if (defaults[key]) return defaults[key](payload);
    return null;
  };
}

test("nudger reports a nudge that could not be delivered", () => {
  const files = new Map();
  const { calls } = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, nudgerApi());

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /nudger automation failure:/);
  assert.match(prompts[0].payload.text, /nudge ses_ticket/);
  assert.match(prompts[0].payload.text, /nudge delivery failed/);
});

test("nudger reports each distinct failure independently", () => {
  const files = new Map();
  const api = nudgerApi({
    "get /api/session": () => ({
      data: [
        { id: "ses_ticket_a", title: "owner/repo#1: a", time: { updated: Date.now() } },
        { id: "ses_ticket_b", title: "owner/repo#2: b", time: { updated: Date.now() } }
      ]
    }),
    "get /api/session/ses_ticket_a/message?limit=20&order=desc": () => ({
      data: [{ type: "assistant", content: [{ type: "text", text: "still working" }] }]
    }),
    "get /api/session/ses_ticket_b/message?limit=20&order=desc": () => ({
      data: [{ type: "assistant", content: [{ type: "text", text: "still working" }] }]
    }),
    "post /api/session/ses_ticket_a/prompt": () => {
      throw new Error("delivery a failed");
    },
    "post /api/session/ses_ticket_b/prompt": () => {
      throw new Error("delivery b failed");
    }
  });
  const { calls } = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, api);

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 2, "one notification per distinct failure");
  assert.ok(prompts.some((prompt) => /ses_ticket_a/.test(prompt.payload.text)));
  assert.ok(prompts.some((prompt) => /ses_ticket_b/.test(prompt.payload.text)));
});

test("nudger deduplicates an unchanged failure across passes", () => {
  const files = new Map();
  const first = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, nudgerApi());
  assert.equal(reportPrompts(first.calls).length, 1);

  const second = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 0);
});

test("nudger retries a report whose delivery failed without a prompt storm", () => {
  const files = new Map();
  const failing = nudgerApi({
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1, "the failed nudge delivery is reported once");
  const queued = JSON.parse(files.get("/state/nudger-reports.json"));
  assert.deepEqual(queued.notified, {});
  assert.equal(Object.keys(queued.pending).length, 1);

  const second = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 1);
  const recorded = JSON.parse(files.get("/state/nudger-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);
});

test("nudger retries a one-off report on a healthy pass", () => {
  const files = new Map();
  const failing = nudgerApi({
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1);

  // A concluded session means the nudge failure does not recur, yet its
  // undelivered report is retried.
  const concluded = () =>
    nudgerApi({
      "get /api/session/ses_ticket/message?limit=20&order=desc": () => ({
        data: [{ type: "assistant", content: [{ type: "text", text: "already concluded" }] }]
      })
    });
  const second = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, concluded());
  assert.equal(reportPrompts(second.calls).length, 1);
  const recorded = JSON.parse(files.get("/state/nudger-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);

  const third = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, concluded());
  assert.equal(reportPrompts(third.calls).length, 0, "the delivered report is not repeated");
});

test("nudger reports a corrupt ledger instead of silently skipping", () => {
  const files = new Map([["/state/nudger.json", "not json"]]);
  const { calls } = runShell(shellScript("nudger.automation.json", "NUDGER_EOF"), NUDGER_ENV, files, nudgerApi());

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /nudger pass/);
  assert.match(prompts[0].payload.text, /ledger corrupt/);
});

// ---------------------------------------------------------------------------
// GitHub poller
// ---------------------------------------------------------------------------

test("poller stays quiet without failures", async () => {
  const { result } = await runPoller(pollerTools(), null);
  assert.equal(result.send, undefined);
});

test("poller reports a formerly log-only notification listing failure", async () => {
  const tools = pollerTools({
    github: Object.assign(pollerTools().github, {
      list_notifications: async () => {
        throw new Error("notifications boom");
      }
    })
  });

  const first = await runPoller(tools, null);
  assert.ok(first.result.send, "a report is returned");
  assert.match(first.result.send.prompt, /list notifications/);
  assert.match(first.result.send.prompt, /notifications boom/);
  assert.ok(Object.keys(first.result.state.reported).length >= 1);

  const second = await runPoller(tools, first.result.state);
  assert.equal(second.result.send, undefined, "the same failure is not reported twice");
});

test("poller reports an invitation listing failure", async () => {
  const tools = pollerTools({
    "github-extra": {
      github_user_repository_invitations: async () => {
        throw new Error("invitations boom");
      },
      github_user_repository_invitations_invitation_id: async () => ({})
    }
  });

  const { result } = await runPoller(tools, null);
  assert.ok(result.send);
  assert.match(result.send.prompt, /list invitations/);
  assert.match(result.send.prompt, /invitations boom/);
});

test("poller sends one notification per distinct failure across runs", async () => {
  const tools = pollerTools({
    github: Object.assign(pollerTools().github, {
      list_notifications: async () => {
        throw new Error("notifications boom");
      },
      search_issues: async () => {
        throw new Error("search boom");
      }
    })
  });

  const first = await runPoller(tools, null);
  assert.ok(first.result.send);
  assert.match(first.result.send.prompt, /list notifications/);
  assert.doesNotMatch(first.result.send.prompt, /search issues/);
  assert.equal(first.result.state.pendingReports.length, 1, "the other failure stays queued");

  const second = await runPoller(tools, first.result.state);
  assert.ok(second.result.send);
  assert.match(second.result.send.prompt, /search issues/);
  assert.equal(second.result.state.pendingReports.length, 0);

  const third = await runPoller(tools, second.result.state);
  assert.equal(third.result.send, undefined, "both failures are deduplicated");
});

test("poller delivers every queued report instead of dropping the oldest", async () => {
  const tools = pollerTools();
  let state = {
    pendingReports: Array.from({ length: 25 }, (_, index) => ({
      key: "operation " + index + "|boom",
      operation: "operation " + index,
      message: "boom"
    }))
  };

  const prompts = [];
  for (let index = 0; index < 25; index++) {
    const { result } = await runPoller(tools, state);
    assert.ok(result.send, "queued report " + index + " is delivered");
    prompts.push(result.send.prompt);
    state = result.state;
    assert.equal(state.pendingReports.length, 24 - index, "no queued report is evicted");
  }

  assert.equal(new Set(prompts).size, 25, "every report is delivered exactly once");
  const extra = await runPoller(tools, state);
  assert.equal(extra.result.send, undefined);
});
