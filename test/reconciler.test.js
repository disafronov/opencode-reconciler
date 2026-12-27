// Regression tests for the reconciler's system session convergence.
//
// The reconciler is a standalone script: `--once` runs exactly one pass and
// talks plain HTTP to the OpenCode API. Each test starts it as a child process
// against a local mock server and asserts on the requests it makes, so the
// tests cover the real configuration defaults and the real API calls without
// needing an OpenCode runtime.
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const RECONCILER = path.join(__dirname, "..", "reconciler.js");
const DEFAULT_TITLE = "System (DO NOT TOUCH)";
const DEFAULT_DIRECTORY = "/home/node/opencode-automations";
const { OPENCODE_PASSWORD, BOT_LOGIN, BOT_EMAIL, MAINTAINER_LOGIN } = require("./identity.js");

// A session that already matches the built-in desired state.
function convergedSession(overrides) {
  return Object.assign(
    {
      id: "ses_system",
      title: DEFAULT_TITLE,
      agent: "build",
      model: { id: "model", providerID: "provider" },
      location: { directory: DEFAULT_DIRECTORY }
    },
    overrides
  );
}

// Runs one reconciler pass against a mock OpenCode API.
// `respond(request)` returns {status, body} for a recorded request of the
// shape {method, path, body}; the resolved value lists the requests in order.
// `argv(directory)` builds the child's arguments; by default the payload
// directory is passed through DISPATCH_DIR only.
function run(respond, env, files = {}, argv = () => ["--once"]) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const request = { method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null };
        requests.push(request);
        const reply = respond(request) || {};
        res.writeHead(reply.status || 200, {
          "content-type": "application/json",
          // No keep-alive: the child process must exit as soon as the pass ends.
          connection: "close"
        });
        res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const dispatchDir = fs.mkdtempSync(path.join(os.tmpdir(), "reconciler-test-"));
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dispatchDir, name), content);
      // An explicit environment: inherited values must not leak into a test.
      const childEnv = Object.assign(
        {
          PATH: process.env.PATH,
          OPENCODE_SERVER: "http://127.0.0.1:" + server.address().port,
          OPENCODE_PASSWORD,
          BOT_LOGIN,
          BOT_EMAIL,
          MAINTAINER_LOGIN,
          DISPATCH_DIR: dispatchDir
        },
        env
      );
      const child = spawn(process.execPath, [RECONCILER, ...argv(dispatchDir)], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("exit", (code) => {
        server.close();
        fs.rmSync(dispatchDir, { recursive: true, force: true });
        resolve({ code, output, requests });
      });
    });
  });
}

test("the payload directory is taken from the positional argument", async () => {
  // The Docker CMD passes /srv: the argument wins over the environment.
  const { requests } = await run(
    (request) => {
      if (request.method === "GET" && request.path === "/api/session/ses_system") {
        return { body: { data: convergedSession() } };
      }
      if (request.method === "GET" && request.path === "/api/model/default") {
        return { body: { data: convergedSession().model } };
      }
      if (request.method === "GET" && request.path === "/api/experimental/automation") {
        return { body: { data: [] } };
      }
      return { status: 204 };
    },
    { DISPATCH_DIR: "/nonexistent" },
    { "dispatcher.automation.json": fs.readFileSync(path.join(__dirname, "../dist/dispatcher.automation.json")) },
    (directory) => [directory, "--once"]
  );
  const create = requests.find((request) => request.method === "POST" && request.path === "/api/experimental/automation");
  assert.ok(create, "the automation is read from the argument directory, not the environment");
});

test("creates the system session with the built-in defaults", async () => {
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { status: 404, body: { error: "not found" } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: { id: "model", providerID: "provider" } } };
    }
    return { body: { data: {} } };
  });

  const create = requests.find((request) => request.method === "POST" && request.path === "/api/session");
  assert.ok(create, "the session is created");
  assert.equal(create.body.id, "ses_system");
  assert.equal(create.body.title, DEFAULT_TITLE);
  assert.equal(create.body.agent, "build");
  assert.deepEqual(create.body.location, { directory: DEFAULT_DIRECTORY });
});

