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

const DIST = path.join(__dirname, "..", "dist");
const { BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN } = require("./identity.js");

// Render the deployment placeholders exactly like reconciler.js.
function render(text, env) {
  return text.replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) => {
    if (env[name] !== undefined && env[name] !== "") return env[name];
    if (fallback !== undefined) return fallback;
    throw new Error("unknown parameter " + name);
  });
}

// The inner script of a shell automation: node <<'MARKER' ... MARKER.
function shellScript(file, marker) {
  const command = JSON.parse(fs.readFileSync(path.join(DIST, file), "utf8")).action.command;
  const match = new RegExp("node <<'" + marker + "'\\n([\\s\\S]*)\\n" + marker + "$").exec(command);
  if (!match) throw new Error(file + ": no heredoc");
  return match[1];
}

// The code of a code automation.
function codeScript(file) {
  return JSON.parse(fs.readFileSync(path.join(DIST, file), "utf8")).action.code;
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
      return typeof result === "string" ? result : result === undefined || result === null ? "" : JSON.stringify(result);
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
    BOT_LOGIN,
    BOT_EMAIL,
    MAINTAINER_LOGIN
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
      }
    },
    overrides
  );
}

// A dispatcher API double: a healthy server with no poller automations.
function dispatcherApi(overrides = {}) {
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

const DISPATCHER_ENV = {
  OPENCODE_SERVER: "http://server",
  SYSTEM_SESSION_ID: "ses_system",
  DISPATCH_STATE_DIR: "/state",
  DISPATCH_WORKTREE_ROOT: "/worktrees",
  DISPATCHER_LOCK_NAME: "dispatcher-lock",
  WORKTREE_LOCK_NAME: "worktree-lock",
  // No retry delay in tests: the retry policy is exercised by call counts.
  API_RETRY_DELAYS_MS: "0,0"
};

// The CLI fails this way while resolving the server connection, before the
// request is sent, when a busy server misses its short health probe deadline.
function unreachable(server = "http://server") {
  return new Error("Command failed: opencode --server " + server + " api get /api/session Error: Could not reach server at " + server + ": The operation timed out.");
}

// The other resolve-stage failure: the health probe answered, but not healthily
// (503 while the server is overloaded). The request is not sent either.
function unhealthy(status = 503, server = "http://server") {
  return new Error("Command failed: opencode --server " + server + " api get /api/session Error: Server at " + server + " did not provide a compatible V2 health response: UnexpectedStatus: " + status);
}

function reportPrompts(calls) {
  return calls.filter((call) => call.method === "post" && call.endpoint === "/api/session/ses_system/prompt");
}

test("dispatcher stays quiet on a healthy pass", () => {
  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, new Map(), dispatcherApi());
  assert.deepEqual(reportPrompts(calls), []);
});

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

// Runs one dispatcher pass with one queued pending item; sessionLookup decides how
// the ticket session lookup answers. `options.entry` overrides queue fields
// (for example a v3 contract) and `options.policy` sets the poller state policy.
function runPendingDispatcher(sessionLookup, options = {}) {
  const repo = "/srv/github.com/owner/repo";
  const files = new Map([["/srv", ""], ["/worktrees", ""], [repo, ""], [repo + "/.git", ""]]);
  let worktree;
  const base = dispatcherApi({
    "get /api/experimental/automation": () => ({
      data: [
        {
          name: "poller-github",
          state: {
            ...(options.policy === undefined ? {} : { policy: options.policy }),
            ...(options.policies === undefined ? {} : { policies: options.policies }),
            pending: [
              {
                stamp: "stamp-1",
                contractVersion: 2,
                ticketType: "issue",
                key: "owner/repo#17",
                title: "owner/repo#17: fix it",
                text: "fix it",
                number: 17,
                repo: "owner/repo",
                url: "https://github.com/owner/repo/issues/17",
                directory: "/srv/github.com/owner/repo",
                ...(options.entry || {})
              }
            ]
          }
        }
      ]
    }),
    "post /api/session": p => ({ data: { id: p.id, location: p.location } })
  });
  const api = (method, endpoint, payload) => {
    if (method === "get" && endpoint.indexOf("/api/session/ses_github_") === 0) return sessionLookup(endpoint);
    if (method === "post" && endpoint.indexOf("/api/session/ses_github_") === 0 && endpoint.endsWith("/prompt")) return null;
    return base(method, endpoint, payload);
  };
  const git = args => {
    if (args[2] === "rev-parse" && args[3] === "--show-toplevel") return args[1];
    if (args[2] === "rev-parse" && args[3] === "--path-format=absolute") return repo + "/.git";
    if (args[2] === "worktree" && args[3] === "add") { worktree = args[6]; files.set(worktree, ""); return ""; }
    if (args[2] === "worktree" && args[3] === "list") return "worktree " + repo + "\n" + (worktree ? "worktree " + worktree + "\n" : "");
    throw new Error("unexpected git " + args.join(" "));
  };
  return runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api, git);
}

test("dispatcher does not report a missing pending session", () => {
  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  });

  assert.deepEqual(reportPrompts(calls), [], "a session that does not exist yet is not a failure");
  assert.ok(calls.some((call) => call.method === "post" && call.endpoint === "/api/session"), "the session is provisioned");
  assert.ok(calls.some((call) => call.method === "post" && call.endpoint.startsWith("/api/session/ses_github_") && call.endpoint.endsWith("/prompt")), "the work is delivered");
});

test("dispatcher accepts its own source-scoped worktree shared with a guest session", () => {
  const crypto = require("node:crypto");
  const repo = "/srv/github.com/owner/repo";
  // The deterministic session id and worktree the dispatcher derives itself.
  const sessionID = ("ses_github_owner_repo_issue_17_" +
    crypto.createHash("sha1").update("poller-github|owner/repo|issue|17").digest("hex").slice(0, 8)).toLowerCase();
  const worktree = "/worktrees/dispatch-issue-17-" +
    crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
  const files = new Map([["/srv", ""], ["/worktrees", ""], [repo, ""], [repo + "/.git", ""], [worktree, ""]]);
  const api = dispatcherApi({
    "get /api/session?limit=100": () => ({
      data: [
        { id: "ses_system", location: { directory: "/srv" } },
        { id: sessionID, location: { directory: worktree } },
        // A plugin's auxiliary session (for example memory capture) shares the
        // worker's own checkout; it never owns it.
        { id: "ses_d6dguest", title: "memoir:capture", location: { directory: worktree } }
      ],
      cursor: { next: null }
    }),
    ["get /api/session/" + sessionID]: () => ({ data: { id: sessionID, location: { directory: worktree } } }),
    ["post /api/session/" + sessionID + "/prompt"]: () => null,
    "get /api/experimental/automation": () => ({ data: [{ name: "poller-github", state: { pending: [{
      stamp: "stamp-1", contractVersion: 2, ticketType: "issue", key: "owner/repo#17",
      title: "owner/repo#17: fix it", text: "fix it", number: 17, repo: "owner/repo",
      url: "https://github.com/owner/repo/issues/17", directory: repo
    }] } }] })
  });
  const git = args => {
    if (args[2] === "rev-parse" && args[3] === "--show-toplevel") return args[1];
    if (args[2] === "rev-parse" && args[3] === "--path-format=absolute") return repo + "/.git";
    if (args[2] === "worktree" && args[3] === "list") return "worktree " + repo + "\nworktree " + worktree + "\n";
    throw new Error("unexpected git " + args.join(" "));
  };

  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api, git);

  assert.deepEqual(reportPrompts(calls), [], "a guest session sharing the checkout is not a failure");
  assert.ok(calls.some((call) => call.method === "post" && call.endpoint === "/api/session/" + sessionID + "/prompt"), "the work is delivered");
  assert.ok(!calls.some((call) => call.method === "post" && call.endpoint === "/api/session"), "no new worktree is provisioned");
});

