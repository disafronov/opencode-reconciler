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
  if (options.files) for (const [file, content] of options.files) files.set(file, content);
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
  const result = runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), DISPATCHER_ENV, files, api, git);
  return { ...result, files };
}

test("dispatcher clears the recovery record when it delivers a new assignment", () => {
  const sessionID = ("ses_github_owner_repo_issue_17_" +
    require("node:crypto").createHash("sha1").update("poller-github|owner/repo|issue|17").digest("hex").slice(0, 8)).toLowerCase();
  const existing = JSON.stringify({ sessions: { [sessionID]: { taskId: "msg_old", recoveryPrompts: 2, status: "completed", observedUpdated: 1 } } });
  const { files } = runPendingDispatcher(() => {
    throw new Error("Command failed: opencode --server http://server api get /api/session/x HTTP 404 Not Found");
  }, { files: [["/state/nudger.json", existing]] });
  const ledger = JSON.parse(files.get("/state/nudger.json"));
  assert.equal(ledger.sessions[sessionID], undefined, "the delivered task starts with a fresh recovery record");
});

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
// Dispatcher recovery and block watching
// ---------------------------------------------------------------------------

const DISPATCH_ID = "ses_github_owner_repo_issue_1_deadbeef";
const DISPATCH_ENDPOINT = "/api/session/" + DISPATCH_ID;
const DISPATCH_TIME = { created: 1, busy: 2, idle: 3, updated: 3 };
const COMPLETED_RESULT = JSON.stringify({ dispatcher: { status: "completed" } });
const BLOCKER = { mcp: "github", path: "owner/repo", type: "issue", number: 123 };
const BLOCKED_RESULT = JSON.stringify({ dispatcher: { status: "blocked", blocked: [BLOCKER] } });
// A session revision (time.updated) newer than DISPATCH_TIME: the session
// changed since the previous pass inspected it.
const NEXT_TIME = { created: 1, busy: 2, idle: 3, updated: 9 };