test("the four system session overrides replace the defaults", async () => {
  const { requests } = await run(
    (request) => {
      if (request.method === "GET" && request.path === "/api/session/ses_custom") {
        return { status: 404, body: { error: "not found" } };
      }
      if (request.method === "GET" && request.path === "/api/model/default") {
        return { body: { data: { id: "model", providerID: "provider" } } };
      }
      return { body: { data: {} } };
    },
    {
      SYSTEM_SESSION_ID: "ses_custom",
      SYSTEM_SESSION_TITLE: "Custom Session",
      SYSTEM_SESSION_AGENT: "plan",
      SYSTEM_SESSION_DIRECTORY: "/srv/custom"
    }
  );

  const create = requests.find((request) => request.method === "POST" && request.path === "/api/session");
  assert.ok(create, "the session is created");
  assert.equal(create.body.id, "ses_custom");
  assert.equal(create.body.title, "Custom Session");
  assert.equal(create.body.agent, "plan");
  assert.deepEqual(create.body.location, { directory: "/srv/custom" });
});

test("legacy dispatcher overrides are ignored", async () => {
  const { requests } = await run(
    (request) => {
      if (request.method === "GET" && request.path === "/api/session/ses_system") {
        return { status: 404, body: { error: "not found" } };
      }
      if (request.method === "GET" && request.path === "/api/model/default") {
        return { body: { data: { id: "model", providerID: "provider" } } };
      }
      return { body: { data: {} } };
    },
    {
      DISPATCHER_SESSION_ID: "ses_legacy",
      DISPATCHER_SESSION_TITLE: "Legacy",
      DISPATCHER_AGENT: "plan",
      DISPATCHER_DIRECTORY: "/legacy"
    }
  );

  const create = requests.find((request) => request.method === "POST" && request.path === "/api/session");
  assert.ok(create, "the session is created");
  assert.equal(create.body.id, "ses_system");
  assert.equal(create.body.title, DEFAULT_TITLE);
  assert.equal(create.body.agent, "build");
  assert.deepEqual(create.body.location, { directory: DEFAULT_DIRECTORY });
});

test("converges the title of an existing session", async () => {
  const session = convergedSession({ title: "System Session (DO NOT TOUCH)" });
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    if (request.method === "PATCH" && request.path === "/api/session/ses_system") {
      return { status: 204 };
    }
    return { status: 500, body: { error: "unexpected request" } };
  });

  const writes = requests.filter((request) => request.method !== "GET");
  assert.deepEqual(
    writes.map((request) => [request.method, request.path]),
    [["PATCH", "/api/session/ses_system"]]
  );
  assert.deepEqual(writes[0].body, { title: DEFAULT_TITLE });
});

test("makes no writes when the session is already converged", async () => {
  const session = convergedSession();
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    return { status: 500, body: { error: "unexpected request" } };
  });

  const writes = requests.filter((request) => request.method !== "GET");
  assert.deepEqual(writes, []);
});

const automationPath = "/api/experimental/automation";

test("moves an existing system session to the automation location", async () => {
  const session = convergedSession({ location: { directory: "/srv" } });
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    if (request.method === "POST" && request.path === "/api/session/ses_system/move") {
      return { status: 204 };
    }
    return { status: 500, body: { error: "unexpected request" } };
  });

  const move = requests.find((request) => request.method === "POST" && request.path === "/api/session/ses_system/move");
  assert.ok(move, "the session is moved");
  assert.deepEqual(move.body, { directory: DEFAULT_DIRECTORY, delivery: "steer" });
});

const plainDispatcher = {
  name: "dispatcher",
  trigger: { type: "every", every: "1 minute" },
  action: { type: "shell", command: "echo dispatcher" }
};
const plainDispatcherFiles = { "dispatcher.automation.json": JSON.stringify(plainDispatcher) };

function anchoredAutomation(directory, overrides) {
  return Object.assign(
    {
      id: "aut_old",
      name: plainDispatcher.name,
      sessionID: "ses_system",
      directory,
      trigger: plainDispatcher.trigger,
      action: plainDispatcher.action,
      status: "active"
    },
    overrides
  );
}