test("dispatcher still reports a genuine pending session lookup failure", () => {
  const { calls } = runPendingDispatcher(() => {
    throw new Error("Command failed: opencode --server http://server api get /api/session/x HTTP 500 Internal Server Error");
  });

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /look up pending session/);
  assert.match(prompts[0].payload.text, /500/);
});

test("dispatcher reports a formerly log-only cleanup failure", () => {
  const files = new Map();
  const api = dispatcherApi({
    // A page without a cursor is an incomplete inventory: cleanup is skipped
    // and the failure used to be logged only.
    "get /api/session?limit=100": () => ({ data: [] })
  });
  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].payload.text, /dispatcher automation failure:/);
  assert.match(prompts[0].payload.text, /read session inventory for cleanup/);
  assert.match(prompts[0].payload.text, /incomplete session page/);
  assert.equal(prompts[0].payload.resume, true);

  const report = JSON.parse(files.get("/state/runner-reports.json"));
  assert.equal(Object.keys(report.notified).length, 1);
});

test("dispatcher reports each distinct failure independently", () => {
  const files = new Map();
  const api = dispatcherApi({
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
  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  const prompts = reportPrompts(calls);
  assert.equal(prompts.length, 2, "one notification per distinct failure");
  assert.notEqual(prompts[0].payload.text, prompts[1].payload.text);
  assert.ok(prompts.some((prompt) => /read session inventory for cleanup/.test(prompt.payload.text)));
  assert.ok(prompts.some((prompt) => /remove stale session/.test(prompt.payload.text)));
});

test("dispatcher deduplicates an unchanged failure across passes", () => {
  const files = new Map();
  const api = dispatcherApi({ "get /api/session?limit=100": () => ({ data: [] }) });

  const first = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);
  assert.equal(reportPrompts(first.calls).length, 1);

  const second = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);
  assert.equal(reportPrompts(second.calls).length, 0);
});

test("dispatcher retries a call that never reached the server", () => {
  const files = new Map();
  let attempts = 0;
  const api = dispatcherApi({
    "get /api/session?limit=100": () => {
      attempts += 1;
      if (attempts < 3) throw unreachable();
      return { data: [{ id: "ses_system", location: { directory: "/srv" } }], cursor: { next: null } };
    }
  });

  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  assert.equal(calls.filter((call) => call.endpoint === "/api/session?limit=100").length, 3, "the unreachable call is retried until it succeeds");
  assert.deepEqual(reportPrompts(calls), [], "a recovered call is not a failure");
});

test("dispatcher stops retrying an unreachable server and reports the failure once", () => {
  const files = new Map();
  const api = dispatcherApi({
    "get /api/session?limit=100": () => { throw unreachable(); }
  });

  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  assert.equal(calls.filter((call) => call.endpoint === "/api/session?limit=100").length, 3, "one call plus the configured retries");
  assert.equal(reportPrompts(calls).length, 1, "the genuine failure is still reported");
  assert.match(reportPrompts(calls)[0].payload.text, /read session inventory for cleanup/);
});

test("dispatcher retries an unhealthy server health response", () => {
  const files = new Map();
  let attempts = 0;
  const api = dispatcherApi({
    "get /api/session?limit=100": () => {
      attempts += 1;
      if (attempts < 2) throw unhealthy();
      return { data: [{ id: "ses_system", location: { directory: "/srv" } }], cursor: { next: null } };
    }
  });

  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  assert.equal(calls.filter((call) => call.endpoint === "/api/session?limit=100").length, 2, "the 503 health response is retried until it succeeds");
  assert.deepEqual(reportPrompts(calls), []);
});

test("dispatcher does not retry a server error that answered", () => {
  const files = new Map();
  const api = dispatcherApi({
    "get /api/session?limit=100": () => {
      throw new Error("Command failed: opencode --server http://server api get /api/session?limit=100 HTTP 500 Internal Server Error");
    }
  });

  const { calls } = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api);

  assert.equal(calls.filter((call) => call.endpoint === "/api/session?limit=100").length, 1, "an error from the server is not a lost request");
  assert.equal(reportPrompts(calls).length, 1);
});

test("dispatcher refuses an invalid retry configuration instead of silently ignoring it", () => {
  // A failed pass must not look successful: the error aborts it and is
  // reported through the normal dispatcher-pass failure path.
  assert.throws(
    () => runShell(
      shellScript("dispatcher.automation.json", "DISPATCHER_EOF"),
      { ...DISPATCHER_ENV, API_RETRY_DELAYS_MS: "soon" },
      new Map(),
      dispatcherApi()
    ),
    /invalid API_RETRY_DELAYS_MS/
  );
});

test("dispatcher retries a report whose delivery failed before marking it notified", () => {
  const files = new Map();
  const failing = dispatcherApi({
    "get /api/session?limit=100": () => ({ data: [] }),
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1);
  const queued = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(queued.notified, {}, "nothing is marked notified before delivery succeeds");
  assert.equal(Object.keys(queued.pending).length, 1, "the undelivered report is persisted");

  const second = runShell(
    shellScript("dispatcher.automation.json", "DISPATCHER_EOF"),
    DISPATCHER_ENV,
    files,
    dispatcherApi({ "get /api/session?limit=100": () => ({ data: [] }) })
  );
  assert.equal(reportPrompts(second.calls).length, 1, "the undelivered report is retried");
  const recorded = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);
});

test("dispatcher retries a one-off report on a healthy pass", () => {
  const files = new Map();
  const failing = dispatcherApi({
    "get /api/session?limit=100": () => ({ data: [] }),
    "post /api/session/ses_system/prompt": () => {
      throw new Error("delivery down");
    }
  });

  const first = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, failing);
  assert.equal(reportPrompts(first.calls).length, 1);

  // The failure does not recur, yet its undelivered report is retried.
  const second = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, dispatcherApi());
  assert.equal(reportPrompts(second.calls).length, 1);
  const recorded = JSON.parse(files.get("/state/runner-reports.json"));
  assert.deepEqual(recorded.pending, {});
  assert.equal(Object.keys(recorded.notified).length, 1);

  const third = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, dispatcherApi());
  assert.equal(reportPrompts(third.calls).length, 0, "the delivered report is not repeated");
});

