#!/usr/bin/env node
// reconciler.js - Keep the integration dispatch state alive.
//
// Desired state:
//   - one system session with a fixed id;
//   - one automation per poller payload (*.automation.json in DISPATCH_DIR),
//     anchored to that session.
//
// Every pass is idempotent: it creates what is missing, deletes duplicates,
// replaces an automation whose code or session changed (carrying the live
// state over as the bootstrap seed) and resumes a paused one. It never edits
// an existing session's content, only converges its title, agent, model and
// directory, and it never crashes on a missing server: the caller retries on
// the next interval.
//
// It talks plain HTTP to the OpenCode API (Basic auth with OPENCODE_PASSWORD),
// so the container needs no OpenCode runtime - only node.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SERVER = process.env.OPENCODE_SERVER || "http://127.0.0.1:4096";
// Any user name works with Basic auth; the password is the server password.
const AUTH = "Basic " + Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64");
// The automation payloads live in the first positional argument (the Docker
// CMD passes /srv), then DISPATCH_DIR, then next to the reconciler itself.
const ARG_DIRECTORY = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const DISPATCH_DIR = ARG_DIRECTORY || process.env.DISPATCH_DIR || __dirname;
// The system session is the automation execution context. Every value has a
// self-contained default here; the reconciler env file may override any of
// them, and none of them is required.
const SYSTEM_SESSION_ID = process.env.SYSTEM_SESSION_ID || "ses_system";
const SYSTEM_SESSION_TITLE = process.env.SYSTEM_SESSION_TITLE || "System (DO NOT TOUCH)";
// The pipeline is carried by the prompt, not by the agent, but the desired
// state pins the agent so the session is predictable.
const SYSTEM_SESSION_AGENT = process.env.SYSTEM_SESSION_AGENT || "build";
// The dedicated automation location is outside the workspace: the workspace
// project config lets project sessions unload when idle, while this location
// stays loaded for the automations. It must exist on the OpenCode server.
const SYSTEM_SESSION_DIRECTORY = process.env.SYSTEM_SESSION_DIRECTORY || "/home/node/opencode-automations";
const DRY_RUN = process.argv.includes("--dry-run");
// Parameters the payload templates require without a default: the reconciler
// refuses to start without them, like the other services refuse to start
// without their required configuration.
const MANDATORY = ["OPENCODE_PASSWORD", "BOT_LOGIN", "BOT_EMAIL", "MAINTAINER_LOGIN"];

function log(message) {
  console.log(new Date().toISOString() + " " + message);
}

// One OpenCode HTTP API call.
async function api(method, path, payload) {
  if (DRY_RUN && method !== "get") {
    log("dry-run: " + method + " " + path + (payload === undefined ? "" : " " + JSON.stringify(payload).slice(0, 160)));
    return null;
  }
  const headers = { authorization: AUTH };
  if (payload !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(SERVER + path, {
    method: method.toUpperCase(),
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error("HTTP " + response.status + " " + response.statusText + (text ? ": " + text.slice(0, 200) : ""));
  }
  return text ? JSON.parse(text) : null;
}

// Deployment parameters are written as {{NAME:default}} in the payload
// templates; the container environment may override them. An unknown name is
// an error, never an empty string.
function render(value) {
  if (typeof value === "string") {
    return value.replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) => {
      const fromEnv = process.env[name];
      if (fromEnv !== undefined && fromEnv !== "") {
        if (name === "POLLER_GITHUB_MCP_SERVER" && !/^[A-Za-z0-9_.-]+$/.test(fromEnv)) {
          throw new Error(name + " must be an MCP server name containing only letters, digits, dots, underscores or hyphens");
        }
        if (["POLLER_SEARCH_ON_EMPTY_NOTIFICATIONS", "POLLER_IGNORE_SEMANTIC_RELEASE_COMMENTS"].includes(name) && !/^[01]$/.test(fromEnv)) {
          throw new Error(name + " must be 0 or 1");
        }
        if (["POLLER_NOTIFICATION_PAGE_SIZE", "POLLER_MAX_NOTIFICATION_PAGES"].includes(name)) {
          if (!/^[1-9][0-9]*$/.test(fromEnv) || !Number.isSafeInteger(Number(fromEnv))) {
            throw new Error(name + " must be a positive safe integer");
          }
        }
        // The runtime hard-caps a code action at 30 seconds: a soft budget at
        // or near that cap would defeat its purpose.
        if (name === "POLLER_RUN_BUDGET_MS") {
          if (!/^[1-9][0-9]*$/.test(fromEnv) || Number(fromEnv) > 25000) {
            throw new Error(name + " must be an integer between 1 and 25000");
          }
        }
        return fromEnv;
      }
      if (fallback !== undefined) return fallback;
      throw new Error("unknown parameter " + name);
    });
  }
  if (Array.isArray(value)) return value.map(render);
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = render(value[key]);
    return value;
  }
  return value;
}