test("replaces an anchored automation whose directory differs from the session", async () => {
  const session = convergedSession();
  const entry = anchoredAutomation("/srv", { state: { seen: { item: "stamp" } } });
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    if (request.method === "GET" && request.path === automationPath) {
      return { body: { data: [entry] } };
    }
    if (request.method === "POST" && request.path === automationPath) {
      return { body: { data: { ...request.body, id: "aut_new" } } };
    }
    if (request.method === "DELETE" && request.path === automationPath + "/" + entry.id) {
      return { status: 204 };
    }
    return { status: 500, body: { error: "unexpected request" } };
  }, {}, plainDispatcherFiles);

  const creates = requests.filter((request) => request.method === "POST" && request.path === automationPath);
  assert.equal(creates.length, 1, "the automation is recreated");
  assert.equal(creates[0].body.sessionID, "ses_system");
  assert.deepEqual(creates[0].body.action.args, { seen: { item: "stamp" } }, "the live state is carried over");
  assert.deepEqual(
    requests.filter((request) => request.method === "DELETE").map((request) => request.path),
    [automationPath + "/" + entry.id]
  );
});

test("replaces an anchored automation only after the session move lands", async () => {
  const session = convergedSession({ location: { directory: "/srv" } });
  const entry = anchoredAutomation("/srv");
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    if (request.method === "POST" && request.path === "/api/session/ses_system/move") {
      return { status: 204 };
    }
    if (request.method === "GET" && request.path === automationPath) {
      return { body: { data: [entry] } };
    }
    return { status: 500, body: { error: "unexpected request" } };
  }, {}, plainDispatcherFiles);

  assert.ok(requests.some((request) => request.method === "POST" && request.path === "/api/session/ses_system/move"));
  assert.deepEqual(
    requests.filter((request) => request.method !== "GET").map((request) => request.path),
    ["/api/session/ses_system/move"],
    "no automation is replaced while the session is still in the old project"
  );
});

test("leaves an anchored automation alone when its directory matches the session", async () => {
  const session = convergedSession();
  const entry = anchoredAutomation(DEFAULT_DIRECTORY);
  const { requests } = await run((request) => {
    if (request.method === "GET" && request.path === "/api/session/ses_system") {
      return { body: { data: session } };
    }
    if (request.method === "GET" && request.path === "/api/model/default") {
      return { body: { data: session.model } };
    }
    if (request.method === "GET" && request.path === automationPath) {
      return { body: { data: [entry] } };
    }
    return { status: 500, body: { error: "unexpected request" } };
  }, {}, plainDispatcherFiles);

  assert.deepEqual(requests.filter((request) => request.method !== "GET"), []);
});

const legacy = {
  name: "nudger", id: "legacy", sessionID: "ses_system",
  action: { type: "shell", command: "node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode, from a git\nNUDGER_EOF" }
};
const upgradeFiles = {
  "dispatcher.automation.json": fs.readFileSync(path.join(__dirname, "../dist/dispatcher.automation.json")),
  // A stale artifact must not re-register the retired job.
  "nudger.automation.json": JSON.stringify(legacy)
};

for (const mode of ["rejected", "paused", "active"]) {
  test("legacy retirement with " + mode + " replacement Dispatcher", async () => {
    const session = convergedSession();
    const legacyRunner = {
      name: "runner", id: "legacy-runner", sessionID: "ses_system",
      action: { type: "shell", command: "node <<'RUNNER_EOF'\n// This automation is reconciled from outside OpenCode, from a git\nRUNNER_EOF" }
    };
    const entries = [
      legacy,
      legacyRunner,
      { ...legacy, id: "foreign", sessionID: "ses_other" },
      { ...legacy, id: "custom", action: { type: "shell", command: "echo unrelated" } }
    ];
    const { requests } = await run(request => {
      if (request.path === "/api/session/ses_system") return { body: { data: session } };
      if (request.path === "/api/model/default") return { body: { data: session.model } };
      if (request.path === automationPath && request.method === "GET") return { body: { data: entries } };
      if (request.path === automationPath && request.method === "POST") {
        if (mode === "rejected") return { status: 403 };
        entries.push({ ...request.body, id: "new", status: mode });
        return { body: { data: entries.at(-1) } };
      }
      return { status: 204 };
    }, {}, upgradeFiles);
    assert.deepEqual(requests.filter(r => r.method === "POST").map(r => r.body.name), ["dispatcher"]);
    assert.deepEqual(requests.filter(r => r.method === "DELETE").map(r => r.path),
      mode === "active" ? [automationPath + "/legacy", automationPath + "/legacy-runner"] : []);
  });
}