test("dispatcher delivers a v3 entry with the poller policy between text and execution contract", () => {
  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  }, {
    policy: "GitHub task instructions:\n- policy line",
    entry: { contractVersion: 3, text: "- [issue assigned] ticket" }
  });

  const prompt = calls.find(call => call.method === "post" && String(call.endpoint).endsWith("/prompt"));
  assert.ok(prompt, "the work is delivered");
  assert.ok(
    prompt.payload.text.startsWith("- [issue assigned] ticket\n\nGitHub task instructions:\n- policy line\n\n"),
    "the policy sits between the ticket text and the execution contract"
  );
});

test("dispatcher delivers the policy a v3 entry was queued under, not the current one", () => {
  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  }, {
    policy: "the updated policy",
    policies: { "deadbeefdeadbeef": "the policy it was queued under" },
    entry: { contractVersion: 3, text: "- [issue assigned] ticket", policyId: "deadbeefdeadbeef" }
  });

  const prompt = calls.find(call => call.method === "post" && String(call.endpoint).endsWith("/prompt"));
  assert.ok(prompt, "the work is delivered");
  assert.ok(
    prompt.payload.text.startsWith("- [issue assigned] ticket\n\nthe policy it was queued under\n\n"),
    "the queued policy version is appended, not the current one"
  );
});

test("dispatcher accepts a v3 entry whose policy id matches the current policy", async () => {
  // Produce a real v3 entry and policy with the poller, so the id and the text
  // are consistent by construction.
  const github = Object.assign(pollerTools().github, {
    // No notification backend: the search channel is the fallback that runs.
    list_notifications: async () => { throw new Error("no notifications backend"); },
    search_issues: async (request) => request.query.indexOf("assignee") === 0
      ? { items: [{
          number: 5,
          title: "item 5",
          html_url: "https://github.com/owner/repo/issues/5",
          repository_url: "https://api.github.com/repos/owner/repo",
          updated_at: "2026-12-16T10:00:00Z",
          comments: 0,
          user: { login: "human" }
        }] }
      : { items: [] }
  });
  const polled = (await runPoller(pollerTools({ github }), null)).result.state;
  const entry = polled.pending[0];
  assert.ok(entry.policyId);

  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  }, { policy: polled.policy, entry });
  const prompt = calls.find(call => call.method === "post" && String(call.endpoint).endsWith("/prompt") && !call.endpoint.includes("ses_system"));
  assert.ok(prompt, "the work is delivered");
  assert.ok(prompt.payload.text.startsWith(entry.text + "\n\n" + polled.policy + "\n\n"));
});

test("dispatcher refuses a v3 entry with an unknown explicit policy id", () => {
  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  }, {
    policy: "a nonempty current policy",
    entry: { contractVersion: 3, text: "ticket", policyId: "0000000000000000" }
  });

  assert.equal(
    calls.some(call => call.method === "post" && String(call.endpoint).endsWith("/prompt") && !call.endpoint.includes("ses_system")),
    false,
    "the current policy is not silently substituted"
  );
  assert.ok(reportPrompts(calls).some(prompt => /policy version 0000000000000000 is missing/.test(prompt.payload.text)));
});

test("dispatcher refuses a v3 entry when the poller state carries no policy", () => {
  const { calls } = runPendingDispatcher((endpoint) => {
    throw new Error("Command failed: opencode --server http://server api get " + endpoint + " HTTP 404 Not Found");
  }, { entry: { contractVersion: 3 } });

  assert.equal(
    calls.some(call => call.method === "post" && String(call.endpoint).endsWith("/prompt") && !call.endpoint.includes("ses_system")),
    false,
    "nothing is delivered without the policy"
  );
  assert.ok(reportPrompts(calls).some(prompt => /v3 entry without the poller policy/.test(prompt.payload.text)));
});

// ---------------------------------------------------------------------------
// Nudger
// ---------------------------------------------------------------------------