function isNotFound(err) {
  const text = String(err && err.message ? err.message : err);
  return text.indexOf("404") !== -1 || text.indexOf("NotFound") !== -1;
}

async function defaultModel() {
  try {
    const res = await api("get", "/api/model/default");
    const data = res && res.data;
    return data ? { id: data.id || data.modelID, providerID: data.providerID } : null;
  } catch (err) {
    console.error("default model lookup failed: " + (err.message || err));
    return null;
  }
}

// The system session is the anchor every poller automation sends to. It is
// also the operations console: it receives errors and investigates them, so it
// runs on the deployment default model - one model knob, resolved from config.
// Returns the directory the session is currently in (a requested move may
// still be waiting for its safe boundary), or undefined when it is unknown.
async function ensureSession() {
  try {
    const res = await api("get", "/api/session/" + SYSTEM_SESSION_ID);
    const session = res && res.data;
    if (session && session.id === SYSTEM_SESSION_ID) {
      // Converge the identity: the config is the single knob.
      let ok = true;
      // The title is mutable through the session update endpoint; it is the
      // marker that tells an operator not to touch the context.
      if (session.title !== SYSTEM_SESSION_TITLE) {
        log("session title differs; setting " + JSON.stringify(SYSTEM_SESSION_TITLE));
        await api("patch", "/api/session/" + SYSTEM_SESSION_ID, { title: SYSTEM_SESSION_TITLE });
        ok = false;
      }
      if (session.agent !== SYSTEM_SESSION_AGENT) {
        log("session agent differs; setting " + SYSTEM_SESSION_AGENT);
        await api("post", "/api/session/" + SYSTEM_SESSION_ID + "/agent", { agent: SYSTEM_SESSION_AGENT });
        ok = false;
      }
      const desired = await defaultModel();
      const current = session.model;
      if (desired && (!current || current.id !== desired.id || current.providerID !== desired.providerID)) {
        log("session model differs; setting " + desired.providerID + "/" + desired.id);
        await api("post", "/api/session/" + SYSTEM_SESSION_ID + "/model", { model: desired });
        ok = false;
      }
      // The session belongs to the deployment directory: one moved to another
      // project is moved back on the next pass. The move always lands on a safe
      // step boundary, so it never interrupts in-flight work; steer (the
      // default, passed explicitly) applies it on the next boundary instead of
      // waiting for the session to go idle. A failed move is logged and
      // retried, it does not block the automation reconciliation.
      const currentDirectory = session.location && session.location.directory;
      if (typeof currentDirectory === "string" && path.resolve(currentDirectory) !== path.resolve(SYSTEM_SESSION_DIRECTORY)) {
        log("session directory is " + currentDirectory + "; moving to " + SYSTEM_SESSION_DIRECTORY);
        try {
          await api("post", "/api/session/" + SYSTEM_SESSION_ID + "/move", { directory: SYSTEM_SESSION_DIRECTORY, delivery: "steer" });
        } catch (err) {
          console.error("session move failed: " + (err.message || err));
        }
        ok = false;
      }
      if (ok) log("session ok: " + SYSTEM_SESSION_ID);
      return typeof currentDirectory === "string" ? currentDirectory : undefined;
    }
    log("session check for " + SYSTEM_SESSION_ID + " returned an unexpected response; leaving it alone");
    return;
  } catch (err) {
    if (!isNotFound(err)) {
      log("session check failed: " + (err.message || err));
      return;
    }
  }
  log("session missing; creating " + SYSTEM_SESSION_ID);
  const body = {
    id: SYSTEM_SESSION_ID,
    title: SYSTEM_SESSION_TITLE,
    model: await defaultModel(),
    location: { directory: SYSTEM_SESSION_DIRECTORY }
  };
  if (SYSTEM_SESSION_AGENT) body.agent = SYSTEM_SESSION_AGENT;
  await api("post", "/api/session", body);
  return SYSTEM_SESSION_DIRECTORY;
}