function nudgerApi(overrides = {}, state = {}) {
  const session = { id: DISPATCH_ID, title: "owner/repo#1: work", time: DISPATCH_TIME, outcome: "succeeded", ...state.session };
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
    "post /api/experimental/automation": (payload) => ({ data: { ...payload, id: "aut_watch", status: "active" } }),
    ["get " + DISPATCH_ENDPOINT]: () => ({ data: session }),
    ["get " + DISPATCH_ENDPOINT + "/inbox"]: () => ({ data: [] }),
    ["get " + DISPATCH_ENDPOINT + "/message?limit=100&order=desc"]: () => ({ data: messages, cursor: { next: null } }),
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: () => { throw new Error("nudge delivery failed"); },
    "post /api/session/ses_system/prompt": () => null
  };
  return (method, endpoint, payload) => {
    const fn = overrides[method + " " + endpoint] || defaults[method + " " + endpoint];
    if (!fn) throw new Error("unexpected API " + method + " " + endpoint);
    return fn(payload);
  };
}
function runNudger(files, handler, env = {}) {
  files.set("/srv/test", "");
  return runShell(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), { ...DISPATCHER_ENV, ...env }, files, handler);
}
function recoveryCalls(calls) {
  return calls.filter(c => c.method === "post" && c.endpoint === DISPATCH_ENDPOINT + "/prompt");
}
function resultMessages(text, options = {}) {
  return [
    { id: "msg_idle", type: "idle", outcome: options.outcome || "succeeded", time: { created: 3 } },
    {
      id: options.assistantId || "msg_answer",
      type: "assistant",
      time: { created: 2, completed: options.completed === undefined ? 3 : options.completed },
      content: options.content || [{ type: "text", text }]
    },
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
}
function automationCreates(calls) {
  return calls.filter(c => c.method === "post" && c.endpoint === "/api/experimental/automation");
}
function automationDeletes(calls) {
  return calls.filter(c => c.method === "delete" && String(c.endpoint).startsWith("/api/experimental/automation/"));
}

test("dispatcher skips a session whose checkout is gone", () => {
  const result = runNudger(new Map(), nudgerApi({
    "get /api/session?limit=100": () => ({
      data: [
        { id: "ses_system", location: { directory: "/srv" } },
        { id: DISPATCH_ID, title: "owner/repo#1: work", time: DISPATCH_TIME, outcome: "succeeded", location: { directory: "/srv/missing" } }
      ],
      cursor: { next: null }
    })
  }));
  assert.equal(result.calls.some((call) => String(call.endpoint).startsWith(DISPATCH_ENDPOINT)), false, "the unrecoverable session is not queried");
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("dispatcher reports failed delivery and retries the same durable prompt ID", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(first.calls).length, 1);
  assert.match(reportPrompts(first.calls)[0].payload.text, /nudge delivery failed/);
  const second = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 0);
  assert.equal(recoveryCalls(first.calls)[0].payload.id, recoveryCalls(second.calls)[0].payload.id);
});
test("dispatcher retries undelivered system reports", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({"post /api/session/ses_system/prompt": () => { throw new Error("delivery down"); }}));
  assert.equal(reportPrompts(first.calls).length, 1);
  assert.equal(Object.keys(JSON.parse(files.get("/state/nudger-reports.json")).pending).length, 1);
  const second = runNudger(files, nudgerApi());
  assert.equal(reportPrompts(second.calls).length, 1);
  assert.equal(reportPrompts(runNudger(files, nudgerApi()).calls).length, 0);
});
test("dispatcher accepts only the structured completed JSON result", () => {
  const rejected = [
    "done",
    "```json\n" + COMPLETED_RESULT + "\n```",
    JSON.stringify({ status: "completed" }),
    JSON.stringify({ dispatcher: { status: "done" } }),
    JSON.stringify({ dispatcher: { status: "completed", blocked: [] } }),
    JSON.stringify([{ dispatcher: { status: "completed" } }]),
    JSON.stringify({ dispatcher: { status: "completed" }, other: true })
  ];
  assert.equal(recoveryCalls(runNudger(new Map(), nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT) })).calls).length, 0);
  for (const reply of rejected) {
    const result = runNudger(new Map(), nudgerApi({}, { messages: resultMessages(reply) }));
    assert.equal(recoveryCalls(result.calls).length, 1, reply);
    assert.match(recoveryCalls(result.calls)[0].payload.text, /Result validation error:/);
  }
});
test("dispatcher ignores the turn outcome when a valid result is present", () => {
  for (const outcome of ["succeeded", "failed", "interrupted"]) {
    const files = new Map();
    const result = runNudger(files, nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT, { outcome }), session: { outcome } }));
    assert.equal(recoveryCalls(result.calls).length, 0, outcome);
    assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "completed", outcome);
  }
});
test("dispatcher nudges every inactive session without a valid result", () => {
  for (const outcome of ["succeeded", "failed", "interrupted"]) {
    for (const reply of ["still working", "DISPATCH:COMPLETED", "DISPATCH:BLOCKED"]) {
      const messages = resultMessages(reply, { outcome });
      const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
      const result = runNudger(new Map(), nudgerApi(accept, { messages, session: { outcome } }));
      assert.equal(recoveryCalls(result.calls).length, 1, outcome + " / " + reply);
    }
  }
});
test("dispatcher accepts the structured blocked result and creates its own watcher", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(recoveryCalls(first.calls).length, 0);
  assert.deepEqual(reportPrompts(first.calls), []);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "blocked");
  assert.deepEqual(record.blockers, [BLOCKER]);
  assert.equal(record.blockedAtMs, 3);
  assert.equal(record.resultMessageId, "msg_answer");
  const creates = automationCreates(first.calls);
  assert.equal(creates.length, 1);
  const payload = creates[0].payload;
  assert.equal(payload.name, "block-watch-github");
  assert.equal(payload.sessionID, "ses_system", "the watcher runs in the system session, not in the blocked worktree");
  assert.deepEqual(payload.trigger, { type: "every", every: "10 minutes" });
  assert.equal(payload.expires, "in 7 days");
  assert.equal(payload.action.type, "code");
  assert.match(payload.action.code, /tools\["github"\]\.issue_read/);
  assert.match(payload.action.code, /blocker\.path/);
  assert.doesNotMatch(payload.action.code, /owner\/repo/, "the blocked items travel in the args, not in the code");
  assert.doesNotMatch(payload.action.code, /Blocked item\(s\) are now closed/);
  assert.doesNotMatch(payload.action.code, /DISPATCH:/);
  assert.doesNotMatch(payload.action.code, /"dispatcher"|"completed"|"blocked"/);
  assert.deepEqual(payload.action.args, {
    items: [{
      sessionID: DISPATCH_ID,
      blockedAt: 3,
      blockers: [{ path: "owner/repo", type: "issue", number: 123 }]
    }]
  });
});
test("dispatcher selects the watcher template by the MCP namespace prefix", () => {
  const reply = JSON.stringify({
    dispatcher: { status: "blocked", blocked: [{ mcp: "github-enterprise", path: "owner/repo", type: "issue", number: 123 }] }
  });
  const result = runNudger(new Map(), nudgerApi({}, { messages: resultMessages(reply) }));
  const creates = automationCreates(result.calls);
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.name, "block-watch-github-enterprise");
  assert.equal(creates[0].payload.sessionID, "ses_system");
  assert.match(creates[0].payload.action.code, /tools\["github-enterprise"\]\.issue_read/);
  assert.doesNotMatch(creates[0].payload.action.code, /tools\["github"\]\.issue_read/);
});
test("dispatcher uses the configured MCP server name and watch interval", () => {
  const reply = JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "mygh", path: "owner/repo", type: "issue", number: 123 }] } });
  const result = runNudger(new Map(), nudgerApi({}, { messages: resultMessages(reply) }), {
    POLLER_GITHUB_MCP_SERVER: "mygh",
    BLOCK_WATCH_INTERVAL: "30 minutes"
  });
  const creates = automationCreates(result.calls);
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payload.name, "block-watch-mygh");
  assert.deepEqual(creates[0].payload.trigger, { type: "every", every: "30 minutes" });
  assert.match(creates[0].payload.action.code, /tools\["mygh"\]\.issue_read/);
  assert.doesNotMatch(creates[0].payload.action.code, /tools\["github"\]/);
});
test("dispatcher keeps one central watcher for several blocked sessions", () => {
  const files = new Map();
  const otherID = "ses_github_owner_repo_issue_2_feedbeef";
  const otherEndpoint = "/api/session/" + otherID;
  const otherBlocked = JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "other/repo", type: "pull_request", number: 7 }] } });
  const base = nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) });
  const handler = (method, endpoint, payload) => {
    if (method === "get" && endpoint === "/api/session?limit=100") {
      return {
        data: [
          { id: "ses_system", location: { directory: "/srv" } },
          { id: DISPATCH_ID, title: "owner/repo#1: work", time: DISPATCH_TIME, outcome: "succeeded", location: { directory: "/srv/test" } },
          { id: otherID, title: "other/repo#2: work", time: DISPATCH_TIME, outcome: "succeeded", location: { directory: "/srv/test" } }
        ],
        cursor: { next: null }
      };
    }
    if (method === "get" && endpoint === otherEndpoint) return { data: { id: otherID, title: "other/repo#2: work", time: DISPATCH_TIME, outcome: "succeeded" } };
    if (method === "get" && endpoint === otherEndpoint + "/inbox") return { data: [] };
    if (method === "get" && endpoint === otherEndpoint + "/message?limit=100&order=desc") {
      return { data: resultMessages(otherBlocked), cursor: { next: null } };
    }
    return base(method, endpoint, payload);
  };
  const result = runNudger(files, handler);
  const creates = automationCreates(result.calls);
  assert.equal(creates.length, 1, "both blocked sessions share one GitHub watcher");
  const items = creates[0].payload.action.args.items;
  assert.deepEqual(items.map((item) => item.sessionID), [DISPATCH_ID, otherID].sort());
  assert.deepEqual(items.find((item) => item.sessionID === otherID), {
    sessionID: otherID,
    blockedAt: 3,
    blockers: [{ path: "other/repo", type: "pull_request", number: 7 }]
  });
});
test("dispatcher waits on an existing matching watcher while the blocked result is unchanged", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active" };
  const second = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] })
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.deepEqual(automationCreates(second.calls), []);
  assert.deepEqual(automationDeletes(second.calls), []);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "blocked");
});
test("dispatcher avoids duplicate watchers from active sessions", () => {
  const files = new Map();
  const messages = resultMessages(BLOCKED_RESULT);
  const result = runNudger(files, nudgerApi({
    "get /api/session/active": () => ({ data: { [DISPATCH_ID]: { type: "running" } } })
  }, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(automationCreates(result.calls), []);
  assert.equal(files.has("/state/nudger.json"), false);
});
test("dispatcher rejects invalid blocked results and reports the validation error", () => {
  const cases = [
    ["not json", /not valid JSON/],
    [JSON.stringify({ dispatcher: { status: "blocked" } }), /non-empty blocked list/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [] } }), /non-empty blocked list/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "owner/repo", type: "issue" }] } }), /number is required/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "other", path: "owner/repo", type: "issue", number: 1 }] } }), /not a configured MCP server/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "noslash", type: "issue", number: 1 }] } }), /path must be owner\/repo/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "owner/repo", type: "bad type", number: 1 }] } }), /type must be a non-empty token/],
    [JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "owner/repo", type: "issue", number: 0 }] } }), /number must be a positive integer/]
  ];
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  for (const [reply, pattern] of cases) {
    const result = runNudger(new Map(), nudgerApi(accept, { messages: resultMessages(reply) }));
    assert.equal(recoveryCalls(result.calls).length, 1, reply);
    assert.match(recoveryCalls(result.calls)[0].payload.text, pattern);
  }
});
test("the recovery prompt documents the JSON result contract in fenced blocks", () => {
  const result = runNudger(new Map(), nudgerApi());
  const text = recoveryCalls(result.calls)[0].payload.text;
  assert.match(text, /Current time:/);
  assert.match(text, /exactly two dispatcher results: completed or blocked/);
  assert.match(text, /No other outcomes, explanations or edge cases are checked/);
  assert.match(text, /nudged again with the validation error/);
  assert.doesNotMatch(text, /Otherwise explain/);
  assert.match(text, /Return only one JSON object with the root key "dispatcher" and nothing else/);
  assert.match(text, /```json/);
  assert.match(text, /"dispatcher": \{ "status": "completed" \}/);
  assert.match(text, /"status": "blocked"/);
  assert.match(text, /"mcp": "<configured MCP server>"/);
  assert.match(text, /"path": "<owner\/repo>"/);
  assert.match(text, /"type": "<item type from MCP>"/);
  assert.match(text, /"number": <positive integer>/);
  assert.match(text, /<possible second and more object with the same fields for another blocking item>/);
  assert.doesNotMatch(text, /"number": 0\b/);
  assert.match(text, /blocked is a non-empty array, one object per blocking item/);
  assert.doesNotMatch(text, /tools\.automation\.create/);
  assert.doesNotMatch(text, /question\/form|Waiting for a human|external action/);
  assert.match(text, /Result validation error: the final reply is not valid JSON/);
});
test("dispatcher deletes its watcher when the assignment completes", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active" };
  const deleted = [];
  const second = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    ["delete /api/experimental/automation/" + watcher.id]: () => { deleted.push(watcher.id); return {}; }
  }, { messages: resultMessages(COMPLETED_RESULT), session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.deepEqual(deleted, [watcher.id]);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "completed");
});
test("dispatcher replaces a mismatched or finished watcher", () => {
  for (const status of ["active", "done"]) {
    const files = new Map();
    const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
    const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_old", status, action: { type: "code", code: "old code" } };
    const deleted = [];
    const second = runNudger(files, nudgerApi({
      "get /api/experimental/automation": () => ({ data: [watcher] }),
      ["delete /api/experimental/automation/" + watcher.id]: () => { deleted.push(watcher.id); return {}; }
    }, { messages: resultMessages(BLOCKED_RESULT) }));
    assert.equal(recoveryCalls(second.calls).length, 0);
    assert.deepEqual(deleted, [watcher.id], status);
    assert.equal(automationCreates(second.calls).length, 1, status);
  }
});
test("dispatcher leaves a watcher alone while its session is active", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active" };
  const result = runNudger(files, nudgerApi({
    "get /api/session/active": () => ({ data: { [DISPATCH_ID]: { type: "running" } } }),
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    ["delete /api/experimental/automation/" + watcher.id]: () => { throw new Error("must not delete"); }
  }, { messages: resultMessages(COMPLETED_RESULT) }));
  assert.equal(automationDeletes(result.calls).length, 0);
  assert.equal(recoveryCalls(result.calls).length, 0);
});
test("dispatcher deletes watchers when the stale session is removed", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active" };
  const deleted = [];
  const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const result = runNudger(files, nudgerApi({
    "get /api/session": () => ({ data: [{ id: DISPATCH_ID, title: "owner/repo#1: work", time: { created: 1, updated: old } }] }),
    ["delete /api/session/" + DISPATCH_ID]: () => ({}),
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    ["delete /api/experimental/automation/" + watcher.id]: () => { deleted.push(watcher.id); return {}; }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.deepEqual(deleted, [watcher.id]);
  assert.equal(reportPrompts(result.calls).length, 0);
});
test("dispatcher ignores a blocked result that is superseded by a wake and new result", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "done" };
  const wake = {
    id: "msg_wake", type: "synthetic", text: "Blocked item(s) are now closed: github:owner/repo#issue/123",
    metadata: { source: "automation", automation: { id: "aut_watch", name: "block-watch-1", run: 1 } }, time: { created: 8 }
  };
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    { id: "msg_reply", type: "assistant", time: { created: 9, completed: 10 }, content: [{ type: "text", text: COMPLETED_RESULT }] },
    wake,
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const deleted = [];
  const result = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    ["delete /api/experimental/automation/" + watcher.id]: () => { deleted.push(watcher.id); return {}; }
  }, { messages, session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(deleted, [watcher.id]);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "completed");
});
test("dispatcher nudges when a wake produced no new assistant result", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const wake = {
    id: "msg_wake", type: "synthetic", text: "Blocked item(s) are now closed",
    metadata: { source: "automation", automation: { id: "aut_watch", name: "block-watch-1", run: 1 } }, time: { created: 8 }
  };
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    wake,
    { id: "msg_answer", type: "assistant", time: { created: 2, completed: 3 }, content: [{ type: "text", text: BLOCKED_RESULT }] },
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  const result = runNudger(files, nudgerApi(accept, { messages, session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  assert.match(recoveryCalls(result.calls)[0].payload.text, /no assistant reply after the unblock prompt/);
});
test("dispatcher updates a blocked result with a new blocker list and watcher", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const nextBlocked = JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "owner/repo", type: "pull_request", number: 9 }] } });
  const result = runNudger(files, nudgerApi({}, { messages: resultMessages(nextBlocked, { assistantId: "msg_answer2", completed: 7 }), session: { time: NEXT_TIME } }));
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "blocked");
  assert.deepEqual(record.blockers, [{ mcp: "github", path: "owner/repo", type: "pull_request", number: 9 }]);
  assert.equal(record.blockedAtMs, 7);
  assert.equal(record.resultMessageId, "msg_answer2");
  assert.equal(automationCreates(result.calls).length, 1);
});
test("dispatcher wakes a blocked session when its watcher reports the blocker closed", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active", state: { resolved: { [DISPATCH_ID]: 3 } } };
  const prompts = [];
  const deleted = [];
  const result = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    "delete /api/experimental/automation/aut_watch": () => { deleted.push("aut_watch"); return { data: {} }; },
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => { prompts.push(payload); return { data: { id: payload.id } }; }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /^Blocked item\(s\) are now closed: github:owner\/repo#issue\/123\. Re-read the task/);
  assert.doesNotMatch(prompts[0].text, /"completed"|"blocked"|dispatcher/i);
  assert.equal(prompts[0].metadata.blockWatch, true);
  assert.equal(prompts[0].resume, true);
  assert.match(prompts[0].id, /^msg_[0-9a-f]{26}$/);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].wakeMessageId, prompts[0].id);
  assert.equal(recoveryCalls(result.calls).length, 1, "only the wake prompt is delivered");
  assert.deepEqual(deleted, ["aut_watch"], "a woken record has nothing left to watch");
  assert.equal(automationCreates(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("dispatcher does not wake the same blocked record twice", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active", state: { resolved: { [DISPATCH_ID]: 3 } } };
  const accepted = { ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => ({ data: { id: payload.id } }) };
  const woke = runNudger(files, nudgerApi({
    ...accepted,
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    "delete /api/experimental/automation/aut_watch": () => ({ data: {} })
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(recoveryCalls(woke.calls).length, 1);
  const result = runNudger(files, nudgerApi({
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: () => { throw new Error("must not wake twice"); }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(recoveryCalls(result.calls).length, 0);
});
test("dispatcher retries a failed wake with the same durable prompt id", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active", state: { resolved: { [DISPATCH_ID]: 3 } } };
  const seen = [];
  const failed = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    "delete /api/experimental/automation/aut_watch": () => ({ data: {} }),
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => { seen.push(payload.id); throw new Error("wake delivery failed"); }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(reportPrompts(failed.calls).length, 1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].wakeMessageId, undefined);
  const ok = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    "delete /api/experimental/automation/aut_watch": () => ({ data: {} }),
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => { seen.push(payload.id); return { data: { id: payload.id } }; }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1], "the retry reuses the durable prompt id");
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].wakeMessageId, seen[1]);
  assert.equal(recoveryCalls(ok.calls).length, 1);
});
test("dispatcher defers the wake while the blocked session is active", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const watcher = { ...automationCreates(first.calls)[0].payload, id: "aut_watch", status: "active", state: { resolved: { [DISPATCH_ID]: 3 } } };
  const result = runNudger(files, nudgerApi({
    "get /api/session/active": () => ({ data: { [DISPATCH_ID]: { type: "running" } } }),
    "get /api/experimental/automation": () => ({ data: [watcher] }),
    "delete /api/experimental/automation/aut_watch": () => { throw new Error("must not delete"); },
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: () => { throw new Error("must not wake an active session"); }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(automationDeletes(result.calls), []);
  assert.deepEqual(automationCreates(result.calls), []);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].wakeMessageId, undefined);
});
test("dispatcher replaces a legacy per-session block watcher with the central one", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const legacy = {
    id: "aut_legacy", name: "block-watch-" + DISPATCH_ID, sessionID: DISPATCH_ID, status: "active",
    trigger: { type: "every", every: "10 minutes" }, expires: "in 7 days",
    action: { type: "code", code: "old" }
  };
  const deleted = [];
  const result = runNudger(files, nudgerApi({
    "get /api/experimental/automation": () => ({ data: [legacy] }),
    "delete /api/experimental/automation/aut_legacy": () => { deleted.push("aut_legacy"); return { data: {} }; }
  }, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.deepEqual(deleted, ["aut_legacy"]);
  assert.equal(automationCreates(result.calls).length, 1);
  assert.equal(automationCreates(result.calls)[0].payload.name, "block-watch-github");
  assert.equal(automationCreates(result.calls)[0].payload.sessionID, "ses_system");
});
test("dispatcher treats its own wake prompt as an unblock wake, not interactive input", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const wake = {
    id: "msg_wake", type: "user", text: "Blocked item(s) are now closed: github:owner/repo#issue/123",
    metadata: { blockWatch: true }, time: { created: 8 }
  };
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    { id: "msg_reply", type: "assistant", time: { created: 9, completed: 10 }, content: [{ type: "text", text: COMPLETED_RESULT }] },
    wake,
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const result = runNudger(files, nudgerApi({
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: () => { throw new Error("must not nudge"); }
  }, { messages, session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "completed");
});
test("dispatcher nudges when its own wake produced no new assistant result", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const wake = {
    id: "msg_wake", type: "user", text: "Blocked item(s) are now closed",
    metadata: { blockWatch: true }, time: { created: 8 }
  };
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    wake,
    { id: "msg_answer", type: "assistant", time: { created: 2, completed: 3 }, content: [{ type: "text", text: BLOCKED_RESULT }] },
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const accept = { ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => ({ data: { id: payload.id } }) };
  const result = runNudger(files, nudgerApi(accept, { messages, session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  assert.match(recoveryCalls(result.calls)[0].payload.text, /no assistant reply after the unblock prompt/);
});
test("dispatcher clears the wake marker when a new blocked result arrives", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const state = JSON.parse(files.get("/state/nudger.json"));
  state.sessions[DISPATCH_ID].wakeMessageId = "msg_wake";
  files.set("/state/nudger.json", JSON.stringify(state));
  const wake = {
    id: "msg_wake", type: "user", text: "Blocked item(s) are now closed: github:owner/repo#issue/123",
    metadata: { blockWatch: true }, time: { created: 8 }
  };
  const nextBlocked = JSON.stringify({ dispatcher: { status: "blocked", blocked: [{ mcp: "github", path: "owner/repo", type: "pull_request", number: 9 }] } });
  const messages = [
    { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 10 } },
    { id: "msg_reply", type: "assistant", time: { created: 9, completed: 10 }, content: [{ type: "text", text: nextBlocked }] },
    wake,
    { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true }, time: { created: 1 } }
  ];
  const result = runNudger(files, nudgerApi({}, { messages, session: { time: NEXT_TIME } }));
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "blocked");
  assert.equal(record.wakeMessageId, undefined);
  assert.deepEqual(record.blockers, [{ mcp: "github", path: "owner/repo", type: "pull_request", number: 9 }]);
  assert.equal(record.blockedAtMs, 10);
  const creates = automationCreates(result.calls);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].payload.action.args.items, [{
    sessionID: DISPATCH_ID,
    blockedAt: 10,
    blockers: [{ path: "owner/repo", type: "pull_request", number: 9 }]
  }]);
});
test("dispatcher persists exhaustion, reports once, and resets on a new task", () => {
  const files = new Map();
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  const env = { NUDGER_MAX_RECOVERY_PROMPTS: "2" };
  for (let i = 0; i < 2; i++) {
    const result = runNudger(files, nudgerApi(accept), env);
    assert.equal(recoveryCalls(result.calls).length, 1);
    assert.equal(reportPrompts(result.calls).length, 0);
  }
  const third = runNudger(files, nudgerApi(accept), env);
  assert.equal(recoveryCalls(third.calls).length, 0);
  assert.equal(reportPrompts(third.calls).length, 1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "exhausted");
  const fourth = runNudger(files, nudgerApi(accept), env);
  assert.equal(recoveryCalls(fourth.calls).length, 0);
  assert.equal(reportPrompts(fourth.calls).length, 0);
  const messages = resultMessages("still working", {});
  messages[2] = { id: "msg_new", type: "user", text: "new task", metadata: { dispatch: true }, time: { created: 4 } };
  const nextSession = { time: { created: 1, busy: 2, idle: 3, updated: 4 } };
  assert.equal(recoveryCalls(runNudger(files, nudgerApi(accept, { messages, session: nextSession }), env).calls).length, 1);
});
test("dispatcher skips a completed session whose revision is unchanged", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT) }));
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "completed");
  assert.equal(record.observedUpdated, 3);
  const again = runNudger(files, nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT) }));
  assert.equal(
    again.calls.some((call) => call.endpoint.indexOf(DISPATCH_ENDPOINT) === 0),
    false,
    "a session whose revision did not change is not read",
  );
});
test("dispatcher rereads a completed session after new activity", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT) }));
  const fresh = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 5 }, content: [{ type: "text", text: "still working" }] },
    { type: "user", id: "msg_new", text: "new task", metadata: { dispatch: true } }
  ];
  const accept = { ["post " + DISPATCH_ENDPOINT + "/prompt"]: (payload) => ({ data: { id: payload.id } }) };
  const result = runNudger(files, nudgerApi(accept, {
    messages: fresh,
    session: { time: { created: 1, busy: 2, idle: 3, updated: 4 } }
  }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.taskId, "msg_new");
  assert.equal(record.status, "tracking");
});
test("dispatcher skips a blocked session whose revision is unchanged", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "blocked");
  assert.equal(record.observedUpdated, 3);
  const again = runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(
    again.calls.some((call) => call.endpoint.indexOf(DISPATCH_ENDPOINT) === 0),
    false,
    "a blocked session whose revision did not change is not read",
  );
});
test("dispatcher rereads a blocked session after new activity", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  const result = runNudger(files, nudgerApi({}, {
    messages: resultMessages(COMPLETED_RESULT, { assistantId: "msg_answer2", completed: 10 }),
    session: { time: NEXT_TIME }
  }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "completed");
});
test("dispatcher asks for active sessions once before acting and once before applying a result", () => {
  const result = runNudger(new Map(), nudgerApi({}, { messages: resultMessages(COMPLETED_RESULT) }));
  const activeCalls = result.calls.filter((call) => call.endpoint === "/api/session/active").length;
  assert.equal(activeCalls, 4);
});
test("dispatcher zero limit and invalid limit", () => {
  const zero = runNudger(new Map(), nudgerApi(), { NUDGER_MAX_RECOVERY_PROMPTS: "0" });
  assert.equal(recoveryCalls(zero.calls).length, 0);
  assert.equal(reportPrompts(zero.calls).length, 1);
  const invalid = runNudger(new Map(), nudgerApi(), { NUDGER_MAX_RECOVERY_PROMPTS: "-1" });
  assert.match(reportPrompts(invalid.calls)[0].payload.text, /invalid NUDGER_MAX_RECOVERY_PROMPTS/);
});
test("dispatcher reports corrupt ledger", () => {
  const result = runNudger(new Map([["/state/nudger.json", "not json"]]), nudgerApi());
  assert.match(reportPrompts(result.calls)[0].payload.text, /ledger corrupt/);
});
test("dispatcher migrates legacy blocked-by ledger records back to tracking", () => {
  const files = new Map([["/state/nudger.json", JSON.stringify({ sessions: { [DISPATCH_ID]: {
    taskId: "msg_task", recoveryPrompts: 0, status: "blocked", nativeWake: null, blockers: ["owner/repo#1"]
  } } })]]);
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  const result = runNudger(files, nudgerApi(accept));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "tracking");
  assert.equal(record.blockers, undefined);
});
test("dispatcher migrates a blocked record with an empty blocker list back to tracking", () => {
  const files = new Map([["/state/nudger.json", JSON.stringify({ sessions: { [DISPATCH_ID]: {
    taskId: "msg_task", recoveryPrompts: 0, status: "blocked", nativeWake: null, blockers: []
  } } })]]);
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  const result = runNudger(files, nudgerApi(accept));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.status, "tracking");
  assert.equal(record.blockers, undefined);
});
test("dispatcher wakes existing inbox input before sending a new prompt", () => {
  const files = new Map();
  const handler = nudgerApi({
    ["get " + DISPATCH_ENDPOINT + "/inbox"]: () => ({ data: [{ id: "msg_pending", type: "user", payload: { text: "new task", metadata: { dispatch: true } } }] }),
    ["patch " + DISPATCH_ENDPOINT + "/inbox/msg_pending"]: p => { assert.equal(p.delivery, "steer"); }
  });
  const first = runNudger(files, handler);
  assert.equal(first.calls.filter(c => c.method === "patch").length, 1);
  assert.equal(recoveryCalls(first.calls).length, 0);
  const second = runNudger(files, handler);
  assert.equal(second.calls.filter(c => c.method === "patch").length, 0);
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.equal(reportPrompts(second.calls).length, 1);
});
test("dispatcher reconciles an accepted recovery prompt after crash without a duplicate", () => {
  const files = new Map();
  const first = runNudger(files, nudgerApi());
  const id = recoveryCalls(first.calls)[0].payload.id;
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "not done" }] },
    { type: "user", id, metadata: { nudgerRecovery: true } },
    { type: "user", id: "msg_task", metadata: { dispatch: true } }
  ];
  const second = runNudger(files, nudgerApi({}, { messages }), { NUDGER_MAX_RECOVERY_PROMPTS: "1" });
  assert.equal(recoveryCalls(second.calls).length, 0);
  assert.equal(reportPrompts(second.calls).length, 1);
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].recoveryPrompts, 1);
});
test("dispatcher does not act on a session that became active during inspection", () => {
  let reads = 0;
  const result = runNudger(new Map(), nudgerApi({
    "get /api/session/active": () => ({ data: ++reads === 1 ? {} : { [DISPATCH_ID]: true } })
  }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.equal(reportPrompts(result.calls).length, 0);
});
test("dispatcher rejects a stale result preceding a newer recovery prompt", () => {
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "user", id: "msg_recovery", metadata: { nudgerRecovery: true } },
    { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: COMPLETED_RESULT }] },
    { type: "user", id: "msg_task", text: "task", metadata: { dispatch: true } }
  ];
  const result = runNudger(new Map(), nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 1);
});
test("dispatcher stops reading message pages at the newest task", () => {
  const result = runNudger(new Map(), nudgerApi({
    ["get " + DISPATCH_ENDPOINT + "/message?limit=100&order=desc"]: () => ({
      data: [
        { id: "msg_idle", type: "idle", outcome: "succeeded" },
        { id: "msg_answer", type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "still working" }] },
        { id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true } }
      ],
      cursor: { next: "page-2" }
    }),
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })
  }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  assert.equal(reportPrompts(result.calls).length, 0);
});
test("dispatcher reads further pages while only recovery prompts are newer than the task", () => {
  const seen = [];
  const result = runNudger(new Map(), nudgerApi({
    ["get " + DISPATCH_ENDPOINT + "/message?limit=100&order=desc"]: () => ({
      data: [{ id: "msg_recovery", type: "user", metadata: { nudgerRecovery: true } }],
      cursor: { next: "page-2" }
    }),
    ["get " + DISPATCH_ENDPOINT + "/message?cursor=page-2"]: () => {
      seen.push("page-2");
      return { data: [{ id: "msg_task", type: "user", text: "do work", metadata: { dispatch: true } }], cursor: { next: null } };
    },
    ["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })
  }));
  assert.deepEqual(seen, ["page-2"]);
  assert.equal(recoveryCalls(result.calls).length, 1);
});
test("dispatcher ignores direct interactive messages newer than the dispatched task", () => {
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 6 }, content: [{ type: "text", text: "I need the poller path and dmesg output." }] },
    { type: "user", id: "msg_chat", text: "Without my poller switching does not work.", metadata: { agent: "build", model: { providerID: "p", modelID: "m" } } },
    { type: "user", id: "msg_task", text: "do work", metadata: { dispatch: true } }
  ];
  const result = runNudger(new Map(), nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("dispatcher ignores a worker session driven only by direct chat", () => {
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 2 }, content: [{ type: "text", text: "answer" }] },
    { type: "user", id: "msg_chat", text: "just a question" }
  ];
  const result = runNudger(new Map(), nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 0);
  assert.deepEqual(reportPrompts(result.calls), []);
});
test("dispatcher still recognizes a legacy dispatch task by its execution contract", () => {
  const messages = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "still working" }] },
    { type: "user", id: "msg_task", text: "fix it\n\nExecution contract:\n- old wording" }
  ];
  const result = runNudger(new Map(), nudgerApi({}, { messages }));
  assert.equal(recoveryCalls(result.calls).length, 1);
});
test("dispatcher resets a blocked assignment when a new task arrives", () => {
  const files = new Map();
  runNudger(files, nudgerApi({}, { messages: resultMessages(BLOCKED_RESULT) }));
  assert.equal(JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID].status, "blocked");
  const fresh = [
    { type: "idle", outcome: "succeeded" },
    { type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "still working" }] },
    { type: "user", id: "msg_new", text: "new task", metadata: { dispatch: true } }
  ];
  const accept = {["post " + DISPATCH_ENDPOINT + "/prompt"]: p => ({ data: { id: p.id } })};
  const result = runNudger(files, nudgerApi(accept, { messages: fresh, session: { time: NEXT_TIME } }));
  assert.equal(recoveryCalls(result.calls).length, 1);
  const record = JSON.parse(files.get("/state/nudger.json")).sessions[DISPATCH_ID];
  assert.equal(record.taskId, "msg_new");
  assert.equal(record.status, "tracking");
  assert.equal(record.recoveryPrompts, 1);
});

// ---- block watcher template -------------------------------------------------

function blockWatchTemplate() {
  const rendered = render(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), { ...DISPATCHER_ENV });
  const match = /const BLOCK_WATCH_CODE = ("(?:[^"\\]|\\.)*");/.exec(rendered);
  assert.ok(match, "the dispatcher embeds the block-watch template");
  return JSON.parse(match[1]);
}
function wakeTemplate() {
  const rendered = render(shellScript("dispatcher.automation.json", "DISPATCHER_EOF"), { ...DISPATCHER_ENV });
  const match = /const WAKE_PROMPT = ("(?:[^"\\]|\\.)*");/.exec(rendered);
  assert.ok(match, "the dispatcher embeds the wake prompt template");
  return JSON.parse(match[1]);
}
function watcherCode(mcp = "github") {
  return blockWatchTemplate().replace("__MCP__", JSON.stringify(mcp));
}
function runBlockWatch(code, tools, state, args) {
  const fn = new Function("tools", "state", "args", "return (async () => {\n" + code + "\n})();");
  return fn(tools, state, args);
}
function githubIssueTool(responder) {
  return { github: { issue_read: async (args) => responder(args) } };
}
const BLOCKED_AT = Date.parse("2026-01-01T00:00:00Z");
function watchItem(sessionID, blockers, blockedAt = BLOCKED_AT) {
  return { sessionID, blockedAt, blockers };
}
test("block watcher reports a resolved session when every blocker closed after the block", async () => {
  const calls = [];
  const tools = githubIssueTool((args) => {
    calls.push(args);
    return { issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } };
  });
  const result = await runBlockWatch(watcherCode(), tools, null, {
    items: [watchItem("ses_a", [{ path: "owner/repo", type: "issue", number: 123 }])]
  });
  assert.deepEqual(calls, [{ owner: "owner", repo: "repo", issue_number: 123, method: "get" }]);
  assert.deepEqual(result, { state: { resolved: { ses_a: BLOCKED_AT } } });
  assert.equal(result.done, undefined);
  assert.equal(result.send, undefined, "the watcher never sends a prompt itself");
});
test("block watcher waits while a blocker is still open", async () => {
  const result = await runBlockWatch(watcherCode(),
    githubIssueTool(() => ({ issue: { state: "open" } })), null, {
      items: [watchItem("ses_a", [{ path: "owner/repo", type: "issue", number: 123 }])]
    });
  assert.deepEqual(result, { state: { resolved: {} } });
});
test("block watcher ignores a closure that predates the block", async () => {
  const result = await runBlockWatch(watcherCode(),
    githubIssueTool(() => ({ issue: { state: "closed", closed_at: "1999-12-31T00:00:00Z" } })), null, {
      items: [watchItem("ses_a", [{ path: "owner/repo", type: "issue", number: 123 }])]
    });
  assert.deepEqual(result, { state: { resolved: {} } });
});
test("block watcher requires every blocker and tolerates one already closed", async () => {
  const blockers = [
    { path: "a/b", type: "issue", number: 1 },
    { path: "c/d", type: "issue", number: 2 }
  ];
  const after = { issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } };
  const before = { issue: { state: "closed", closed_at: "1999-12-31T00:00:00Z" } };
  const open = { issue: { state: "open" } };
  let responses = [after, open];
  let result = await runBlockWatch(watcherCode(), githubIssueTool(() => responses.shift()), null, {
    items: [watchItem("ses_a", blockers)]
  });
  assert.deepEqual(result, { state: { resolved: {} } }, "one open blocker keeps the session unresolved");
  responses = [before, after];
  result = await runBlockWatch(watcherCode(), githubIssueTool(() => responses.shift()), null, {
    items: [watchItem("ses_a", blockers)]
  });
  assert.deepEqual(result, { state: { resolved: { ses_a: BLOCKED_AT } } });
});
test("block watcher checks several blocked sessions independently", async () => {
  const calls = [];
  const tools = githubIssueTool((args) => {
    calls.push(args);
    return args.issue_number === 1
      ? { issue: { state: "open" } }
      : { issue: { state: "closed", closed_at: "2026-12-27T12:00:00Z" } };
  });
  const result = await runBlockWatch(watcherCode(), tools, null, {
    items: [
      watchItem("ses_a", [{ path: "a/b", type: "issue", number: 1 }]),
      watchItem("ses_b", [{ path: "c/d", type: "issue", number: 2 }])
    ]
  });
  assert.deepEqual(result, { state: { resolved: { ses_b: BLOCKED_AT } } });
  assert.equal(calls.length, 2);
});
test("block watcher keeps an already resolved session without reading it again", async () => {
  const tools = { github: { issue_read: async () => { throw new Error("must not be called"); } } };
  const state = { resolved: { ses_a: BLOCKED_AT } };
  const result = await runBlockWatch(watcherCode(), tools, state, {
    items: [watchItem("ses_a", [{ path: "owner/repo", type: "issue", number: 123 }])]
  });
  assert.deepEqual(result, { state: { resolved: { ses_a: BLOCKED_AT } } });
});
test("the built watcher template rejects unreplaced placeholders", () => {
  const raw = blockWatchTemplate();
  assert.ok(raw.includes("__MCP__"));
  assert.doesNotMatch(raw, /__ITEMS__|__BLOCKED_AT__|__WAKE_TEMPLATE__/);
  assert.match(wakeTemplate(), /\{refs\}/);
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

test("poller backs off on a rate limit without reporting a failure", async () => {
  let calls = 0;
  const tools = pollerTools({
    github: Object.assign(pollerTools().github, {
      list_notifications: async () => {
        calls += 1;
        return { content: [{ type: "text", text: "Error: 429 Too Many Requests" }], isError: true };
      }
    })
  });

  const first = await runPoller(tools, null);
  assert.equal(first.result.send, undefined, "a rate limit is not reported as a failure");
  assert.equal(first.result.state.rateLimit.attempts, 1);
  assert.match(first.result.state.rateLimit.lastError, /429/);
  assert.equal(calls, 1);

  const second = await runPoller(tools, first.result.state);
  assert.equal(second.result.send, undefined);
  assert.equal(second.result.state.rateLimit.attempts, 1);
  assert.equal(calls, 1, "a backed-off poller makes no repeated MCP call");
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