const NUDGER_ID = "ses_github_owner_repo_issue_1_deadbeef";
const NUDGER_ENDPOINT = "/api/session/" + NUDGER_ID;
const NUDGER_TIME = { created: 1, busy: 2, idle: 3, updated: 3 };
function nudgerApi(overrides = {}, state = {}) {
  const session = { id: NUDGER_ID, title: "owner/repo#1: work", time: NUDGER_TIME, outcome: "succeeded", ...state.session };
  const messages = state.messages || [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 3 } },
    { id: "msg_answer", type: "assistant", time: { created: 2, completed: 3 }, content: [{ type: "text", text: "still working" }] },
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const defaults = {
    "get /api/session/active": () => ({ data: {} }),
    "get /api/session?limit=100": () => ({
      data: [{ id: "ses_system", location: { directory: "/srv" } }, { ...session, location: { directory: "/srv/test" } }],
      cursor: { next: null }
    }),
    "get /api/session": () => ({ data: [] }),
    "get /api/experimental/automation": () => ({ data: [] }),
    ["get " + NUDGER_ENDPOINT]: () => ({ data: session }),
    ["get " + NUDGER_ENDPOINT + "/inbox"]: () => ({ data: [] }),
    ["get " + NUDGER_ENDPOINT + "/message?limit=100&order=desc"]: () => ({ data: messages, cursor: { next: null } }),
    ["post " + NUDGER_ENDPOINT + "/prompt"]: () => { throw new Error("nudge delivery failed"); },
    "post /api/session/ses_system/prompt": () => null
  };
  return (method, endpoint, payload) => {
    const fn = overrides[method + " " + endpoint] || defaults[method + " " + endpoint];
    if (!fn) throw new Error("unexpected API " + method + " " + endpoint);
    return fn(payload);
  };
}
function runNudger(files, handler, env = {}, git) {
  // The default session checkout exists: recovery only skips a missing one.
  files.set("/srv/test", "");
  return runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), {...DISPATCHER_ENV, ...env}, files, handler, git);
}
function recoveryCalls(calls) {
  return calls.filter(c => c.method === "post" && c.endpoint === NUDGER_ENDPOINT + "/prompt");
}
// The git state of the managed worktree a nudger test session runs in.
function nudgerGit(state = {}) {
  return (args) => {
    if (args.includes("--is-inside-work-tree")) return state.repository === false ? "" : "true";
    if (args.includes("--abbrev-ref")) {
      const target = args[args.length - 1];
      if (target === "@{u}") throw new Error("fatal: no upstream configured for branch");
      if (target === "origin/HEAD") return state.remoteHead || "origin/main";
      return state.branch || "dispatch-issue-1-deadbeef";
    }
    if (args.includes("cherry")) {
      if (state.cherry !== undefined) return state.cherry;
      // By default every unpushed commit is also absent upstream.
      return Array.from({ length: state.unpushed || 0 }, (_, i) =>
        "+ " + String(i).padStart(40, "0") + " commit " + i).join("\n");
    }
    if (args.includes("rev-parse")) return state.branch || "dispatch-issue-1-deadbeef";
    if (args.includes("rev-list")) {
      if (state.unreadable) throw new Error("fatal: bad object HEAD");
      if (state.malformed) return "not-a-number";
      return String(state.unpushed || 0);
    }
    if (args.includes("status")) return state.dirty || "";
    return "";
  };
}
// A session directory the dispatcher manages as a worktree, with the minimum the
// in-memory filesystem needs to see it.
function nudgerWorktreeFiles() {
  return new Map([["/worktrees", ""], ["/worktrees/t1", ""]]);
}
const NUDGER_WORKTREE = { location: { directory: "/worktrees/t1" } };
const MARKER_MESSAGES = [
  {type:"idle",outcome:"succeeded"},
  {type:"assistant",time:{completed:3},content:[{type:"text",text:"[DISPATCH:COMPLETED]"}]},
  {type:"user",id:"msg_task",text:"task",metadata:{dispatch:true}}
];
test("nudger skips a session whose checkout is gone", () => {
  // A session can outlive its worktree. A prompt is then rejected (404) and
  // retrying it every pass only repeats the failure: recovery must leave it.
  const result = runNudger(new Map(), nudgerApi({
    "get /api/session?limit=100": () => ({
      data: [
        { id: "ses_system", location: { directory: "/srv" } },
        { id: NUDGER_ID, title: "owner/repo#1: work", time: NUDGER_TIME, outcome: "succeeded", location: { directory: "/srv/missing" } }
      ],
      cursor: { next: null }
    })
  }));

  assert.equal(result.calls.some((call) => String(call.endpoint).startsWith(NUDGER_ENDPOINT)), false, "the unrecoverable session is not queried");
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("nudger reports failed delivery and retries the same durable prompt ID", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(first.calls).length, 1);
  assert.match(reportPrompts(first.calls)[0].payload.text, /nudge delivery failed/);
  const second = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 0);
  assert.equal(recoveryCalls(first.calls)[0].payload.id, recoveryCalls(second.calls)[0].payload.id);
});
test("nudger retries undelivered system reports", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({"post /api/session/ses_system/prompt": () => {throw new Error("delivery down");}}));
  assert.equal(reportPrompts(first.calls).length, 1);
  assert.equal(Object.keys(JSON.parse(files.get("/state/nudger-reports.json")).pending).length, 1);
  const second = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 1);
  assert.equal(reportPrompts(runNudger(files, nudgerApi()).calls).length, 0);
});
test("nudger skips only an exact standalone marker with successful idle", () => {
  for (const [reply, expected] of [["[DISPATCH:COMPLETED]",0],["done\n[DISPATCH:COMPLETED]",1],["[DISPATCH:COMPLETED]\n[DISPATCH:COMPLETED]",1],["",1]]) {
    const messages = [
      {type:"idle",outcome:"succeeded"},
      {type:"assistant",time:{completed:3},content:[{type:"text",text:reply}]},
      {type:"user",id:"msg_task",text:"task",metadata:{dispatch:true}}
    ];
    assert.equal(recoveryCalls(runNudger(new Map(),nudgerApi({}, {messages})).calls).length,expected);
  }
});
test("nudger rejects a marker the worktree contradicts and names the evidence", () => {
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({branch:"dispatch-issue-1-deadbeef", unpushed:2, dirty:" M notes.md\n?? scratch.txt"}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /Completion marker: emitted exactly, but the worktree contradicts it/);
  assert.match(recovery[0].payload.text, /Worktree \/worktrees\/t1 on branch dispatch-issue-1-deadbeef/);
  assert.match(recovery[0].payload.text, /Unpushed commits: 2/);
  assert.match(recovery[0].payload.text, /Dirty files: M notes.md, \?\? scratch.txt/);
});
test("nudger accepts a marker when the unpushed commits are already merged upstream", () => {
  // A rebase merge rewrites commit ids: the work is delivered although the
  // branch commits sit on no remote ref. The plain reachability count would
  // contradict a finished session forever and exhaust its recovery budget.
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unpushed: 4, cherry: ["-", "-", "-", "-"].join("\n")}));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("nudger counts only the commits that are on no remote as unpushed", () => {
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unpushed: 3, cherry: ["-", "-", "+"].join("\n")}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1, "one undelivered change still contradicts the marker");
  assert.match(recovery[0].payload.text, /Unpushed commits: 1/);
});
test("nudger probes a missing upstream without emitting git diagnostics", () => {
  const probes = [];
  const git = (args) => {
    if (args.includes("rev-parse") && args.includes("@{u}")) probes.push(args);
    return nudgerGit({unpushed: 1})(args);
  };
  runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {}, git);
  assert.equal(probes.length, 1, "the branch upstream is probed");
  assert.ok(probes[0].includes("--verify"), "the probe is a verification");
  assert.ok(probes[0].includes("--quiet"), "a missing upstream is not reported as a git error");
});
test("nudger records a contradicted marker against the recovery budget", () => {
  const files = nudgerWorktreeFiles();
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const session = {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE};
  const env = {NUDGER_MAX_RECOVERY_PROMPTS:"1"};
  const git = nudgerGit({unpushed:1});
  const first = runNudger(files, nudgerApi(accept, session), env, git);
  assert.equal(recoveryCalls(first.calls).length, 1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID].recoveryPrompts, 1);
  const second = runNudger(files, nudgerApi(accept, session), env, git);
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.equal(reportPrompts(second.calls).length, 1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID].status, "exhausted");
});
test("nudger accepts a marker when the worktree is pushed, dirty or not", () => {
  for (const dirty of ["", " M notes.md\n?? scratch.txt"]) {
    const result = runNudger(nudgerWorktreeFiles(),
      nudgerApi({}, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
      {},
      nudgerGit({unpushed:0, dirty}));
    assert.equal(recoveryCalls(result.calls).length, 0, "dirty files alone never block " + JSON.stringify(dirty));
  }
});
test("nudger recovers a marker when the worktree state cannot be read", () => {
  // Unknown is not verified absence: the managed worktree cannot prove the
  // work was delivered, so the marker is not trusted. The existing budget
  // bounds the recovery loop.
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi(accept, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unreadable:true}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /Completion marker: emitted exactly, but the worktree state could not be verified/);
  assert.match(recovery[0].payload.text, /git state unreadable \(fatal: bad object HEAD\)/);
});
test("nudger recovers a marker when the unpushed count is malformed", () => {
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi(accept, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({malformed:true}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /unexpected unpushed commit count "not-a-number"/);
});
test("nudger recovers a marker in a managed directory that is not a repository", () => {
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi(accept, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({repository:false}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /git state unreadable \(not a git work tree\)/);
});
test("nudger keeps the old decision for a session outside every worktree root", () => {
  // A legacy shared checkout is not the dispatcher's artifact: no git call is made
  // and the marker is accepted on message shape alone.
  let gitCalls = 0;
  const result = runNudger(new Map(),
    nudgerApi({}, {messages: MARKER_MESSAGES}),
    {},
    (args) => { gitCalls++; return ""; });
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.equal(gitCalls, 0);
});
test("nudger attributes a session to its worktree when the fresh read lost the location", () => {
  // The validated inventory entry is the same session: a fresh read without a
  // location must not silently downgrade it to an unmanaged checkout.
  const inventory = {
    "get /api/session?limit=100": () => ({
      data: [{id:"ses_system",location:{directory:"/srv"}},
        {id:NUDGER_ID,title:"owner/repo#1: work",time:NUDGER_TIME,outcome:"succeeded",location:{directory:"/worktrees/t1"}}],
      cursor: { next: null }
    })
  };
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi(inventory, {messages: MARKER_MESSAGES}),
    {},
    nudgerGit({unpushed:5}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /Unpushed commits: 5/);
});
test("nudger inspects a session recorded under a worktree root even if the root is gone", () => {
  // A vanished worktree is still the dispatcher's responsibility: attribution is
  // by path, not by the directory still existing.
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(new Map(),
    nudgerApi(accept, {messages: MARKER_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unpushed:2}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /Worktree \/worktrees\/t1 on branch dispatch-issue-1-deadbeef/);
  assert.match(recovery[0].payload.text, /Unpushed commits: 2/);
});
test("nudger names the last reply in an ordinary recovery prompt", () => {
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unpushed:3}));
  const recovery = recoveryCalls(result.calls);
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].payload.text, /Completion marker: not emitted/);
  assert.match(recovery[0].payload.text, /Last assistant reply: still working/);
  assert.match(recovery[0].payload.text, /Unpushed commits: 3/);
});
test("nudger persists exhaustion, reports once, and resets on a new task", () => {
  const files = new Map();
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const env = {NUDGER_MAX_RECOVERY_PROMPTS:"2"};
  for (let i=0;i<2;i++) {
    const result=runNudger(files,nudgerApi(accept),env);
    assert.equal(recoveryCalls(result.calls).length,1);
    assert.equal(reportPrompts(result.calls).length,0);
  }
  const third=runNudger(files,nudgerApi(accept),env);
  assert.equal(recoveryCalls(third.calls).length,0);
  assert.equal(reportPrompts(third.calls).length,1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID].status,"exhausted");
  const fourth=runNudger(files,nudgerApi(accept),env);
  assert.equal(recoveryCalls(fourth.calls).length,0);
  assert.equal(reportPrompts(fourth.calls).length,0);
  const messages=[{type:"idle",outcome:"succeeded"},{type:"assistant",time:{completed:3},content:[{type:"text",text:"work"}]},{type:"user",id:"msg_new",metadata:{dispatch:true}}];
  assert.equal(recoveryCalls(runNudger(files,nudgerApi(accept,{messages}),env).calls).length,1);
});
test("nudger zero limit and invalid limit", () => {
  const zero=runNudger(new Map(),nudgerApi(),{NUDGER_MAX_RECOVERY_PROMPTS:"0"});
  assert.equal(recoveryCalls(zero.calls).length,0);
  assert.equal(reportPrompts(zero.calls).length,1);
  const invalid=runNudger(new Map(),nudgerApi(),{NUDGER_MAX_RECOVERY_PROMPTS:"-1"});
  assert.match(reportPrompts(invalid.calls)[0].payload.text,/invalid NUDGER_MAX_RECOVERY_PROMPTS/);
});
test("nudger reports corrupt ledger", () => {
  const result=runNudger(new Map([["/state/nudger.json","not json"]]),nudgerApi());
  assert.match(reportPrompts(result.calls)[0].payload.text,/ledger corrupt/);
});