// Compare the parts of an action that define its behavior; the seed in
// action.args is state, not configuration, so it is ignored.
function actionMatches(current, desired) {
  if (!current || current.type !== desired.type) return false;
  if (desired.type === "code") return current.code === desired.code;
  if (desired.type === "shell") return current.command === desired.command;
  return JSON.stringify(current) === JSON.stringify(desired);
}

function payloadFiles() {
  return fs
    .readdirSync(DISPATCH_DIR)
    .filter((name) => name !== "nudger.automation.json" && (name === "automation.json" || name.endsWith(".automation.json")))
    .sort();
}

async function ensureAutomation(file, sessionDirectory) {
  const desired = render(JSON.parse(fs.readFileSync(DISPATCH_DIR + "/" + file, "utf8")));
  desired.sessionID = SYSTEM_SESSION_ID;
  if (desired.name === "poller-github" && desired.action.type === "code") {
    for (const feature of ["GITHUB_NOTIFICATIONS"]) {
      if (process.env["DISPATCH_" + feature] === "1") continue;
      const optionalBlock = new RegExp("// BEGIN OPTIONAL: " + feature + "[\\s\\S]*?// END OPTIONAL: " + feature);
      desired.action.code = desired.action.code.replace(optionalBlock, "");
    }
  }

  const list = (await api("get", "/api/experimental/automation")) || {};
  const automations = list.data || [];
  await convergeAutomation(file, desired, automations, sessionDirectory);

  // Only retire legacy jobs after observing the combined Dispatcher active on
  // our session. A rejected upgrade leaves recovery available.
  if (desired.name !== "dispatcher" || desired.action.type !== "shell" ||
      !desired.action.command.includes("function recoverSessions(")) return;
  const legacy = automations.filter(entry => entry.sessionID === SYSTEM_SESSION_ID && entry.action?.type === "shell" && (
    (entry.name === "nudger" && entry.action.command?.startsWith("node <<'NUDGER_EOF'\n// This automation is reconciled from outside OpenCode")) ||
    (entry.name === "runner" && entry.action.command?.startsWith("node <<'RUNNER_EOF'\n// This automation is reconciled from outside OpenCode"))
  ));
  if (!legacy.length) return;
  const current = await api("get", "/api/experimental/automation");
  if (!current.data.some(entry => entry.name === desired.name && entry.sessionID === SYSTEM_SESSION_ID &&
      entry.status === "active" && actionMatches(entry.action, desired.action))) return;
  for (const entry of legacy) {
    log("retiring legacy " + entry.name + " " + entry.id);
    await api("delete", "/api/experimental/automation/" + entry.id);
  }
}