function executionLog(reason) {
  return [
    {type:"session.execution.started"},
    {type:"session.execution.interrupted",data:{reason}},
    {type:"log.synced"}
  ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
}
const NUDGER_LOG = "/api/experimental/session/" + NUDGER_ID + "/log?follow=false";
test("nudger investigates shutdown and resumes via a prompt if no native input exists", () => {
  const result = runNudger(new Map(), nudgerApi({
    ["get " + NUDGER_LOG]: () => executionLog("shutdown"),
    ["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})
  }, {session:{outcome:"interrupted",time:{...NUDGER_TIME,busy:4}}}));
  assert.equal(recoveryCalls(result.calls).length,1);
});
test("nudger never resumes explicit user interruption", () => {
  const result = runNudger(new Map(), nudgerApi({
    ["get " + NUDGER_LOG]: () => executionLog("user")
  }, {session:{outcome:"interrupted"}}));
  assert.equal(recoveryCalls(result.calls).length,0);
  assert.equal(reportPrompts(result.calls).length,0);
});
test("nudger wakes existing inbox input before sending a new prompt", () => {
  const files=new Map();
  const handler=nudgerApi({
    ["get " + NUDGER_ENDPOINT + "/inbox"]: () => ({data:[{id:"msg_pending",type:"user",payload:{text:"new task",metadata:{dispatch:true}}}]}),
    ["patch " + NUDGER_ENDPOINT + "/inbox/msg_pending"]: p => {assert.equal(p.delivery,"steer");}
  });
  const first=runNudger(files,handler);
  assert.equal(first.calls.filter(c=>c.method==="patch").length,1);
  assert.equal(recoveryCalls(first.calls).length,0);
  const second=runNudger(files,handler);
  assert.equal(second.calls.filter(c=>c.method==="patch").length,0);
  assert.equal(recoveryCalls(second.calls).length,0);
  assert.equal(reportPrompts(second.calls).length,1);
});
test("nudger reconciles accepted recovery after crash without duplicate prompt", () => {
  const files=new Map();
  const first=runNudger(files,nudgerApi());
  const id=recoveryCalls(first.calls)[0].payload.id;
  const messages=[
    {type:"idle",outcome:"succeeded"},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"not done"}]},
    {type:"user",id,metadata:{nudgerRecovery:true}},
    {type:"user",id:"msg_task",metadata:{dispatch:true}}
  ];
  const second=runNudger(files,nudgerApi({}, {messages}),{NUDGER_MAX_RECOVERY_PROMPTS:"1"});
  assert.equal(recoveryCalls(second.calls).length,0);
  assert.equal(reportPrompts(second.calls).length,1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID].recoveryPrompts,1);
});
test("nudger does not accept a marker after failed execution", () => {
  const messages=[
    {type:"idle",outcome:"failed"},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"[DISPATCH:COMPLETED]"}]},
    {type:"user",id:"msg_task",metadata:{dispatch:true}}
  ];
  const result=runNudger(new Map(),nudgerApi({}, {messages,session:{outcome:"failed"}}));
  assert.equal(recoveryCalls(result.calls).length,1);
});
test("nudger does not act on a session that became active during inspection", () => {
  let reads=0;
  const result=runNudger(new Map(),nudgerApi({
    "get /api/session/active":()=>({data:++reads===1?{}:{[NUDGER_ID]:true}})
  }));
  assert.equal(recoveryCalls(result.calls).length,0);
  assert.equal(reportPrompts(result.calls).length,0);
});
test("nudger does not accept a stale marker preceding a newer prompt", () => {
  const messages=[
    {type:"idle",outcome:"succeeded"},
    {type:"user",id:"msg_recovery",metadata:{nudgerRecovery:true}},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"[DISPATCH:COMPLETED]"}]},
    {type:"user",id:"msg_task",metadata:{dispatch:true}}
  ];
  assert.equal(recoveryCalls(runNudger(new Map(),nudgerApi({}, {messages})).calls).length,1);
});
test("nudger stops reading message pages at the newest task", () => {
  // A long session history must not cost one API call per page: nothing older
  // than the newest task can change a recovery decision. The second page has no
  // handler, so requesting it would fail the recovery and be reported.
  const result = runNudger(new Map(), nudgerApi({
    ["get " + NUDGER_ENDPOINT + "/message?limit=100&order=desc"]: () => ({
      data: [
        { id: "msg_idle", type: "idle", outcome: "succeeded" },
        { id: "msg_answer", type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "still working" }] },
        { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true } }
      ],
      cursor: { next: "page-2" }
    }),
    ["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })
  }));
  assert.equal(recoveryCalls(result.calls).length, 1, "the decision is made from the first page");
  assert.equal(reportPrompts(result.calls).length, 0, "the older page is never requested");
});
test("nudger reads further pages while only recovery prompts are newer than the task", () => {
  const seen = [];
  const result = runNudger(new Map(), nudgerApi({
    ["get " + NUDGER_ENDPOINT + "/message?limit=100&order=desc"]: () => ({
      data: [{ id: "msg_recovery", type: "user", metadata: { nudgerRecovery: true } }],
      cursor: { next: "page-2" }
    }),
    ["get " + NUDGER_ENDPOINT + "/message?cursor=page-2"]: () => {
      seen.push("page-2");
      return { data: [{ id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true } }], cursor: { next: null } };
    },
    ["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })
  }));
  assert.deepEqual(seen, ["page-2"], "the task is on the second page");
  assert.equal(recoveryCalls(result.calls).length, 1);
});

const BLOCKED_MESSAGES = [
  {type:"idle",outcome:"succeeded"},
  {type:"assistant",time:{completed:3},content:[{type:"text",text:"[DISPATCH:BLOCKED]"}]},
  {type:"user",id:"msg_task",text:"task",metadata:{dispatch:true}}
];
test("nudger ignores direct interactive messages newer than the dispatched task", () => {
  // A human talking to a worker session is in the loop: the last reply can
  // ask for data without becoming an automated recovery target.
  const messages = [
    {type:"idle",outcome:"succeeded"},
    {type:"assistant",time:{completed:6},content:[{type:"text",text:"I need the poller path and dmesg output."}]},
    {type:"user",id:"msg_chat",text:"Without my poller switching does not work.",metadata:{agent:"build",model:{providerID:"p",modelID:"m"}}},
    {type:"user",id:"msg_task",text:"do work",metadata:{dispatch:true}}
  ];
  const result = runNudger(new Map(), nudgerApi({}, {messages}));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("nudger ignores a worker session driven only by direct chat", () => {
  const messages = [
    {type:"idle",outcome:"succeeded"},
    {type:"assistant",time:{completed:2},content:[{type:"text",text:"answer"}]},
    {type:"user",id:"msg_chat",text:"just a question"}
  ];
  const result = runNudger(new Map(), nudgerApi({}, {messages}));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("nudger still recognizes a legacy dispatch task by its execution contract", () => {
  const messages = [
    {type:"idle",outcome:"succeeded"},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"still working"}]},
    {type:"user",id:"msg_task",text:"fix it\n\nExecution contract:\n- old wording"}
  ];
  const result = runNudger(new Map(), nudgerApi({}, {messages}));
  assert.equal(recoveryCalls(result.calls).length, 1);
});
test("nudger accepts a blocked marker without recovery or a failure report", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, {messages: BLOCKED_MESSAGES}));
  assert.equal(recoveryCalls(first.calls).length, 0);
  assert.deepEqual(reportPrompts(first.calls), []);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "blocked");
  assert.equal(record.recoveryPrompts, 0);
  const second = runNudger(files, nudgerApi({}, {messages: BLOCKED_MESSAGES}));
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.deepEqual(reportPrompts(second.calls), []);
});
test("nudger accepts a blocked marker regardless of pending worktree commits", () => {
  const result = runNudger(nudgerWorktreeFiles(),
    nudgerApi({}, {messages: BLOCKED_MESSAGES, session: NUDGER_WORKTREE}),
    {},
    nudgerGit({unpushed:2}));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("nudger does not accept a blocked marker with extra text or tool output", () => {
  for (const content of [
    [{type:"text",text:"[DISPATCH:BLOCKED] waiting"}],
    [{type:"text",text:"[DISPATCH:BLOCKED]"},{type:"tool"}]
  ]) {
    const messages = [
      {type:"idle",outcome:"succeeded"},
      {type:"assistant",time:{completed:3},content},
      {type:"user",id:"msg_task",metadata:{dispatch:true}}
    ];
    const result = runNudger(new Map(), nudgerApi({}, {messages}));
    assert.equal(recoveryCalls(result.calls).length, 1);
  }
});
test("nudger reports a blocked marker that was not accepted", () => {
  const messages = [
    {type:"idle",outcome:"failed"},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"[DISPATCH:BLOCKED]"}]},
    {type:"user",id:"msg_task",metadata:{dispatch:true}}
  ];
  const result = runNudger(new Map(), nudgerApi({}, {messages, session:{outcome:"failed"}}));
  assert.match(recoveryCalls(result.calls)[0].payload.text,
    /Completion marker: present in the final reply but not accepted/);
});
test("nudger resets a blocked assignment when a new task arrives", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, {messages: BLOCKED_MESSAGES}));
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID].status, "blocked");
  const fresh = [
    {type:"idle",outcome:"succeeded"},
    {type:"assistant",time:{completed:3},content:[{type:"text",text:"still working"}]},
    {type:"user",id:"msg_new",text:"new task",metadata:{dispatch:true}}
  ];
  const accept = {["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({data:{id:p.id}})};
  const result = runNudger(files, nudgerApi(accept, {messages: fresh}));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.taskId, "msg_new");
  assert.equal(record.status, "tracking");
  assert.equal(record.recoveryPrompts, 1);
});

// ---- mechanical block watching ---------------------------------------------