async function convergeAutomation(file, desired, automations, sessionDirectory) {
  const same = automations.filter((entry) => entry.name === desired.name);
  if (same.length === 0) {
    log(file + ": automation missing; creating " + desired.name);
    await api("post", "/api/experimental/automation", desired);
    return;
  }

  // Exactly one automation per name: prefer the one that already has the
  // desired code on our session, then any on our session.
  const keep =
    same.find((entry) => actionMatches(entry.action, desired.action) && entry.sessionID === SYSTEM_SESSION_ID) ||
    same.find((entry) => entry.sessionID === SYSTEM_SESSION_ID) ||
    same[0];
  for (const extra of same) {
    if (extra.id === keep.id) continue;
    log(file + ": duplicate automation " + extra.id + "; deleting");
    await api("delete", "/api/experimental/automation/" + extra.id);
  }

  const sameTrigger = JSON.stringify(keep.trigger) === JSON.stringify(desired.trigger);
  // Code and shell actions run in the automation directory recorded at
  // creation, and OpenCode requires the anchor session to stay in the same
  // project. Once the session move lands, an automation left in the old
  // location is replaced; its live state is carried over below.
  const directoryDiffers =
    typeof sessionDirectory === "string" &&
    (typeof keep.directory !== "string" || path.resolve(keep.directory) !== path.resolve(sessionDirectory));
  if (keep.sessionID !== SYSTEM_SESSION_ID || directoryDiffers || !actionMatches(keep.action, desired.action) || !sameTrigger) {
    log(file + ": automation " + keep.id + " differs; replacing (state carried over as seed)");
    // The live state is the truth; a not-yet-run automation still carries its
    // bootstrap seed in args, and dropping it would re-wake handled items.
    const carried = keep.state || (keep.action && keep.action.args) || null;
    const seeded = Object.assign({}, desired, {
      action: Object.assign({}, desired.action, {
        args: carried || { seen: {}, reviewEpoch: {}, pending: [], lastError: null }
      })
    });
    // Create the replacement first: when the API rejects it, the working
    // automation must survive (a delete-first order emptied the project once).
    const created = await api("post", "/api/experimental/automation", seeded);
    if (!created) throw new Error("replacement was not created; the current automation is kept");
    await api("delete", "/api/experimental/automation/" + keep.id);
    return;
  }

  if (keep.status !== "active") {
    log(file + ": automation " + keep.id + " is " + keep.status + "; resuming");
    await api("post", "/api/experimental/automation/" + keep.id + "/resume");
    return;
  }

  log(file + ": automation ok (" + keep.id + ")");
}

// A one-shot rebuild, invoked manually in the container:
//   node /app/reconciler.js /srv --rebuild-session
// The automations stay anchored to the same session id, so they survive it.
const REBUILD_SESSION = process.argv.includes("--rebuild-session");

async function runOnce() {
  if (REBUILD_SESSION) {
    try {
      await api("delete", "/api/session/" + SYSTEM_SESSION_ID);
      log("session deleted for rebuild: " + SYSTEM_SESSION_ID);
    } catch (err) {
      console.error("session delete failed (continuing): " + (err.message || err));
    }
    await ensureSession();
    return;
  }
  const sessionDirectory = await ensureSession();
  for (const file of payloadFiles()) await ensureAutomation(file, sessionDirectory);
}

// The service is a loop by default. --dry-run, --rebuild-session and --once
// are explicit one-shot modes (diagnostics, rebuild, a single pass).
const ONE_SHOT =
  DRY_RUN || REBUILD_SESSION || process.argv.includes("--once");
const INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL || 60) * 1000;

const missing = MANDATORY.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error("missing required environment: " + missing.join(", "));
  process.exit(1);
}

function failed(err) {
  // A missing server or a transient API error must not stop the loop.
  console.error("reconcile failed: " + (err && err.message ? err.message : err));
}

if (ONE_SHOT) {
  runOnce().catch(failed);
} else {
  const tick = () => {
    runOnce()
      .catch(failed)
      .finally(() => setTimeout(tick, INTERVAL_MS));
  };
  tick();
}