// The watcher template is embedded in the dispatcher payload and shown to the
// model in the recovery prompt. Extract the deployed text for execution.
// The template ships a future sample timestamp so a forgotten replacement
// fails closed (no wake) instead of looping. Tests substitute the real block
// time before executing it.
const WATCH_SAMPLE_TIME = 'Date.parse("2099-01-01T00:00:00.000Z")';
function blockWatchTemplate(env = {}, blockedAt = "2026-01-01T00:00:00.000Z") {
  const rendered = render(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), { ...DISPATCHER_ENV, ...env });
  const match = /const BLOCK_WATCH_CODE = ("(?:[^"\\]|\\.)*");/.exec(rendered);
  assert.ok(match, "the dispatcher embeds the block-watch template");
  const code = JSON.parse(match[1]);
  if (blockedAt === null) return code;
  assert.ok(code.includes(WATCH_SAMPLE_TIME), "the template carries the sample timestamp");
  return code.replace(WATCH_SAMPLE_TIME, 'Date.parse("' + blockedAt + '")');
}
function runBlockWatch(code, tools, state) {
  const fn = new Function("tools", "state", "return (async () => {\n" + code + "\n})();");
  return fn(tools, state);
}
function githubIssueTool(responder) {
  return { github: { issue_read: async (args) => responder(args) } };
}
function syntheticWake(id = "msg_wake", overrides = {}) {
  return {
    id,
    type: "synthetic",
    text: "[DISPATCH:UNBLOCKED]\nBlocked item(s) are now closed: owner/repo#123",
    metadata: { source: "automation", automation: { id: "aut_watch", name: "block-watch-1", run: 1 } },
    time: { created: 8 },
    ...overrides
  };
}
function recoveryAfterWake(reply, wake = syntheticWake()) {
  return [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    { id: "msg_reply", type: "assistant", time: { created: 9, completed: 9 }, content: [{ type: "text", text: reply }] },
    wake,
    { id: "msg_task", type: "user", text: "task", metadata: { dispatch: true }, time: { created: 1 } }
  ];
}
function blockedFiles() {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: BLOCKED_MESSAGES }));
  return files;
}

test("block-watch template wakes once when every listed item closed after the block", async () => {
  const calls = [];
  const tools = githubIssueTool((args) => {
    calls.push(args);
    return { issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } };
  });
  const result = await runBlockWatch(blockWatchTemplate(), tools, null);
  assert.deepEqual(calls, [{ owner: "OWNER", repo: "REPO", issue_number: 123, method: "get" }]);
  assert.equal(result.done, true);
  assert.match(result.send.prompt, /^\[DISPATCH:UNBLOCKED\]/);
  assert.match(result.send.prompt, /OWNER\/REPO#123/);
  assert.match(result.send.prompt, /\[DISPATCH:COMPLETED\]/);
  assert.match(result.send.prompt, /\[DISPATCH:BLOCKED\]/);
});
test("block-watch template waits while an item is still open", async () => {
  const result = await runBlockWatch(blockWatchTemplate(),
    githubIssueTool(() => ({ issue: { state: "open" } })), null);
  assert.deepEqual(result, { state: { runs: 1 } });
});
test("block-watch template ignores a closure that predates the block", async () => {
  const result = await runBlockWatch(blockWatchTemplate(),
    githubIssueTool(() => ({ issue: { state: "closed", closed_at: "1999-12-31T00:00:00Z" } })), null);
  assert.equal(result.done, true);
  assert.equal(result.send, undefined);
  assert.deepEqual(result.state, { alreadyClosed: true });
});
test("block-watch template fails closed when the sample timestamp is left unreplaced", async () => {
  const result = await runBlockWatch(blockWatchTemplate({}, null),
    githubIssueTool(() => ({ issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } })), null);
  assert.equal(result.done, true);
  assert.equal(result.send, undefined);
  assert.deepEqual(result.state, { alreadyClosed: true });
});
test("block-watch template requires every item and tolerates an item already closed", async () => {
  const code = blockWatchTemplate().replace(/const items = \[[\s\S]*?\];/,
    'const items = [{ owner: "a", repo: "b", number: 1 }, { owner: "c", repo: "d", number: 2 }];');
  const after = { issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } };
  const before = { issue: { state: "closed", closed_at: "1999-12-31T00:00:00Z" } };
  const open = { issue: { state: "open" } };
  let responses = [after, open];
  let result = await runBlockWatch(code, githubIssueTool(() => responses.shift()), null);
  assert.deepEqual(result, { state: { runs: 1 } }, "one open item keeps the wake waiting");
  responses = [before, after];
  result = await runBlockWatch(code, githubIssueTool(() => responses.shift()), null);
  assert.equal(result.done, true);
  assert.match(result.send.prompt, /a\/b#1, c\/d#2/);
});
test("the recovery prompt documents the block-watch contract and the configured MCP name", () => {
  const result = runNudger(new Map(), nudgerApi(), { POLLER_GITHUB_MCP_SERVER: "gh_custom" });
  const text = recoveryCalls(result.calls)[0].payload.text;
  assert.match(text, /blocked-by: owner\/repo#123/);
  assert.match(text, /tools\.automation\.create/);
  assert.match(text, /block-watch-/);
  assert.match(text, /every: "10 minutes"/);
  assert.match(text, /expires: "in 7 days"/);
  assert.match(text, /tools\["gh_custom"\]\.issue_read/);
  assert.doesNotMatch(text, /tools\["github"\]\.issue_read/);
  assert.match(text, /\[DISPATCH:UNBLOCKED\]/);
  assert.match(text, /Current time:/);
  const defaults = runNudger(new Map(), nudgerApi());
  assert.match(recoveryCalls(defaults.calls)[0].payload.text, /tools\["github"\]\.issue_read/);
  const customInterval = runNudger(new Map(), nudgerApi(), { BLOCK_WATCH_INTERVAL: "30 minutes" });
  const intervalText = recoveryCalls(customInterval.calls)[0].payload.text;
  assert.match(intervalText, /every: "30 minutes"/);
  assert.doesNotMatch(intervalText, /every: "10 minutes"/);
});
test("nudger accepts blocked-by lines and stores them", () => {
  const files = new Map();
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "[DISPATCH:BLOCKED]\nblocked-by: owner/repo#123\nblocked-by: owner/repo#456" }] },
    { type: "user", id: "msg_task", text: "task", metadata: { dispatch: true } }
  ];
  const result = runNudger(files, nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "blocked");
  assert.deepEqual(record.blockers, ["owner/repo#123", "owner/repo#456"]);
});
test("nudger rejects malformed blocked-by lines instead of accepting a broken block", () => {
  for (const text of [
    "[DISPATCH:BLOCKED]\nblocked-by: not-an-item",
    "[DISPATCH:BLOCKED]\nblocked-by: owner/repo#123 extra",
    "[DISPATCH:BLOCKED]\nblocked-by: owner/repo#0",
    "[DISPATCH:BLOCKED]\nsomething else",
    "[DISPATCH:BLOCKED] owner/repo#123"
  ]) {
    const messages = [
      { type: "idle", outcome: "succeeded" },
      { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text }] },
      { type: "user", id: "msg_task", text: "task", metadata: { dispatch: true } }
    ];
    const result = runNudger(new Map(), nudgerApi({}, { messages }));
    assert.equal(recoveryCalls(result.calls).length, 1, JSON.stringify(text));
    assert.match(recoveryCalls(result.calls)[0].payload.text, /present in the final reply but not accepted/);
  }
});
test("nudger resumes a blocked session when the block watcher sends its prompt", () => {
  const files = blockedFiles();
  const messages = recoveryAfterWake("[DISPATCH:COMPLETED]");
  const result = runNudger(files, nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "tracking");
  assert.equal(record.lastWake, "msg_wake");
  assert.equal(record.blockers, undefined);
});
test("nudger continues recovery after a block watcher prompt when work is unfinished", () => {
  const files = blockedFiles();
  const accept = { ["post " + NUDGER_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } }) };
  const result = runNudger(files, nudgerApi(accept, { messages: recoveryAfterWake("still working") }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "tracking");
  assert.equal(record.recoveryPrompts, 1);
});
test("nudger consumes a block watcher prompt once even if the session blocks again", () => {
  const files = blockedFiles();
  const messages = recoveryAfterWake("[DISPATCH:BLOCKED]\nblocked-by: owner/repo#123");
  let result = runNudger(files, nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
  let record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "blocked");
  assert.equal(record.lastWake, "msg_wake");
  assert.deepEqual(record.blockers, ["owner/repo#123"]);
  result = runNudger(files, nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
  record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "blocked");
});
test("nudger ignores synthetic messages that are not block watcher prompts", () => {
  for (const wake of [
    syntheticWake("msg_other", { metadata: { source: "other" } }),
    syntheticWake("msg_note", { text: "just a synthetic note" }),
    syntheticWake("msg_plain", { metadata: {} })
  ]) {
    const files = blockedFiles();
    const result = runNudger(files, nudgerApi({}, { messages: recoveryAfterWake("still working", wake) }));
    assert.equal(recoveryCalls(result.calls).length, 0, JSON.stringify(wake.id));
    assert.deepEqual(reportPrompts(result.calls), []);
    const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
    assert.equal(record.status, "blocked");
    assert.equal(record.lastWake, undefined);
  }
});
test("nudger ignores a synthetic prompt older than the assignment", () => {
  const files = blockedFiles();
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded" },
    { id: "msg_reply", type: "assistant", time: { completed: 9 }, content: [{ type: "text", text: "[DISPATCH:BLOCKED]" }] },
    { id: "msg_task", type: "user", text: "task", metadata: { dispatch: true } },
    syntheticWake("msg_old")
  ];
  const result = runNudger(files, nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[NUDGER_ID];
  assert.equal(record.status, "blocked");
  assert.equal(record.lastWake, undefined);
});
test("nudger keeps an active block watcher while the session stays blocked", () => {
  const files = blockedFiles();
  const automation = watcherAutomation("aut_keep");
  const handler = nudgerApi({
    "get /api/experimental/automation": () => ({ data: [automation] }),
    ["delete /api/experimental/automation/" + automation.id]: () => ({})
  }, { messages: BLOCKED_MESSAGES });
  const result = runNudger(files, handler);
  assert.equal(result.calls.some((call) => call.method === "delete"), false);
});
function watcherAutomation(id, overrides = {}) {
  return { id, name: "block-watch-" + id, sessionID: NUDGER_ID, status: "active", ...overrides };
}
test("nudger deletes a block watcher once the block is consumed", () => {
  const files = blockedFiles();
  const automation = watcherAutomation("aut_done", { status: "done" });
  const deleted = [];
  const handler = nudgerApi({
    "get /api/experimental/automation": () => ({ data: [automation] }),
    ["delete /api/experimental/automation/" + automation.id]: () => { deleted.push(automation.id); return {}; }
  }, { messages: recoveryAfterWake("[DISPATCH:COMPLETED]") });
  runNudger(files, handler);
  assert.deepEqual(deleted, [automation.id]);
});
test("nudger deletes a finished block watcher even while the session is blocked", () => {
  const files = blockedFiles();
  const automation = watcherAutomation("aut_finished", { status: "done" });
  const deleted = [];
  const handler = nudgerApi({
    "get /api/experimental/automation": () => ({ data: [automation] }),
    ["delete /api/experimental/automation/" + automation.id]: () => { deleted.push(automation.id); return {}; }
  }, { messages: BLOCKED_MESSAGES });
  runNudger(files, handler);
  assert.deepEqual(deleted, [automation.id]);
});
test("nudger deletes block watchers when the stale session is removed", () => {
  const files = blockedFiles();
  const automation = watcherAutomation("aut_stale");
  const deleted = [];
  const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const handler = nudgerApi({
    "get /api/session": () => ({ data: [{ id: NUDGER_ID, title: "owner/repo#1: work", time: { created: 1, updated: old } }] }),
    ["delete /api/session/" + NUDGER_ID]: () => ({}),
    "get /api/experimental/automation": () => ({ data: [automation] }),
    ["delete /api/experimental/automation/" + automation.id]: () => { deleted.push(automation.id); return {}; }
  }, { messages: BLOCKED_MESSAGES });
  runNudger(files, handler);
  assert.deepEqual(deleted, [automation.id]);
});
test("nudger leaves foreign or non-dispatcher block watchers alone", () => {
  const files = blockedFiles();
  const automations = [
    watcherAutomation("aut_foreign", { sessionID: "ses_system" }),
    watcherAutomation("aut_user", { sessionID: "ses_plain_user_session" }),
    { id: "aut_other", name: "user-automation", sessionID: NUDGER_ID, status: "done" }
  ];
  const handler = nudgerApi({
    "get /api/experimental/automation": () => ({ data: automations }),
    "delete /api/experimental/automation/aut_foreign": () => ({}),
    "delete /api/experimental/automation/aut_user": () => ({}),
    "delete /api/experimental/automation/aut_other": () => ({})
  }, { messages: BLOCKED_MESSAGES });
  const result = runNudger(files, handler);
  assert.equal(result.calls.some((call) => call.method === "delete"), false);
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

test("Dispatcher keeps dispatch progress when recovery state is corrupt", () => {
  const files = new Map([["/state/nudger.json", "broken"]]);
  const result = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [
      { name: "poller-gitlab", state: { pending: [{ key: "team/app#3", stamp: "S", dispatch: false }] } }
    ] }),
    "get /api/model/default": () => ({ data: null })
  }));
  assert.equal(JSON.parse(files.get("/state/runner.json")).processed["poller-gitlab|team/app#3"], "S");
  assert.equal(files.get("/state/nudger.json"), "broken");
  assert.match(reportPrompts(result.calls)[0].payload.text, /ledger corrupt/);
});

test("Dispatcher defers recovery while the generated predecessor is still registered", () => {
  const result = runNudger(new Map(), nudgerApi({
    "get /api/experimental/automation": () => ({ data: [{
      name: "nudger", sessionID: "ses_system",
      action: { type: "shell", command: "node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode, from a git\nNUDGER_EOF" }
    }] })
  }));
  assert.deepEqual(recoveryCalls(result.calls), []);
  assert.deepEqual(reportPrompts(result.calls), []);
});
