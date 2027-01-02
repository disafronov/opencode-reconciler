// Tests for the GitHub poller queue.
//
// The poller in dist/poller-github.automation.json is the deployed code
// automation. The tests run it exactly as the OpenCode runtime does - as an
// async function with `tools`, `args` and `state` - against a fake GitHub API
// and assert on the state it returns. No network is touched.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const { renderDefaults } = require("./helpers");
const PAYLOAD = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
PAYLOAD.action.code = renderDefaults(PAYLOAD.action.code);
// The automation body uses top-level await and return, like a module. Wrap it
// in an async function with the runtime's globals.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runPoller = new AsyncFunction("tools", "args", "state", PAYLOAD.action.code);

const { BOT_LOGIN: BOT, BOT_EMAIL } = require("./identity.js");

// The actual MCP tool result shape: a text block carrying JSON (verified
// against the official GitHub MCP for notifications), or an isError envelope
// instead of a thrown error.
function mcpResult(payload) {
  return { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] };
}

function mcpError(message) {
  return { content: [{ type: "text", text: "Error: " + message }], isError: true };
}

// A GitHub item as the search API returns it.
function item(number, options) {
  const opts = options || {};
  return {
    number,
    title: "item " + number,
    html_url: "https://github.com/o/r/issues/" + number,
    repository_url: "https://api.github.com/repos/o/r",
    updated_at: opts.updated || "2026-12-11T10:00:00Z",
    comments: opts.comments || 0,
    user: { login: opts.author || "human" },
    pull_request: opts.pr ? { html_url: "https://github.com/o/r/pull/" + number } : undefined
  };
}

// Fake `tools.github` backed by a fixture; reactions are recorded in it too.
function toolsFor(fixture) {
  const github = {
    search_issues: async (request) => {
      (fixture.calls = fixture.calls || []).push({ tool: "search_issues", request });
      if (fixture.searchError) throw new Error("search failed");
      const query = request.query;
      if (query.indexOf("assignee") === 0) return { items: fixture.assigned || [] };
      if (query.indexOf("review-requested") === 0) return { items: fixture.reviews || [] };
      if (query.indexOf("author") === 0) return { items: fixture.authored || [] };
      if (query.indexOf("mentions") === 0) return { items: fixture.mentions || [] };
      if (query.indexOf("user:") === 0) return { items: fixture.recentlyUpdated || [] };
      throw new Error("unexpected query: " + query);
    },
    issue_read: async (request) => {
      (fixture.calls = fixture.calls || []).push({ tool: "issue_read", request });
      if (request.method === "get") {
        const entry = (fixture.items || {})[request.issue_number];
        if (!entry) throw new Error("unknown item " + request.issue_number);
        return { issue: entry };
      }
      return { comments: (fixture.comments || {})[request.issue_number] || [] };
    },
    pull_request_read: async (request) => {
      (fixture.calls = fixture.calls || []).push({ tool: "pull_request_read", request });
      if (request.method === "get_reviews") return (fixture.reviewsByPr || {})[request.pullNumber] || [];
      if (request.method === "get_commits") return (fixture.commitsByPr || {})[request.pullNumber] || [];
      if (request.method === "get_review_comments") {
        return { review_threads: (fixture.reviewThreadsByPr || {})[request.pullNumber] || [] };
      }
      throw new Error("unexpected method: " + request.method);
    },
    add_issue_comment: async (request) => {
      (fixture.reactions = fixture.reactions || []).push(request);
      return { id: "reaction" };
    },
    add_reply_to_pull_request_comment: async (request) => {
      (fixture.reactions = fixture.reactions || []).push(request);
      return { id: "reaction" };
    }
  };
  // The notification tools are an optional backend: a fixture that does not
  // provide them runs the poller exactly as a deployment without them.
  if (fixture.notifications !== undefined) {
    github.list_notifications = async (request) => {
      (fixture.calls = fixture.calls || []).push({ tool: "list_notifications", request });
      if (fixture.notificationsError) throw new Error(fixture.notificationsError);
      if (fixture.notificationsEnvelopeError) return mcpError(fixture.notificationsEnvelopeError);
      const pages = fixture.notifications;
      const page = Array.isArray(pages) && pages.every((entry) => Array.isArray(entry))
        ? pages[request.page - 1] || []
        : pages;
      return mcpResult(page);
    };
  }
  if (fixture.dismiss !== undefined) {
    github.dismiss_notification = async (request) => {
      (fixture.calls = fixture.calls || []).push({ tool: "dismiss_notification", request });
      const failures = fixture.dismissFailures || {};
      if ((failures[request.threadID] || 0) > 0) {
        failures[request.threadID] -= 1;
        throw new Error("dismiss failed");
      }
      (fixture.dismissed = fixture.dismissed || []).push(request.threadID);
      return mcpResult("Notification marked as read");
    };
  }
  const toolset = { github };
  // The automation namespace lets the poller read the dispatcher's last output.
  // A fixture without it runs the poller exactly as a deployment that does
  // not expose it.
  if (fixture.automations !== undefined) {
    toolset.automation = {
      list: async () => {
        (fixture.calls = fixture.calls || []).push({ tool: "automation_list", request: {} });
        if (fixture.automationListError) throw new Error(fixture.automationListError);
        return { now: "2026-12-17T00:00:00Z", automations: fixture.automations };
      }
    };
  }
  return toolset;
}

async function poll(fixture, state) {
  return runPoller(toolsFor(fixture), null, state);
}

test("the poller uses the configured GitHub MCP server name", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replaceAll("{{POLLER_GITHUB_MCP_SERVER:github}}", "custom-github"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const fixture = { assigned: [item(1)] };
  const result = await run({ "custom-github": toolsFor(fixture).github }, null, null);
  assert.ok(fixture.calls.some((call) => call.tool === "search_issues"));
  assert.equal(result.state.pending.length, 1);
});

const HUMAN = { id: 101, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } };
const BOT_COMMENT = { id: 202, created_at: "2026-12-11T10:10:00Z", user: { login: BOT } };

test("a pending human activity survives newer bot activity and stays self-contained", async () => {
  // First pass: the human comment queues one activity.
  const first = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [HUMAN] }
  }, null);
  assert.equal(first.state.pending.length, 1);
  const queued = first.state.pending[0];
  assert.equal(queued.stamp, "2026-12-11T10:05:00Z");
  assert.deepEqual(queued.event, { at: "2026-12-11T10:05:00Z", author: "human", source: "comment", id: 101 });
  assert.equal(queued.dispatch, true);
  assert.doesNotMatch(queued.text, /GitHub task instructions:/);
  assert.match(first.state.policy, /GitHub task instructions:/);
  assert.equal(queued.contractVersion, 3);
  assert.equal(queued.ticketType, "issue");

  // Second pass: the bot comments. The seen cache moves to the bot event, but
  // the queued human activity must not be replaced, mutated or acknowledged:
  // the dispatcher would otherwise drop it.
  const second = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:10:00Z", comments: 2 })],
    comments: { 1: [HUMAN, BOT_COMMENT] }
  }, first.state);
  assert.equal(second.state.pending.length, 1);
  assert.equal(second.state.pending[0].stamp, queued.stamp);
  assert.equal(second.state.pending[0].text, queued.text);
  assert.deepEqual(second.state.pending[0].event, queued.event);
  // The seen cache did move on - which is exactly why the dispatcher must not
  // classify the entry with it.
  assert.match(second.state.seen["o/r#1"].e, new RegExp("\\|" + BOT + "$"));
});

test("an invisible change after bot activity is queued with dispatch intent", async () => {
  // First sighting of the bot comment only seeds the seen cache.
  const seeded = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, null);
  assert.equal(seeded.state.pending.length, 0);

  // updated_at moved without a new event (body edit, label): a legitimate
  // wake-up even though the latest event is the bot's own.
  const invisible = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:06:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, seeded.state);
  assert.equal(invisible.state.pending.length, 1);
  assert.equal(invisible.state.pending[0].stamp, "2026-12-11T10:06:00Z");
  assert.equal(invisible.state.pending[0].event.author, BOT);
  assert.equal(invisible.state.pending[0].dispatch, true);
});

test("a new bot event alone queues nothing", async () => {
  const seeded = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, null);
  const again = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:12:00Z", comments: 2 })],
    comments: { 1: [BOT_COMMENT, { id: 303, created_at: "2026-12-11T10:12:00Z", user: { login: BOT } }] }
  }, seeded.state);
  assert.equal(again.state.pending.length, 0);
});

test("the eyes reaction follows the queued event, not the seen cache", async () => {
  // A human comment queues work; the reaction goes on that comment.
  const fixture = {
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [HUMAN] }
  };
  await poll(fixture, null);
  assert.equal((fixture.reactions || []).length, 1);
  assert.equal(fixture.reactions[0].comment_id, HUMAN.id);
});

test("a human mention is not swallowed by the bot reply that follows it", async () => {
  // An active worker answers before the next pass: the bot's own reply is the
  // newest event, but the human comment right before it still asks for work
  // and must be acknowledged on that comment.
  const agentComment = { id: 501, created_at: "2026-12-11T10:00:00Z", user: { login: "github-actions[bot]" } };
  const mention = { id: 502, created_at: "2026-12-11T10:15:00Z", user: { login: "human" }, body: "@" + BOT + " stop" };
  const reply = { id: 503, created_at: "2026-12-11T10:17:00Z", user: { login: BOT }, body: "ack" };
  const fixture = () => ({
    assigned: [item(91, { pr: true, updated: "2026-12-11T10:17:00Z", comments: 3 })],
    comments: { 91: [agentComment, mention, reply] }
  });
  const previous = {
    // The previous pass handled the PR-Agent comment and recorded it as seen.
    seen: { "o/r#91": { u: "2026-12-11T10:00:00Z", c: 1, e: "2026-12-11T10:00:00Z|github-actions[bot]" } },
    pending: []
  };
  const first = fixture();
  const result = await poll(first, previous);
  assert.equal(result.state.pending.length, 1, "the hidden human mention wakes");
  const entry = result.state.pending[0];
  assert.equal(entry.stamp, "2026-12-11T10:17:00Z");
  assert.deepEqual(entry.event, { at: "2026-12-11T10:15:00Z", author: "human", id: 502, source: "comment" });
  assert.deepEqual(
    (first.reactions || []).map((reaction) => reaction.comment_id),
    [502],
    "the marker lands on the comment that asked for work"
  );
  assert.equal(result.state.seen["o/r#91"].e, "2026-12-11T10:17:00Z|" + BOT, "the watermark moves past the bot reply");

  // The handled mention is never queued or reacted to a second time.
  const second = fixture();
  const again = await poll(second, result.state);
  assert.equal(again.state.pending.length, 1);
  assert.equal(again.state.pending[0].stamp, entry.stamp);
  assert.deepEqual(second.reactions || [], []);
});

test("every new human comment since the previous pass is acknowledged", async () => {
  const firstComment = { id: 601, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } };
  const secondComment = { id: 602, created_at: "2026-12-11T10:10:00Z", user: { login: "human" } };
  const thirdComment = { id: 603, created_at: "2026-12-11T10:12:00Z", user: { login: "human" }, body: "@" + BOT + " now" };
  const first = await poll({
    assigned: [item(5, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 5: [firstComment] }
  }, null);
  assert.equal(first.state.pending.length, 1);

  const fixture = {
    assigned: [item(5, { updated: "2026-12-11T10:12:00Z", comments: 3 })],
    comments: { 5: [firstComment, secondComment, thirdComment] }
  };
  await poll(fixture, first.state);
  assert.deepEqual(
    (fixture.reactions || []).map((reaction) => reaction.comment_id),
    [602, 603],
    "both comments written between the passes get the marker, the acknowledged one does not again"
  );
});

test("a mention in an inline review comment wakes and is acknowledged on the comment", async () => {
  // The real get_review_comments shape: a string `author` and the numeric id
  // only inside the `#discussion_r<id>` anchor.
  const fixture = {
    assigned: [item(92, { pr: true, updated: "2026-12-11T10:15:00Z", comments: 0 })],
    comments: { 92: [] },
    reviewThreadsByPr: {
      92: [{
        id: "PRRT_kwDO_test",
        comments: [{
          author: "human",
          created_at: "2026-12-11T10:15:00Z",
          html_url: "https://github.com/o/r/pull/92#discussion_r777",
          body: "@" + BOT + " please fix"
        }]
      }]
    }
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 1);
  assert.equal(result.state.pending[0].event.source, "review_comment");
  assert.equal(result.state.pending[0].event.author, "human");
  assert.equal(result.state.pending[0].event.id, 777, "the id comes from the discussion anchor");
  const reactions = fixture.reactions || [];
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].commentId, 777);
  assert.equal(reactions[0].reaction, "eyes");
});

test("a review submitted with an inline comment is acknowledged on the comment", async () => {
  // A submitted review and its inline comment can share the second: the
  // comment wins, so the marker lands on the comment instead of the item.
  const fixture = {
    assigned: [item(94, { pr: true, updated: "2026-12-11T10:20:00Z", comments: 0 })],
    comments: { 94: [] },
    reviewsByPr: {
      94: [{ user: { login: "human" }, state: "COMMENTED", submitted_at: "2026-12-11T10:20:00Z", body: "see inline" }]
    },
    reviewThreadsByPr: {
      94: [{
        comments: [{
          author: "human",
          created_at: "2026-12-11T10:20:00Z",
          html_url: "https://github.com/o/r/pull/94#discussion_r555",
          body: "@" + BOT + " fix this"
        }]
      }]
    }
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 1);
  assert.equal(result.state.pending[0].event.source, "review_comment");
  const reactions = fixture.reactions || [];
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].commentId, 555);
});

test("a bot inline review reply is not human activity", async () => {
  const fixture = {
    assigned: [item(93, { pr: true, updated: "2026-12-11T10:15:00Z", comments: 1 })],
    comments: { 93: [{ id: 611, created_at: "2026-12-11T10:00:00Z", user: { login: "human" } }] },
    reviewThreadsByPr: {
      93: [{
        comments: [{
          author: BOT,
          created_at: "2026-12-11T10:15:00Z",
          html_url: "https://github.com/o/r/pull/93#discussion_r778",
          body: "fixed"
        }]
      }]
    }
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 0, "the bot's own inline reply queues nothing");
  assert.deepEqual(fixture.reactions || [], []);
});

test("a mention in an inline review comment is found by the scan", async () => {
  const fixture = {
    recentlyUpdated: [item(4, { pr: true, updated: "2026-12-11T10:05:00Z", comments: 0 })],
    comments: { 4: [] },
    reviewThreadsByPr: {
      4: [{
        comments: [{
          author: "human",
          created_at: "2026-12-11T10:05:00Z",
          html_url: "https://github.com/o/r/pull/4#discussion_r900",
          body: "@" + BOT + " take a look"
        }]
      }]
    }
  };
  const result = await poll(fixture, {
    seen: {},
    reviewEpoch: {},
    pending: [],
    lastPoll: "2026-12-11T09:00:00Z"
  });
  assert.equal(result.state.pending.length, 1, "the inline mention wakes");
  assert.equal(result.state.pending[0].event.source, "review_comment");
  assert.equal(result.state.pending[0].event.id, 900);
  const reactions = fixture.reactions || [];
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].commentId, 900);
});

test("a notification queues the item and is marked read only on the next run", async () => {
  const fixture = {
    assigned: [item(30, { updated: "2026-12-11T10:05:00Z" })],
    notifications: [[
      { id: "10", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 30", type: "Issue", url: "https://api.github.com/repos/o/r/issues/30" } }
    ]],
    items: {
      30: { number: 30, title: "item 30", html_url: "https://github.com/o/r/issues/30", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: [],
    dismissed: []
  };
  const first = await poll(fixture, null);
  assert.equal(first.state.pending.length, 1);
  assert.ok(first.state.notifications.ack["10"]);
  // Not read in the run that queued it: the queue has to be durable first.
  assert.deepEqual(fixture.dismissed, []);
  const second = await poll(fixture, first.state);
  assert.deepEqual(fixture.dismissed, ["10"]);
  assert.equal(second.state.notifications.ack["10"], undefined);
});

test("subscription noise is never dispatched", async () => {
  const fixture = {
    notifications: [[
      { id: "40", unread: true, reason: "subscribed", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 34", type: "Issue", url: "https://api.github.com/repos/o/r/issues/34" } }
    ]],
    items: {
      34: { number: 34, title: "item 34", html_url: "https://github.com/o/r/issues/34", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 0);
  assert.deepEqual(result.state.notifications.ack, {});
});

test("an own pull request is tracked and a later human review wakes the worker", async () => {
  const thread = (reason, updated) => ({
    id: "110",
    unread: true,
    reason,
    updated_at: updated,
    subject: { title: "own pull request", type: "PullRequest", url: "https://api.github.com/repos/o/r/pulls/77" }
  });
  const fixtures = (reason, updated, reviewed) => ({
    notifications: [[thread(reason, updated)]],
    items: {
      77: {
        number: 77,
        title: "own pull request",
        html_url: "https://github.com/o/r/pull/77",
        updated_at: updated,
        comments: 0,
        user: { login: BOT },
        pull_request: { html_url: "https://github.com/o/r/pull/77" }
      }
    },
    comments: { 77: [] },
    reviewsByPr: {
      77: reviewed
        ? [{ user: { login: "human" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-11T10:20:00Z" }]
        : []
    },
    commitsByPr: { 77: [{ author: { email: BOT_EMAIL, date: "2026-12-11T10:04:00Z" } }] },
    reviewThreadsByPr: { 77: [] },
    dismiss: [],
    dismissed: []
  });
  // The creation notification only seeds the seen cache: the bot's own commit
  // must not wake a worker.
  const created = fixtures("author", "2026-12-11T10:05:00Z", false);
  const first = await poll(created, null);
  assert.equal(first.state.pending.length, 0, "an own creation alone queues nothing");
  assert.ok(first.state.seen["o/r#77"], "the own pull request is tracked");
  assert.deepEqual(created.dismissed, ["110"], "the creation thread is marked read");

  // A human review on the own pull request is work even though "comment" is
  // not an explicit ask: without the tracking above it was swept as noise.
  const second = await poll(fixtures("comment", "2026-12-11T10:20:00Z", true), first.state);
  assert.deepEqual(second.state.pending.map((entry) => entry.key), ["o/r#77"]);
  assert.equal(second.state.pending[0].event.source, "review");
  assert.equal(second.state.pending[0].event.author, "human");
});

const SEMANTIC_RELEASE = ":tada: This issue has been resolved in version 1.2.3 :tada:\n\n" +
  "The release is available on [GitHub release](https://github.com/o/r/releases/tag/v1.2.3)\n\n" +
  "Your **[semantic-release](https://github.com/semantic-release/semantic-release)** bot :package::rocket:";

// An assign notification on a completed item whose latest activity is the
// semantic-release resolution comment.
function releaseFixture(options) {
  const opts = options || {};
  const comments = opts.comments || [
    HUMAN,
    { id: 303, created_at: "2026-12-11T10:20:00Z", user: { login: "disafronov" }, body: SEMANTIC_RELEASE }
  ];
  return {
    notifications: [[{
      id: "120",
      unread: true,
      reason: "assign",
      updated_at: opts.updated || "2026-12-11T10:20:00Z",
      subject: { title: "item 60", type: "Issue", url: "https://api.github.com/repos/o/r/issues/60" }
    }]],
    items: {
      60: {
        number: 60,
        title: "item 60",
        html_url: "https://github.com/o/r/issues/60",
        updated_at: opts.updated || "2026-12-11T10:20:00Z",
        comments: comments.length,
        user: { login: "human" },
        state: opts.state || "closed"
      }
    },
    comments: { 60: comments },
    dismiss: [],
    dismissed: []
  };
}

function priorReleaseSeen() {
  return {
    seen: { "o/r#60": { u: "2026-12-11T10:05:00Z", c: 1, e: "2026-12-11T10:05:00Z|human" } },
    reviewEpoch: {},
    pending: [],
    lastError: null
  };
}

// The deployed payload with the opt-in semantic-release filter enabled.
function pollWithReleaseFilter(fixture, state) {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replace("{{POLLER_IGNORE_SEMANTIC_RELEASE_COMMENTS:0}}", "1"));
  const run = new AsyncFunction("tools", "args", "state", code);
  return run(toolsFor(fixture), null, state);
}

test("the semantic-release comment filter is opt-in", async () => {
  // Default: the release note counts as human activity and wakes the worker.
  const off = await poll(releaseFixture(), priorReleaseSeen());
  assert.equal(off.state.pending.length, 1);
  assert.equal(off.state.pending[0].stamp, "2026-12-11T10:20:00Z");

  // Opt-in: the resolution comment on the completed item queues nothing and
  // the seen stamp moves forward, so the release note is not mistaken for an
  // invisible change either.
  const onFixture = releaseFixture();
  const on = await pollWithReleaseFilter(onFixture, priorReleaseSeen());
  assert.equal(on.state.pending.length, 0);
  assert.deepEqual(on.state.seen["o/r#60"], { u: "2026-12-11T10:20:00Z", c: 2, e: "2026-12-11T10:05:00Z|human" });
  assert.deepEqual(on.state.notifications.ack, {});
  assert.deepEqual(onFixture.dismissed, ["120"]);
});

test("the semantic-release filter keeps genuine triggers", async () => {
  // An open item is never filtered: the release text there is not proof of
  // completed work, so the trigger stays.
  const open = releaseFixture({ state: "open" });
  assert.equal((await pollWithReleaseFilter(open, priorReleaseSeen())).state.pending.length, 1);

  // A human comment after the release note still wakes the worker, and the
  // queued event is that comment, never the release note.
  const afterHuman = releaseFixture({
    updated: "2026-12-11T10:25:00Z",
    comments: [
      HUMAN,
      { id: 303, created_at: "2026-12-11T10:20:00Z", user: { login: "disafronov" }, body: SEMANTIC_RELEASE },
      { id: 304, created_at: "2026-12-11T10:25:00Z", user: { login: "human" }, body: "please rebase" }
    ]
  });
  const human = await pollWithReleaseFilter(afterHuman, priorReleaseSeen());
  assert.equal(human.state.pending.length, 1);
  assert.equal(human.state.pending[0].event.at, "2026-12-11T10:25:00Z");
  assert.equal(human.state.pending[0].event.author, "human");

  // An unknown bot comment does not match the explicit template.
  const unknownBot = releaseFixture({
    comments: [
      HUMAN,
      { id: 305, created_at: "2026-12-11T10:20:00Z", user: { login: "some-bot" }, body: "Coverage report attached" }
    ]
  });
  const bot = await pollWithReleaseFilter(unknownBot, priorReleaseSeen());
  assert.equal(bot.state.pending.length, 1);
  assert.equal(bot.state.pending[0].event.author, "some-bot");

  // A first sighting whose only activity is the release note only seeds the
  // seen cache.
  const seeded = await pollWithReleaseFilter(releaseFixture({
    comments: [{ id: 303, created_at: "2026-12-11T10:20:00Z", user: { login: "disafronov" }, body: SEMANTIC_RELEASE }]
  }), null);
  assert.equal(seeded.state.pending.length, 0);
  assert.equal(seeded.state.seen["o/r#60"].u, "2026-12-11T10:20:00Z");
});

test("an own issue notification is not tracked without an explicit ask", async () => {
  const fixture = {
    notifications: [[{
      id: "111",
      unread: true,
      reason: "author",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "own issue", type: "Issue", url: "https://api.github.com/repos/o/r/issues/78" }
    }]],
    items: {
      78: {
        number: 78,
        title: "own issue",
        html_url: "https://github.com/o/r/issues/78",
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: BOT }
      }
    },
    comments: { 78: [] },
    dismiss: [],
    dismissed: []
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 0);
  assert.deepEqual(result.state.seen, {});
  assert.deepEqual(result.state.notifications.ack, {});
  assert.deepEqual(fixture.dismissed, ["111"]);
});

test("a newer event in an acked thread is queued before it is marked read", async () => {
  const fixture = {
    notifications: [[{ id: "70", unread: true, reason: "assign", updated_at: "2026-12-11T10:20:00Z", subject: { title: "item 41", type: "Issue", url: "https://api.github.com/repos/o/r/issues/41" } }]],
    items: { 41: { number: 41, title: "item 41", html_url: "https://github.com/o/r/issues/41", updated_at: "2026-12-11T10:20:00Z", comments: 2, user: { login: "human" } } },
    comments: { 41: [HUMAN, { id: 705, created_at: "2026-12-11T10:20:00Z", user: { login: "human" } }] },
    dismiss: [],
    dismissed: []
  };
  const result = await poll(fixture, {
    lastPoll: "2026-12-11T09:00:00Z",
    notifications: {
      seen: { "70": "2026-12-11T10:15:00Z" },
      ack: { "70": { key: "o/r#41", stamp: "2026-12-11T10:15:00Z", attempts: 0 } }
    }
  });
  assert.deepEqual(fixture.dismissed, []);
  assert.equal(result.state.pending.length, 1);
  assert.equal(result.state.notifications.ack["70"].stamp, "2026-12-11T10:20:00Z");
});

test("a failed notification listing does not dismiss a pending ack", async () => {
  const fixture = { notifications: [], notificationsError: "listing failed", dismiss: [], dismissed: [] };
  const result = await poll(fixture, {
    lastPoll: "2026-12-11T09:00:00Z",
    notifications: { seen: {}, ack: { "71": { key: "o/r#42", stamp: "2026-12-11T10:15:00Z", attempts: 0 } } }
  });
  assert.deepEqual(fixture.dismissed, []);
  assert.ok(result.state.notifications.ack["71"]);
});

test("notification threads are inspected oldest first", async () => {
  // The API answers newest first; the sweep order is reconstructed locally so
  // the older activity is queued (and started) before the newer one.
  const fixture = {
    notifications: [[
      { id: "82", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 52", type: "Issue", url: "https://api.github.com/repos/o/r/issues/52" } },
      { id: "81", unread: true, reason: "assign", updated_at: "2026-12-11T09:00:00Z", subject: { title: "item 51", type: "Issue", url: "https://api.github.com/repos/o/r/issues/51" } }
    ]],
    items: {
      51: { number: 51, title: "item 51", html_url: "https://github.com/o/r/issues/51", updated_at: "2026-12-11T09:00:00Z", comments: 0, user: { login: "human" } },
      52: { number: 52, title: "item 52", html_url: "https://github.com/o/r/issues/52", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const result = await poll(fixture, null);
  assert.deepEqual(result.state.pending.map((entry) => entry.key), ["o/r#51", "o/r#52"]);
  const reads = (fixture.calls || [])
    .filter((call) => call.tool === "issue_read" && call.request.method === "get")
    .map((call) => call.request.issue_number);
  assert.deepEqual(reads, [51, 52], "the older thread is inspected first");
});

test("an old read-marker-only thread is swept after actionable work", async () => {
  // Subscription noise is older than the actionable thread, but sweeping it
  // costs a call per thread: actionable work must not wait behind it.
  const fixture = {
    notifications: [[
      { id: "90", unread: true, reason: "subscribed", updated_at: "2026-12-10T09:00:00Z", subject: { title: "noise", type: "Issue", url: "https://api.github.com/repos/o/r/issues/500" } },
      { id: "91", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 53", type: "Issue", url: "https://api.github.com/repos/o/r/issues/53" } }
    ]],
    items: {
      53: { number: 53, title: "item 53", html_url: "https://github.com/o/r/issues/53", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const result = await poll(fixture, null);
  assert.deepEqual(result.state.pending.map((entry) => entry.key), ["o/r#53"]);
  const tools = (fixture.calls || []).map((call) => call.tool);
  const readIndex = tools.indexOf("issue_read");
  const dismissIndex = tools.indexOf("dismiss_notification");
  assert.ok(readIndex !== -1 && dismissIndex !== -1, "both the read and the sweep ran");
  assert.ok(readIndex < dismissIndex, "the actionable thread is inspected before the old noise is swept");
  assert.deepEqual(fixture.dismissed, ["90"]);
});

test("the notification listing stops at a short page", async () => {
  const fixture = {
    notifications: [[
      { id: "60", unread: true, reason: "subscribed", updated_at: "2026-12-11T09:00:00Z" }
    ]],
    dismiss: []
  };
  await poll(fixture, null);
  assert.deepEqual(
    (fixture.calls || []).filter((call) => call.tool === "list_notifications").map((call) => [call.request.page, call.request.perPage]),
    [[1, 50]],
    "an inbox that fits the page is listed once"
  );
});

test("notification-only pending work survives until the dispatcher delivers it", async () => {
  // The search does not see the item yet (index lag, or it matches none of
  // the polled queries): only the notification queued it.
  const fixture = {
    assigned: [],
    notifications: [[
      { id: "90", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 60", type: "Issue", url: "https://api.github.com/repos/o/r/issues/60" } }
    ]],
    items: {
      60: { number: 60, title: "item 60", html_url: "https://github.com/o/r/issues/60", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const first = await poll(fixture, null);
  assert.equal(first.state.pending.length, 1);
  assert.ok(first.state.notifications.ack["90"]);
  // The next poll acknowledges the thread; the search still does not see the
  // item, but the queued work must not be pruned before delivery.
  const second = await poll(fixture, first.state);
  assert.equal(second.state.notifications.ack["90"], undefined);
  assert.equal(second.state.pending.length, 1);
  // Even when the thread is no longer listed at all.
  const third = await poll({ ...fixture, notifications: [] }, second.state);
  assert.equal(third.state.pending.length, 1);
});


test("search-queued work survives a notification-only pass", async () => {
  // First pass: no notification backend, so the search queues an assignment.
  const first = await poll({ assigned: [item(72)] }, null);
  assert.equal(first.state.pending.length, 1);
  assert.equal(first.state.pending[0].key, "o/r#72");
  // The notification backend appears: this pass lists threads but runs no
  // search (the default), so it never inspects the queued item. The dispatcher may
  // not have delivered it yet, so it must not be pruned.
  const fixture = {
    notifications: [[{ id: "95", unread: true, reason: "subscribed", updated_at: "2026-12-11T09:00:00Z" }]],
    dismiss: []
  };
  const second = await poll(fixture, first.state);
  assert.equal(second.state.pending.length, 1);
  assert.equal(second.state.pending[0].key, "o/r#72");
});

// ---- queue acknowledgement ------------------------------------------------

// The dispatcher's machine protocol as its automation record carries it: one JSON
// line naming, per poller, the stamp of every delivered queue entry.
function dispatcherOutput(ack) {
  return JSON.stringify({ version: 1, ack });
}

const QUIET = { notifications: [], dismiss: [] };

// Run one poll while capturing what it writes to the console: its last line is
// the machine-readable status the dispatcher reads.
async function pollWithOutput(fixture, state) {
  const lines = [];
  const saved = { log: console.log, error: console.error };
  console.log = (...parts) => lines.push(parts.join(" "));
  console.error = (...parts) => lines.push(parts.join(" "));
  try {
    return { result: await poll(fixture, state), lines };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
  }
}

test("a delivered queue entry is pruned by the dispatcher acknowledgement", async () => {
  const entry = queuedEntry(1, { queuedAt: new Date().toISOString() });
  const result = await poll({
    ...QUIET,
    automations: [{
      name: "dispatcher",
      // The runtime wraps the output and diagnostics follow the protocol line:
      // the last valid JSON line is the acknowledgement.
      lastOutput: "Prompted ses_test\nnoise\n" + dispatcherOutput({ "poller-github": { [entry.key]: entry.stamp } }) + "\ntrailing diagnostic"
    }]
  }, {
    pending: [entry],
    seen: { "o/r#9": { u: "2026-12-11T10:00:00Z", c: 0, e: "2026-12-11T10:00:00Z|human" } }
  });
  assert.deepEqual(result.state.pending, [], "the acknowledged entry leaves the queue");
  assert.ok(result.state.seen["o/r#9"], "the seen cache is untouched");
});

test("a pruned entry is not resurrected by the poller error return", async () => {
  const entry = queuedEntry(1, { queuedAt: new Date().toISOString() });
  const result = await poll({
    searchError: true,
    automations: [{ name: "dispatcher", lastOutput: dispatcherOutput({ "poller-github": { [entry.key]: entry.stamp } }) }]
  }, { pending: [entry] });
  assert.deepEqual(result.state.pending, [], "the early error return keeps the pruned queue");
  assert.match(result.send.prompt, /poller-github automation failure/);
});

test("an acknowledgement for an older stamp keeps the newer entry", async () => {
  const entry = queuedEntry(1, { queuedAt: new Date().toISOString() });
  const result = await poll({
    ...QUIET,
    automations: [{ name: "dispatcher", lastOutput: dispatcherOutput({ "poller-github": { [entry.key]: "2026-12-11T09:00:00Z" } }) }]
  }, { pending: [entry] });
  assert.equal(result.state.pending.length, 1, "a stale acknowledgement never drops the entry");
});

test("an acknowledgement for another poller keeps the entry", async () => {
  const entry = queuedEntry(1, { queuedAt: new Date().toISOString() });
  const result = await poll({
    ...QUIET,
    automations: [{ name: "dispatcher", lastOutput: dispatcherOutput({ "poller-gitlab": { [entry.key]: entry.stamp } }) }]
  }, { pending: [entry] });
  assert.equal(result.state.pending.length, 1);
});

test("a missing, corrupt or unavailable acknowledgement keeps the queue", async () => {
  const entry = queuedEntry(1, { queuedAt: new Date().toISOString() });
  const state = () => ({ pending: [entry] });
  // No dispatcher automation at all.
  assert.equal((await poll({ ...QUIET, automations: [] }, state())).state.pending.length, 1);
  // A dispatcher that never ran.
  assert.equal((await poll({ ...QUIET, automations: [{ name: "dispatcher" }] }, state())).state.pending.length, 1);
  // A truncated or foreign output.
  assert.equal((await poll({ ...QUIET, automations: [{ name: "dispatcher", lastOutput: "{\"version\":1,\"ack\":" }] }, state())).state.pending.length, 1);
  // The namespace itself is unavailable (the default in every other test).
  assert.equal((await poll(QUIET, state())).state.pending.length, 1);
  // The listing fails.
  assert.equal((await poll({ ...QUIET, automations: [], automationListError: "boom" }, state())).state.pending.length, 1);
});

test("the queue budget is published for the dispatcher pressure report", async () => {
  const result = await poll(QUIET, null);
  assert.equal(result.state.queueBudget, 20000);
});

test("the poller publishes only the state the dispatcher needs as its last output line", async () => {
  const { result, lines } = await pollWithOutput(QUIET, null);
  const status = JSON.parse(lines[lines.length - 1]);
  // The exchange document is a minimal protocol, not a dump of the state:
  // pass health, a deliberate stop and the admission budget.
  assert.deepEqual(status, { version: 1, ok: true, stopped: false, queueBudget: 20000 });
  assert.ok(result.state, "the status does not replace the returned state");
  assert.equal(result.state.incomplete, undefined, "a complete pass has no deferred marker");
});

test("the poller records run timing metrics in state", async () => {
  const result = await withClock((advance) => {
    const tools = chargeTools(toolsFor({ notifications: [], dismiss: [] }), () => advance(250));
    return runPoller(tools, null, null);
  });
  assert.equal(typeof result.state.lastRunStartedAt, "number");
  assert.equal(Number.isFinite(result.state.lastRunStartedAt), true);
  assert.equal(typeof result.state.lastRunDurationMs, "number");
  assert.equal(Number.isFinite(result.state.lastRunDurationMs), true);
  assert.ok(result.state.lastRunDurationMs >= 250, "the elapsed time is recorded");
  assert.equal(result.state.runBudgetMs, 15000);
  assert.equal(result.state.budgetExhausted, false);
});

test("a legacy state without run metrics migrates without losing queued or cached work", async () => {
  const pending = queuedEntry(1);
  const seen = { "o/r#1": { u: "2026-12-11T10:00:00Z", c: 1, e: "2026-12-11T10:00:00Z|human" } };
  const result = await poll({ notifications: [], dismiss: [] }, { pending: [pending], seen });
  assert.equal(result.state.pending.length, 1);
  assert.equal(result.state.pending[0].key, pending.key);
  assert.equal(result.state.pending[0].stamp, pending.stamp);
  assert.deepEqual(result.state.seen["o/r#1"], seen["o/r#1"]);
  assert.equal(typeof result.state.lastRunStartedAt, "number");
  assert.equal(typeof result.state.lastRunDurationMs, "number");
  assert.ok(result.state.lastRunDurationMs >= 0);
  assert.equal(result.state.runBudgetMs, 15000);
  assert.equal(result.state.budgetExhausted, false);
});

test("a failed run records current timing metrics in the failed state", async () => {
  const result = await poll({ searchError: true }, null);
  assert.equal(result.state.lastError, "search failed");
  assert.equal(typeof result.state.lastRunStartedAt, "number");
  assert.equal(Number.isFinite(result.state.lastRunStartedAt), true);
  assert.equal(typeof result.state.lastRunDurationMs, "number");
  assert.ok(result.state.lastRunDurationMs >= 0);
  assert.equal(result.state.runBudgetMs, 15000);
  assert.equal(result.state.budgetExhausted, false);
});

test("the poller status reports deferred work and its reason only when incomplete", async () => {
  const fixture = {
    notifications: [[{
      id: "105",
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item 105", type: "Issue", url: "https://api.github.com/repos/o/r/issues/105" }
    }]],
    items: {
      105: {
        number: 105,
        title: "item 105",
        html_url: "https://github.com/o/r/issues/105",
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: "human" }
      }
    },
    comments: {},
    dismiss: [],
    dismissed: []
  };
  const lines = [];
  const saved = { log: console.log, error: console.error };
  console.log = (...parts) => lines.push(parts.join(" "));
  console.error = (...parts) => lines.push(parts.join(" "));
  let result;
  try {
    // One call costs more than the whole run budget: the listing succeeds,
    // then the thread sweep stops before starting any work.
    result = await withClock((advance) =>
      runPoller(chargeTools(toolsFor(fixture), () => advance(20000)), null, null)
    );
  } finally {
    console.log = saved.log;
    console.error = saved.error;
  }
  assert.equal(result.state.incomplete.reason, "run budget exhausted");
  assert.match(result.state.incomplete.message, /run budget exhausted after \d+ms of 15000ms/);
  assert.equal(result.state.incomplete.budgetMs, 15000);
  assert.ok(result.state.incomplete.elapsedMs >= 15000);
  assert.ok(Number.isFinite(Date.parse(result.state.incomplete.at)));
  assert.ok(lines.some((line) => /run incomplete: run budget exhausted/.test(line)), "the log explains why the backlog was not drained");
  const status = JSON.parse(lines[lines.length - 1]);
  assert.equal(status.ok, true, "an incomplete pass is not a failed pass");
  assert.equal(status.incomplete, "run budget exhausted");
  assert.equal(status.budgetExhausted, true);
  assert.equal(result.state.budgetExhausted, true);
  assert.equal(result.state.runBudgetMs, 15000);
  assert.ok(result.state.lastRunDurationMs >= 15000);
  assert.equal(result.state.incomplete.budgetExhausted, true);
});

test("a failure report from a budget-cut run includes budgetExhausted", async () => {
  const fixture = {
    notifications: [[{
      id: "105",
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item 105", type: "Issue", url: "https://api.github.com/repos/o/r/issues/105" }
    }]],
    items: {
      105: {
        number: 105,
        title: "item 105",
        html_url: "https://github.com/o/r/issues/105",
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: "human" }
      }
    },
    comments: {},
    dismiss: [],
    dismissed: []
  };
  const state = { pendingReports: [{ key: "scan|boom", operation: "scan", message: "boom" }] };
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(20000)), null, state)
  );
  assert.equal(result.state.budgetExhausted, true);
  assert.ok(result.send, "the queued failure is handed off");
  assert.match(result.send.prompt, /budgetExhausted=true/);
});

test("the poller status reports a failed pass", async () => {
  const { lines } = await pollWithOutput({ searchError: true }, null);
  const status = JSON.parse(lines[lines.length - 1]);
  assert.equal(status.ok, false);
  assert.equal(status.stopped, false);
});


test("poller work limits can be overridden in the deployed payload", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const overrides = { POLLER_NOTIFICATION_PAGE_SIZE: "2", POLLER_MAX_NOTIFICATION_PAGES: "2" };
  const code = renderDefaults(raw.action.code.replace(/\{\{(POLLER_[A-Z_]+):[^}]+\}\}/g, (match, name) => overrides[name] || match));
  const run = new AsyncFunction("tools", "args", "state", code);
  const noise = (id) => ({ id: String(id), unread: true, reason: "subscribed", updated_at: "2026-12-11T09:00:00Z" });
  const fixture = {
    notifications: [[noise(1), noise(2)], [noise(3), noise(4)], [noise(5)]],
    dismiss: []
  };
  const result = await run(toolsFor(fixture), null, null);
  assert.equal(result.state.notifications.page, undefined, "the pagination cursor is gone");
  assert.equal(result.state.notifications.pageSize, undefined);
  assert.deepEqual(
    fixture.calls.filter(c => c.tool === "list_notifications").map(c => [c.request.page, c.request.perPage]),
    [[1, 2], [2, 2]],
    "the page cap bounds the listing"
  );
  assert.equal((fixture.dismissed || []).includes("5"), false, "a thread beyond the page cap stays unread for the next run");
});

test("a second notification page needs budget left for the sweep", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const overrides = { POLLER_NOTIFICATION_PAGE_SIZE: "2", POLLER_MAX_NOTIFICATION_PAGES: "2" };
  const code = renderDefaults(raw.action.code.replace(/\{\{(POLLER_[A-Z_]+):[^}]+\}\}/g, (match, name) => overrides[name] || match));
  const run = new AsyncFunction("tools", "args", "state", code);
  const noise = (id) => ({ id: String(id), unread: true, reason: "subscribed", updated_at: "2026-12-11T09:00:00Z" });
  const fixture = { notifications: [[noise(1), noise(2)], [noise(3), noise(4)]], dismiss: [] };
  // 9.5 seconds for the first page leave less than the sweep reserve: the
  // second page is not requested and the uninspected threads stay unread.
  const result = await withClock((advance) =>
    run(chargeTools(toolsFor(fixture), () => advance(9500)), null, null)
  );
  assert.deepEqual(
    (fixture.calls || []).filter(c => c.tool === "list_notifications").map(c => [c.request.page, c.request.perPage]),
    [[1, 2]],
    "listing stops while the sweep still has a reserve"
  );
  assert.equal(result.state.incomplete.reason, "run budget exhausted");
  assert.equal((fixture.dismissed || []).includes("3"), false, "the unlisted page stays unread");
});


test("empty notification search fallback is opt-in and only applies to an empty first page", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const enabled = new AsyncFunction("tools", "args", "state", renderDefaults(raw.action.code.replace("{{POLLER_SEARCH_ON_EMPTY_NOTIFICATIONS:0}}", "1")));
  const fixture = () => ({ notifications: [], dismiss: [], assigned: [item(71)] });
  const disabled = await poll(fixture(), null);
  assert.equal(disabled.state.pending.length, 0);
  const empty = await enabled(toolsFor(fixture()), null, null);
  assert.equal(empty.state.pending[0].key, "o/r#71");
  const nonempty = fixture();
  nonempty.notifications = [[{ id: "noise", unread: true, reason: "subscribed", updated_at: "2026-12-11T09:00:00Z" }]];
  assert.equal((await enabled(toolsFor(nonempty), null, null)).state.pending.length, 0);
  // Evidence for the residual discovery gap: a nonempty notification window
  // suppresses the search entirely, so an assignment invisible to
  // notifications (already read or dismissed elsewhere) is not discovered.
  assert.equal(nonempty.calls.filter((call) => call.tool === "search_issues").length, 0);
  const failed = fixture();
  failed.notificationsError = "listing failed";
  assert.equal((await poll(failed, null)).state.pending[0].key, "o/r#71");
});


// The runtime caps a code action at 30 seconds and a timed-out run persists
// nothing, so the poller budgets itself. The tests move a fake clock forward on
// every tool call instead of sleeping, and restore it even when the poller
// throws.
async function withClock(fn) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    return await fn((ms) => { now += ms; });
  } finally {
    Date.now = realNow;
  }
}

// Charge every tool call of `toolset` against the fake clock.
function chargeTools(toolset, charge) {
  for (const namespace of Object.values(toolset)) {
    for (const name of Object.keys(namespace)) {
      const original = namespace[name];
      namespace[name] = async (...callArgs) => {
        charge();
        return original(...callArgs);
      };
    }
  }
  return toolset;
}

test("an exhausted run budget stops the sweep and keeps the rest for the next run", async () => {
  const numbers = [101, 102, 103];
  const fixture = {
    notifications: [numbers.map((number) => ({
      id: String(number),
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item " + number, type: "Issue", url: "https://api.github.com/repos/o/r/issues/" + number }
    }))],
    items: Object.fromEntries(numbers.map((number) => [
      number,
      {
        number,
        title: "item " + number,
        html_url: "https://github.com/o/r/issues/" + number,
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: "human" }
      }
    ])),
    comments: {},
    dismiss: [],
    dismissed: []
  };
  // 3.75 seconds per call: the listing and the first item (read + comments)
  // fit; the second item is read but cannot be tracked.
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(3750)), null, null)
  );
  assert.deepEqual(first.state.pending.map((entry) => entry.key), ["o/r#101"]);
  assert.ok(first.state.notifications.ack["101"]);
  assert.equal(first.state.notifications.ack["102"], undefined, "a deferred thread is not acknowledged");
  assert.equal(first.state.seen["o/r#102"], undefined, "a deferred item is not cached as seen");
  assert.deepEqual(fixture.dismissed, [], "nothing is marked read while its queue is not durable");
  assert.equal(first.send, undefined);

  // The next run continues where the cut one stopped: the acknowledgement is
  // applied and the remaining threads are queued.
  const second = await poll(fixture, first.state);
  assert.deepEqual(fixture.dismissed, ["101"]);
  assert.deepEqual(second.state.pending.map((entry) => entry.key).sort(), ["o/r#101", "o/r#102", "o/r#103"]);
  assert.equal(first.state.incomplete.reason, "run budget exhausted");
  assert.equal(first.state.budgetExhausted, true);
  assert.equal(first.state.runBudgetMs, 15000);
  assert.ok(first.state.lastRunDurationMs >= 15000);
  assert.equal(second.state.incomplete, undefined, "the next complete pass clears the marker");
  assert.equal(second.state.budgetExhausted, false, "the next complete pass records a fresh value");
});

test("a budget-cut run keeps the previous queue instead of pruning it", async () => {
  const previous = {
    seen: {},
    pending: [{
      key: "o/r#99",
      number: 99,
      stamp: "2026-12-11T10:00:00Z",
      url: "https://github.com/o/r/issues/99",
      title: "old",
      repo: "o/r",
      kind: "issue mentioned",
      dispatch: true,
      text: "old"
    }]
  };
  // One call costs more than the whole budget, so the run is cut short before
  // it can re-inspect the queued item.
  const cut = await withClock((advance) =>
    runPoller(chargeTools(toolsFor({ notifications: [[]], dismiss: [] }), () => advance(20000)), null, previous)
  );
  assert.deepEqual(cut.state.pending.map((entry) => entry.key), ["o/r#99"], "uninspected work is not pruned");

  // Control: a complete run that did not consult the search keeps it for the
  // bounded retention time instead of pruning work it never inspected.
  const complete = await poll({ notifications: [[]], dismiss: [] }, previous);
  assert.deepEqual(complete.state.pending.map((entry) => entry.key), ["o/r#99"]);
  // Past the retention window it is pruned like any stale entry.
  const expired = await poll({ notifications: [[]], dismiss: [] }, {
    ...previous,
    pending: previous.pending.map((entry) => ({ ...entry, queuedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }))
  });
  assert.deepEqual(expired.state.pending, []);
});

test("a search cut by the budget keeps the review epoch and the scan cursor", async () => {
  const previous = {
    seen: {},
    reviewEpoch: { "o/r#7": true },
    pending: [],
    lastPoll: "2026-12-11T09:00:00Z"
  };
  const fixture = {
    notifications: [],
    notificationsError: "listing failed",
    dismiss: []
  };
  // Eight seconds per call: the failed notification listing and the assigned
  // search fit; review discovery does not.
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(8000)), null, previous)
  );
  // Not observed this run is not the same as no longer outstanding.
  assert.equal(result.state.reviewEpoch["o/r#7"], true);
  // The legacy mention window migrated to the scan cursors and stayed put:
  // the scan did not run in this cut pass.
  assert.equal("lastPoll" in result.state, false, "the legacy field is migrated away");
  assert.equal(result.state.scan.maintainer.cursor, previous.lastPoll);
  assert.equal(result.state.scan.bot.cursor, previous.lastPoll);
});

test("a mention pass cut by the budget keeps the cursor and retries the unprocessed item", async () => {
  const mentionComment = { id: 11, created_at: "2026-12-11T10:05:00Z", user: { login: "human" }, body: "@" + BOT + " look" };
  const fixture = () => ({
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    recentlyUpdated: [item(1), item(2)],
    comments: { 1: [mentionComment], 2: [mentionComment] }
  });
  const previous = { seen: {}, reviewEpoch: {}, pending: [], lastPoll: "2026-12-11T09:00:00Z" };
  // 1.4 seconds per call: the first mention is queued, the second does not fit.
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture()), () => advance(1400)), null, previous)
  );
  assert.equal(first.state.scan.maintainer.cursor, "2026-12-11T10:00:00Z", "the cursor advances only over processed items");
  assert.equal(first.state.scan.maintainer.seen["o/r#1"], "2026-12-11T10:00:00Z|0");
  assert.equal(first.state.scan.maintainer.seen["o/r#2"], undefined, "an unprocessed item is not marked at the boundary");
  assert.deepEqual(first.state.pending.map((entry) => entry.key), ["o/r#1"]);

  // The unprocessed mention is retried and queued on the next pass without
  // re-reading the already inspected boundary item.
  const nextFixture = fixture();
  const second = await poll(nextFixture, first.state);
  assert.deepEqual(second.state.pending.map((entry) => entry.key).sort(), ["o/r#1", "o/r#2"]);
  const commentReads = (nextFixture.calls || []).filter((call) => call.tool === "issue_read" && call.request.method === "get_comments");
  assert.equal(commentReads.filter((call) => call.request.issue_number === 1).length, 0, "the inspected item is not read again");
});

test("a mention whose activity read is cut is deferred without being cached", async () => {
  const fixture = {
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    recentlyUpdated: [item(1)],
    comments: { 1: [{ id: 11, created_at: "2026-12-11T10:05:00Z", user: { login: "human" }, body: "@" + BOT + " look" }] }
  };
  const previous = { seen: {}, reviewEpoch: {}, pending: [], lastPoll: "2026-12-11T09:00:00Z" };
  // 1.75 seconds per call: the mention read starts, the activity read does not.
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(1750)), null, previous)
  );
  assert.deepEqual(result.state.pending, [], "nothing is queued from an incomplete classification");
  assert.equal(result.state.seen["o/r#1"], undefined, "nothing is cached from an incomplete classification");
  assert.equal(result.state.scan.maintainer.cursor, previous.lastPoll, "the cursor stays before the deferred item");
  assert.deepEqual(result.state.scan.maintainer.seen, {});
});

test("the mention scan uses an updated_at cursor instead of an overlap window", async () => {
  const fixture = {
    recentlyUpdated: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [{ ...HUMAN, body: "@" + BOT + " look" }] }
  };
  const result = await poll(fixture, {
    seen: {},
    reviewEpoch: {},
    pending: [],
    lastPoll: "2026-12-11T09:00:00Z"
  });
  const search = (fixture.calls || []).find((call) => call.tool === "search_issues" && /^user:/.test(call.request.query));
  assert.ok(search, "the scan search ran");
  assert.match(search.request.query, /updated:>=2026-12-11T09:00:00Z/, "the cursor is used as-is, not shifted back");
  assert.match(search.request.query, /sort:updated-asc/);
  assert.equal("lastPoll" in result.state, false);
  assert.equal(result.state.scan.maintainer.cursor, "2026-12-11T10:05:00Z");
  assert.equal(result.state.scan.maintainer.seen["o/r#1"], "2026-12-11T10:05:00Z|1");
  assert.equal(result.state.pending.length, 1);
});

test("an item inspected at the scan cursor boundary is not read again", async () => {
  const fixture = () => ({
    recentlyUpdated: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [{ ...HUMAN, body: "@" + BOT + " look" }] }
  });
  const first = await poll(fixture(), { seen: {}, reviewEpoch: {}, pending: [], lastPoll: "2026-12-11T09:00:00Z" });
  assert.equal(first.state.pending.length, 1);
  const nextFixture = fixture();
  const second = await poll(nextFixture, first.state);
  assert.equal(
    (nextFixture.calls || []).filter((call) => call.tool === "issue_read").length,
    0,
    "the inspected item at the cursor boundary costs no MCP read"
  );
  assert.deepEqual(second.state.scan, first.state.scan);
  assert.deepEqual(second.state.pending.map((entry) => entry.key), ["o/r#1"], "queued work is kept until acknowledged");
});

test("a new comment at the scan cursor timestamp is still inspected", async () => {
  const first = await poll({
    recentlyUpdated: [item(2, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 2: [{ ...HUMAN, body: "@" + BOT + " look" }] }
  }, { seen: {}, reviewEpoch: {}, pending: [], lastPoll: "2026-12-11T09:00:00Z" });
  assert.equal(first.state.pending.length, 1);
  const fixture = {
    recentlyUpdated: [item(2, { updated: "2026-12-11T10:05:00Z", comments: 2 })],
    comments: {
      2: [
        { ...HUMAN, body: "@" + BOT + " look" },
        { id: 22, created_at: "2026-12-11T10:05:00Z", user: { login: "human" }, body: "@" + BOT + " again" }
      ]
    }
  };
  const second = await poll(fixture, first.state);
  assert.ok(
    (fixture.calls || []).some((call) => call.tool === "issue_read" && call.request.issue_number === 2),
    "the changed comment count reopens the item at the same timestamp"
  );
  assert.equal(second.state.scan.maintainer.seen["o/r#2"], "2026-12-11T10:05:00Z|2");
});

test("the scan cursor drains a backlog across runs within the budget", async () => {
  const stamps = ["2026-12-11T10:00:00Z", "2026-12-11T10:01:00Z", "2026-12-11T10:02:00Z"];
  const fixture = () => ({
    recentlyUpdated: stamps.map((stamp, index) => item(index + 1, { updated: stamp, comments: 1 })),
    comments: Object.fromEntries(stamps.map((_, index) => [index + 1, [{
      id: 300 + index,
      created_at: stamps[index],
      user: { login: "human" },
      body: "@" + BOT + " look"
    }]]))
  });
  const previous = { seen: {}, reviewEpoch: {}, pending: [], lastPoll: "2026-12-11T09:00:00Z" };
  const firstFixture = fixture();
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(firstFixture), () => advance(1400)), null, previous)
  );
  assert.deepEqual(first.state.pending.map((entry) => entry.key), ["o/r#1", "o/r#2"]);
  assert.equal(first.state.scan.maintainer.cursor, "2026-12-11T10:01:00Z", "the cursor stops after the processed items");
  assert.equal(first.state.scan.maintainer.seen["o/r#3"], undefined);
  const secondFixture = fixture();
  const second = await poll(secondFixture, first.state);
  assert.deepEqual(second.state.pending.map((entry) => entry.key).sort(), ["o/r#1", "o/r#2", "o/r#3"]);
  assert.equal(second.state.scan.maintainer.cursor, "2026-12-11T10:02:00Z");
  assert.ok(
    (secondFixture.calls || []).filter((call) => call.tool === "issue_read").every((call) => call.request.issue_number === 3),
    "already inspected items are not read again"
  );
});

test("discovery rotates across passes with identical slow timings", async () => {
  // Eight seconds per call: the failed notification listing and exactly one
  // search fit in every pass. Restarting from the first search every time
  // would starve the other channels forever.
  let state = null;
  const searched = [];
  for (let pass = 0; pass < 4; pass += 1) {
    const fixture = { notifications: [], notificationsError: "listing failed", dismiss: [] };
    state = (await withClock((advance) =>
      runPoller(chargeTools(toolsFor(fixture), () => advance(8000)), null, state)
    )).state;
    searched.push(fixture.calls.filter((call) => call.tool === "search_issues").map((call) => call.request.query.split(" ")[0]));
  }
  assert.deepEqual(searched, [["assignee:@me"], ["review-requested:@me"], ["author:@me"], ["mentions:@me"]]);
  assert.equal(state.searchCursor, 0, "a full cycle returns to the first channel");
});

test("every reaction skipped by the budget is remembered, not just the first", async () => {
  const numbers = [111, 112, 113];
  const fixture = () => ({
    notifications: [numbers.map((number) => ({
      id: String(number),
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item " + number, type: "Issue", url: "https://api.github.com/repos/o/r/issues/" + number }
    }))],
    items: Object.fromEntries(numbers.map((number) => [
      number,
      {
        number,
        title: "item " + number,
        html_url: "https://github.com/o/r/issues/" + number,
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: "human" }
      }
    ])),
    comments: {},
    dismiss: [],
    dismissed: []
  });
  const firstFixture = fixture();
  // 2.6 seconds per call: two threads are queued, the third is read but
  // deferred, and no budget is left for any reaction.
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(firstFixture), () => advance(2600)), null, null)
  );
  assert.deepEqual(
    (first.state.reactions || []).map((target) => target.key),
    ["o/r#111", "o/r#112"],
    "every marker skipped by the budget is remembered in the state"
  );

  const secondFixture = fixture();
  await poll(secondFixture, first.state);
  assert.deepEqual(
    (secondFixture.reactions || []).map((reaction) => reaction.issue_number).sort(),
    [111, 112, 113],
    "the remembered markers are applied on the next run"
  );
});

test("a deferred marker survives the dispatcher acknowledgement of its entry", async () => {
  const fixture = () => ({
    notifications: [[{
      id: "130",
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item 9", type: "Issue", url: "https://api.github.com/repos/o/r/issues/9" }
    }]],
    items: {
      9: {
        number: 9,
        title: "item 9",
        html_url: "https://github.com/o/r/issues/9",
        updated_at: "2026-12-11T10:05:00Z",
        comments: 1,
        user: { login: "human" }
      }
    },
    comments: { 9: [{ id: 801, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } }] },
    dismiss: [],
    dismissed: []
  });
  // 5 seconds per call: the thread is read and queued, the marker is deferred.
  const firstFixture = fixture();
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(firstFixture), () => advance(5000)), null, null)
  );
  assert.deepEqual((firstFixture.reactions || []), [], "nothing was applied in the cut pass");
  assert.equal(first.state.pending.length, 1);
  assert.deepEqual(first.state.reactions, [{ key: "o/r#9", commentId: 801, source: "comment" }]);
  const entry = first.state.pending[0];

  // The dispatcher delivers and acknowledges the entry before the next poller
  // pass: the entry is pruned, the marker lives in its own state list.
  const secondFixture = {
    notifications: [],
    dismiss: [],
    automations: [{
      name: "dispatcher",
      lastOutput: dispatcherOutput({ "poller-github": { [entry.key]: entry.stamp } })
    }]
  };
  const second = await poll(secondFixture, first.state);
  assert.deepEqual(second.state.pending, [], "the acknowledged entry leaves the queue");
  assert.deepEqual(second.state.reactions, [], "the applied marker leaves the state");
  assert.deepEqual(
    (secondFixture.reactions || []).map((reaction) => reaction.comment_id),
    [801],
    "the marker is applied even though its queue entry is gone"
  );
});

test("a deferred last thread stays unread and is retried on the next run", async () => {
  const numbers = [121, 122, 123];
  const fixture = {
    notifications: [numbers.map((number) => ({
      id: String(number),
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:05:00Z",
      subject: { title: "item " + number, type: "Issue", url: "https://api.github.com/repos/o/r/issues/" + number }
    }))],
    items: Object.fromEntries(numbers.map((number) => [
      number,
      {
        number,
        title: "item " + number,
        html_url: "https://github.com/o/r/issues/" + number,
        updated_at: "2026-12-11T10:05:00Z",
        comments: 0,
        user: { login: "human" }
      }
    ])),
    comments: {},
    dismiss: [],
    dismissed: []
  };
  // 2.4 seconds per call: two threads are queued and the last one is read but
  // deferred, and the loop then ends naturally instead of hitting its guard.
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(2400)), null, null)
  );
  assert.equal(result.state.notifications.ack["123"], undefined, "a deferred thread is not acknowledged");
  assert.ok(!result.state.pending.some((entry) => entry.key === "o/r#123"));
  // The unacknowledged thread is still unread, so the next listing carries it.
  const second = await poll(fixture, result.state);
  assert.ok(second.state.pending.some((entry) => entry.key === "o/r#123"));
});

test("the run budget can be overridden in the deployed payload", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  // Zero is below the reconciler's minimum and exists only to make the
  // substitution observable: every budget check fails deterministically.
  const code = renderDefaults(raw.action.code.replace("{{POLLER_RUN_BUDGET_MS:15000}}", "0"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const fixture = { notifications: [[]], dismiss: [] };
  const result = await run(toolsFor(fixture), null, { reviewEpoch: { "o/r#1": true }, pending: [], seen: {} });
  assert.equal(fixture.calls, undefined, "nothing is even listed");
  assert.equal(result.state.reviewEpoch["o/r#1"], true);
});

test("discovery results survive across passes until they are processed", async () => {
  // Identical slow timings in both passes: six seconds per call. The first
  // pass can search but not process; the second one processes the carried
  // candidate before searching again.
  const fixture = () => ({
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    assigned: [item(1)],
    comments: {}
  });
  const firstFixture = fixture();
  const first = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(firstFixture), () => advance(6000)), null, null)
  );
  assert.deepEqual(first.state.pending, [], "the first pass cannot process the result");
  assert.equal(first.state.discovered.length, 1, "the discovered candidate is carried");

  const secondFixture = fixture();
  const second = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(secondFixture), () => advance(6000)), null, first.state)
  );
  assert.deepEqual(second.state.pending.map((entry) => entry.key), ["o/r#1"], "the carried candidate is queued");
  assert.deepEqual(second.state.discovered, [], "and it leaves the carry queue");
});

test("an unchanged item is not deferred by the budget", async () => {
  const previous = {
    seen: { "o/r#1": { u: "2026-12-11T10:00:00Z", c: 0 } },
    reviewEpoch: {},
    pending: [],
    lastPoll: "2026-12-11T09:00:00Z"
  };
  const fixture = {
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    assigned: [item(1, { pr: true })],
    recentlyUpdated: [item(2, { updated: "2026-12-11T10:00:00Z" })],
    comments: {}
  };
  // 1.8 seconds per call: the listing, the four searches and the scan consume
  // the budget. The unchanged item needs no MCP call, so it must not be
  // deferred - and must not block the mention scan from advancing its cursor.
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(1800)), null, previous)
  );
  assert.equal(result.state.scan.maintainer.cursor, "2026-12-11T10:00:00Z", "an unchanged item does not mark the run incomplete");
});

test("GitHub task policy contains closing keywords but no generic execution or worktree instructions", async () => {
  const result=await poll({assigned:[item(81)]},null);
  const entry=result.state.pending[0];
  assert.equal(entry.contractVersion,3);
  assert.match(result.state.policy,/Closes #N/);
  assert.match(result.state.policy,/Closes owner\/repo#N/);
  assert.match(result.state.policy,/Refs #N/);
  assert.match(result.state.policy,/Address every actionable review finding, including automated ones/);
  assert.match(result.state.policy,/reply in the corresponding GitHub review thread/);
  assert.match(result.state.policy,/Informational comments and reviews without actionable findings do not require a reply/);
  assert.doesNotMatch(result.state.policy,/worktree|DISPATCH:COMPLETED|Execution contract:/);
});
test("every MCP tool reference in the deployed GitHub poller is static", () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code);
  // The automation API resolves tool references statically: a literal bracket
  // access like tools["github"].x is accepted, a dynamic one like tools[name].x
  // is rejected with HTTP 400 and the automation is never replaced.
  assert.doesNotMatch(code, /tools\[\s*[A-Za-z_$]/);
  assert.match(code, /tools\["github"\]\./);
});
test("review request carries a deliverable v3 prompt",async()=>{
  const result=await poll({reviews:[item(82,{pr:true})]},null);
  const entry=result.state.pending[0];
  assert.equal(entry.kind,"PR review requested");
  assert.equal(entry.ticketType,"pr");
  assert.equal(entry.contractVersion,3);
  assert.equal(entry.dispatch,true);
  assert.match(entry.text,/PR review requested/);
  assert.match(result.state.policy,/GitHub task instructions:/);
});
test("legacy queue migration preserves task identity, stamp and event even on search failure",async()=>{
  const first=await poll({assigned:[item(83)],comments:{83:[HUMAN]}},null);
  const current=first.state.pending[0];
  const legacy={...current,text:"old mixed policy and worktree fallback"};
  delete legacy.contractVersion;
  delete legacy.ticketType;
  const result=await poll({searchError:true},{...first.state,pending:[legacy]});
  const entry=result.state.pending[0];
  assert.equal(entry.key,legacy.key);
  assert.equal(entry.stamp,legacy.stamp);
  assert.deepEqual(entry.event,legacy.event);
  assert.equal(entry.contractVersion,3);
  assert.equal(entry.ticketType,"issue");
  assert.doesNotMatch(entry.text,/old mixed policy|worktree/);
  assert.match(result.state.policy,/Closes #N/);
});
test("a PR is classified from its own MCP field even with an unusual URL",async()=>{
  const pull={...item(84,{pr:true}),html_url:"https://example.test/o/r/tickets/84"};
  const first=await poll({assigned:[pull],comments:{84:[HUMAN]}},null);
  assert.equal(first.state.pending[0].ticketType,"pr");
  assert.equal(first.state.pending[0].kind,"PR assigned");
  // An explicit type label is also honoured when pull_request is absent.
  const typed={...item(85),html_url:"https://example.test/o/r/tickets/85",issue_type:"PullRequest"};
  const second=await poll({assigned:[typed],comments:{85:[HUMAN]}},null);
  assert.equal(second.state.pending[0].ticketType,"pr");
  assert.equal(second.state.pending[0].kind,"PR assigned");
});
test("an existing queued entry takes its ticket type from the item MCP field without changing its prompt",async()=>{
  const pull={...item(86,{pr:true}),html_url:"https://example.test/o/r/tickets/86"};
  const first=await poll({assigned:[pull],comments:{86:[HUMAN]}},null);
  const legacy={...first.state.pending[0],kind:"issue mentioned",text:"old prompt kept"};
  delete legacy.ticketType;
  // The item is unchanged in this pass: no new entry is built, only its own
  // MCP field corrects the type of the retained one.
  const result=await poll({assigned:[pull]},{...first.state,pending:[legacy]});
  const entry=result.state.pending[0];
  assert.equal(entry.key,legacy.key);
  assert.equal(entry.stamp,legacy.stamp);
  assert.deepEqual(entry.event,legacy.event);
  assert.equal(entry.text,"old prompt kept");
  assert.equal(entry.ticketType,"pr");
});
test("a notification target takes its ticket type from the issue MCP field",async()=>{
  const fixture={
    notifications:[[{
      id:"57",
      unread:true,
      reason:"assign",
      updated_at:"2026-12-11T10:05:00Z",
      subject:{title:"item 93",type:"Issue",url:"https://api.github.com/repos/o/r/issues/93"}
    }]],
    items:{
      93:{
        number:93,
        title:"item 93",
        html_url:"https://example.test/o/r/tickets/93",
        updated_at:"2026-12-11T10:05:00Z",
        comments:0,
        user:{login:"human"},
        pull_request:{url:"https://api.github.com/repos/o/r/pulls/93"}
      }
    },
    dismiss:[]
  };
  const result=await poll(fixture,null);
  const entry=result.state.pending[0];
  assert.equal(entry.ticketType,"pr");
  assert.equal(entry.kind,"PR assigned");
});

// ---- output budget ---------------------------------------------------------

// UTF-8 bytes of the complete automation result, the unit the runtime limits.
function outputBytes(result) {
  return Buffer.byteLength(JSON.stringify(result), "utf8");
}

// Queued entries are pruned once their queuedAt is older than the poller's
// pending TTL (7 days). A fixed date would make these tests fail on a later
// day, so the shared stamp stays recent for the whole run.
const QUEUED_STAMP = new Date(Date.now() - 60 * 60 * 1000).toISOString();

// A v3 queue entry, self-contained like the poller writes it.
function queuedEntry(number, overrides) {
  const repo = "o/r";
  const stamp = QUEUED_STAMP;
  return {
    key: repo + "#" + number,
    number,
    stamp,
    url: "https://github.com/" + repo + "/issues/" + number,
    title: "item " + number,
    repo,
    kind: "issue assigned",
    author: "human",
    event: { at: stamp, author: "human", id: number, source: "comment" },
    dispatch: true,
    commentId: number,
    commentSource: "comment",
    directory: "/srv/github.com/" + repo,
    queuedAt: stamp,
    contractVersion: 3,
    ticketType: "issue",
    text: "- [issue assigned] item " + number + ": https://github.com/" + repo + "/issues/" + number + " [opened by human]",
    ...overrides
  };
}

test("the complete result stays inside the automation output budget", async () => {
  const seen = {};
  for (let index = 0; index < 500; index += 1) {
    seen["owner/repository-with-a-long-name#" + index] = {
      u: "2026-12-11T10:00:00Z",
      c: index,
      e: "2026-12-11T10:00:00Z|some-human-login"
    };
  }
  const reported = {};
  for (let index = 0; index < 100; index += 1) reported["operation " + index + "|" + "x".repeat(300)] = "2026-12-11T10:00:00Z";
  const state = {
    seen,
    reported,
    discovered: Array.from({ length: 50 }, (_, index) => ({ kind: "issue assigned", item: item(index + 1) })),
    notifications: {
      seen: Object.fromEntries(Array.from({ length: 300 }, (_, index) => [String(index), "2026-12-11T10:00:00Z"])),
      ack: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [String(index), {
        key: "o/r#" + index,
        stamp: "2026-12-11T10:00:00Z",
        attempts: 2,
        lastError: "d".repeat(300)
      }]))
    },
    pending: []
  };
  const result = await poll({}, state);
  assert.ok(outputBytes(result) <= 32000, "the result is " + outputBytes(result) + " bytes");
  // The error return spreads the previous state: it must be fitted too.
  const failed = await poll({ searchError: true }, JSON.parse(JSON.stringify(state)));
  assert.ok(outputBytes(failed) <= 32000, "the error result is " + outputBytes(failed) + " bytes");
});

test("the output budget counts UTF-8 bytes, not UTF-16 code units", async () => {
  const multibyte = "тикет ".repeat(100);
  const state = {
    seen: { ["o/r#" + multibyte]: { u: "2026-12-11T10:00:00Z", c: 0, e: multibyte } },
    reported: { ["operation|" + multibyte]: "2026-12-11T10:00:00Z" },
    pendingReports: [{ key: "operation|" + multibyte, operation: "operation", message: multibyte, context: multibyte }],
    pending: [queuedEntry(1, { title: multibyte, text: multibyte })]
  };
  const result = await poll({ notifications: [], dismiss: [] }, state);
  assert.ok(outputBytes(result) <= 32000, "the result is " + outputBytes(result) + " bytes");
  assert.ok(JSON.stringify(result).length < outputBytes(result), "multibyte text makes bytes exceed code units");
});

test("the queue applies backpressure instead of growing past its budget", async () => {
  const pending = Array.from({ length: 45 }, (_, index) => queuedEntry(index + 1));
  const result = await poll({ assigned: [item(500)], comments: { 500: [HUMAN] } }, { pending, seen: {} });
  assert.equal(result.state.pending.length, pending.length, "existing work is kept");
  assert.equal(result.state.pending.some((entry) => entry.key === "o/r#500"), false, "new work is deferred");
  assert.equal(result.state.seen["o/r#500"], undefined, "a deferred item is not cached as seen");
  assert.equal(result.state.incomplete.reason, "queue admission budget full");
  assert.ok(outputBytes(result) <= 32000, "the result is " + outputBytes(result) + " bytes");

  // The dispatcher drained work: the deferred item is admitted on the next pass.
  const drained = { ...result.state, pending: result.state.pending.slice(0, 5) };
  const next = await poll({ assigned: [item(500)], comments: { 500: [HUMAN] } }, drained);
  assert.ok(next.state.pending.some((entry) => entry.key === "o/r#500"), "deferred work is retried, not lost");
  assert.ok(next.state.seen["o/r#500"], "the admitted item is cached");
  assert.equal(next.state.incomplete, undefined, "admitted work clears the marker");
});

test("a full queue leaves its notification unread and unacknowledged", async () => {
  const pending = Array.from({ length: 45 }, (_, index) => queuedEntry(index + 1));
  const fixture = {
    notifications: [[{
      id: "1234",
      unread: true,
      reason: "assign",
      updated_at: "2026-12-11T10:00:00Z",
      subject: { title: "late", type: "Issue", url: "https://api.github.com/repos/o/r/issues/777" }
    }]],
    items: { 777: { number: 777, title: "late", html_url: "https://github.com/o/r/issues/777", updated_at: "2026-12-11T10:00:00Z", comments: 0, user: { login: "human" } } },
    dismiss: [],
    dismissed: []
  };
  const result = await poll(fixture, { pending, seen: {}, notifications: { seen: {}, ack: {} } });
  assert.deepEqual(fixture.dismissed, [], "nothing is marked read before its work is durable");
  assert.equal(result.state.notifications.ack["1234"], undefined, "the deferred thread is not acknowledged");
});

test("a v2 entry migrates to v3 without changing identity, stamp or event", async () => {
  const fixture = { assigned: [item(90, { updated: "2026-12-11T10:00:00Z" })], comments: { 90: [HUMAN] } };
  const first = await poll(fixture, null);
  const current = first.state.pending[0];
  // The deployed v2 shape: the policy is repeated inside the entry text.
  const v2 = { ...current, contractVersion: 2, text: current.text + "\n\n" + first.state.policy };
  const result = await poll(fixture, { ...first.state, pending: [v2], policy: undefined });
  const entry = result.state.pending[0];
  assert.equal(entry.contractVersion, 3);
  assert.equal(entry.key, v2.key);
  assert.equal(entry.stamp, v2.stamp);
  assert.deepEqual(entry.event, v2.event);
  assert.equal(entry.text, current.text, "only the repeated policy is removed");
  assert.equal(result.state.policy, first.state.policy, "the policy is stored once");
});

test("a v2 entry with a different policy keeps its complete prompt", async () => {
  const fixture = { assigned: [item(91, { updated: "2026-12-11T10:00:00Z" })], comments: { 91: [HUMAN] } };
  const first = await poll(fixture, null);
  const legacy = { ...first.state.pending[0], contractVersion: 2, text: "an older mixed policy and worktree fallback" };
  const result = await poll(fixture, { ...first.state, pending: [legacy], policy: undefined });
  assert.equal(result.state.pending[0].contractVersion, 2);
  assert.equal(result.state.pending[0].text, legacy.text);
});

test("a legacy v2 queue is compacted on migration without losing an entry", async () => {
  const seed = await poll({}, null);
  const policy = seed.state.policy;
  // The deployed v2 shape: every queued entry repeats the whole policy, so a
  // modest queue alone is far above the runtime limit.
  const pending = Array.from({ length: 20 }, (_, index) => queuedEntry(index + 1, {
    contractVersion: 2,
    text: "legacy prompt " + (index + 1) + "\n\n" + policy
  }));
  const legacyBytes = Buffer.byteLength(JSON.stringify({ pending, seen: {} }), "utf8");
  assert.ok(legacyBytes > 32768, "the legacy state is oversized (" + legacyBytes + " bytes)");

  // A notification-only pass touches no search and keeps the queue.
  const result = await poll({ notifications: [], dismiss: [] }, { pending, seen: {}, policy: undefined });
  assert.equal(result.state.pending.length, pending.length, "no queued entry is discarded");
  assert.equal(result.state.pending.every((entry) => entry.contractVersion === 3), true, "each entry is compacted");
  assert.equal(result.state.pending[0].text, "legacy prompt 1", "the repeated policy is removed from the prompt");
  assert.equal(result.state.policy, policy, "the policy is stored once");
  assert.ok(outputBytes(result) <= 32000, "the migrated result is " + outputBytes(result) + " bytes");
});

test("a long failure backlog is handed off without being dropped", async () => {
  let state = {
    pendingReports: Array.from({ length: 20 }, (_, index) => ({
      key: "operation " + index + "|" + "boom ".repeat(80),
      operation: "operation " + index,
      message: "boom ".repeat(80),
      context: "context ".repeat(60)
    }))
  };
  const delivered = [];
  for (let run = 0; run < 24; run += 1) {
    const result = await poll({ notifications: [], dismiss: [] }, state);
    assert.ok(outputBytes(result) <= 32000, "run " + run + " is " + outputBytes(result) + " bytes");
    if (result.send) delivered.push(result.send.prompt);
    state = result.state;
  }
  assert.equal(state.pendingReports.length, 0, "every queued report is delivered");
  assert.equal(new Set(delivered).size, delivered.length, "no report is repeated");
});

test("the output budget never trades undelivered work for a smaller state", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const base = {
    policy: "GitHub task instructions:\n" + "p".repeat(1200),
    pending: [queuedEntry(1), queuedEntry(2)],
    seen: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [
      "o/r#" + index,
      { u: "2026-12-11T10:00:00Z", c: 0, e: "2026-12-11T10:00:00Z|human" }
    ])),
    pendingReports: [{
      key: "operation|boom",
      operation: "operation",
      message: "boom ".repeat(40),
      context: "context ".repeat(20)
    }]
  };
  for (const budget of [1800, 2200, 2600, 3000, 3400]) {
    const code = renderDefaults(raw.action.code.replace(
      "const OUTPUT_BUDGET_BYTES = 32000;",
      "const OUTPUT_BUDGET_BYTES = " + budget + ";"
    ));
    const run = new AsyncFunction("tools", "args", "state", code);
    const state = JSON.parse(JSON.stringify(base));
    const before = JSON.stringify(state);
    const lines = [];
    const saved = { log: console.log, error: console.error };
    console.log = (...parts) => lines.push(parts.join(" "));
    console.error = (...parts) => lines.push(parts.join(" "));
    let result;
    try {
      result = await run(toolsFor({ notifications: [], dismiss: [] }), null, state);
    } finally {
      console.log = saved.log;
      console.error = saved.error;
    }
    const bytes = outputBytes(result);
    // The invariant is unconditional: the runtime never receives an oversized
    // value. When the state cannot be represented, the automation stops and
    // returns no state at all - the runtime keeps the previous one untouched.
    assert.ok(bytes <= budget, "budget " + budget + ": " + bytes + " bytes");
    if (result.state === undefined) {
      assert.equal(result.done, true, "the automation stops explicitly");
      assert.match(result.send.prompt, /automation stopped/);
      assert.equal(JSON.stringify(state), before, "nothing is dropped or acknowledged");
      // A deliberate stop is not a failed pass: the dispatcher must not report it
      // as one.
      const status = JSON.parse(lines[lines.length - 1]);
      assert.equal(status.stopped, true);
      assert.equal(status.ok, true);
    } else {
      assert.equal(result.state.pending.length, base.pending.length, "the queue is intact");
      assert.equal(
        result.state.pendingReports.length + (result.send ? 1 : 0),
        base.pendingReports.length,
        "the report is still queued or in the handoff"
      );
    }
  }
});

test("a replacement that would grow the queue past its budget is deferred", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const oldEntry = queuedEntry(1, { title: "old" });
  const queueBytes = Buffer.byteLength(JSON.stringify([oldEntry]), "utf8");
  const code = renderDefaults(raw.action.code.replace(
    "const QUEUE_BUDGET_BYTES = 20000;",
    "const QUEUE_BUDGET_BYTES = " + (queueBytes + 50) + ";"
  ));
  const run = new AsyncFunction("tools", "args", "state", code);
  // A much longer title for the same ticket: the replacement would not fit.
  const longer = item(1, { updated: "2026-12-12T10:00:00Z" });
  longer.title = "x".repeat(300);
  const result = await run(toolsFor({ assigned: [longer], comments: { 1: [HUMAN] } }), null, { pending: [oldEntry], seen: {} });
  assert.equal(result.state.pending[0].title, "old", "the old pending entry is preserved");
  assert.equal(result.state.pending[0].stamp, oldEntry.stamp);
  assert.equal(result.state.seen["o/r#1"], undefined, "the deferred event does not advance the seen stamp");
});

test("a queued v3 entry keeps the policy it was queued under across a policy update", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const original = renderDefaults(raw.action.code);
  const first = await new AsyncFunction("tools", "args", "state", original)(
    toolsFor({ assigned: [item(1)], comments: { 1: [HUMAN] } }),
    null,
    null
  );
  const entry = first.state.pending[0];
  assert.ok(entry.policyId, "the entry references its policy");

  // A new deployment with an updated policy text.
  const updatedPolicy = first.state.policy.replace("GitHub task instructions:", "Updated GitHub task instructions:");
  const updated = original.replace(JSON.stringify(first.state.policy), JSON.stringify(updatedPolicy));
  const second = await new AsyncFunction("tools", "args", "state", updated)(
    toolsFor({ assigned: [item(1)], comments: { 1: [HUMAN] } }),
    null,
    first.state
  );
  assert.equal(second.state.policy, updatedPolicy, "the new policy is current");
  assert.equal(second.state.policies[entry.policyId], first.state.policy, "the old policy stays for the queued entry");
  assert.equal(second.state.pending[0].policyId, entry.policyId, "the queued entry is not rewritten");
});

test("review-request epochs survive output-budget pressure", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replace("const OUTPUT_BUDGET_BYTES = 32000;", "const OUTPUT_BUDGET_BYTES = 3000;"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const seen = {};
  for (let index = 0; index < 200; index += 1) {
    seen["o/r#" + index] = { u: "2026-12-11T10:00:00Z", c: 0, e: "2026-12-11T10:00:00Z|human" };
  }
  // The review search observes the outstanding request this pass.
  const result = await run(toolsFor({ notifications: [], notificationsError: "listing failed", dismiss: [], reviews: [item(7, { pr: true })] }), null, {
    seen,
    pending: [],
    reviewEpoch: { "o/r#7": true }
  });
  // Forgetting an outstanding request would make it look new on the next pass.
  assert.equal(result.state.reviewEpoch["o/r#7"], true);
});

test("a persisted invitation state is migrated away without losing queued or tracked work", async () => {
  const policyId = "0123456789abcdef";
  const policyText = "GitHub task instructions:\n- an older policy";
  const pending = [queuedEntry(1, { policyId, queuedAt: new Date().toISOString() })];
  const legacy = {
    // The obsolete invitation reconciliation state, as an earlier poller
    // persisted it.
    invitations: { "7": { attempts: 3, lastError: "hiccup", nextAttemptAt: "2026-12-11T10:00:00Z" } },
    invitationsError: "backend unavailable",
    pending,
    seen: { "o/r#9": { u: "2026-12-11T10:00:00Z", c: 0, e: "2026-12-11T10:00:00Z|human" } },
    reviewEpoch: { "o/r#8": true },
    discovered: [{ kind: "issue assigned", item: item(11) }],
    searchCursor: 2,
    lastPoll: "2026-12-11T09:00:00Z",
    policy: "a previous policy text",
    policies: { [policyId]: policyText },
    notifications: {
      seen: { "10": "2026-12-11T10:00:00Z" },
      ack: { "11": { key: "o/r#1", stamp: "2026-12-11T10:00:00Z", attempts: 0 } },
      page: 1,
      pageSize: 3
    },
    reported: { "aaaaaaaaaaaaaaaa": "2026-12-11T10:00:00Z" },
    pendingReports: [{ h: "bbbbbbbbbbbbbbbb", operation: "operation", message: "boom" }]
  };
  const fixture = {
    notifications: [[{ id: "10", unread: false, updated_at: "2026-12-11T10:00:00Z" }]],
    dismiss: []
  };
  // One call already costs more than the whole run budget: the pass is cut
  // right after the listing, so every section it did not inspect is kept and
  // the migration can be checked on all of them at once.
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(16000)), null, legacy)
  );
  assert.equal("invitations" in result.state, false, "the invitation tracking is dropped");
  assert.equal("invitationsError" in result.state, false, "the invitation error is dropped");
  assert.deepEqual(result.state.pending, pending, "queued work and its identity are kept");
  assert.deepEqual(result.state.seen, legacy.seen, "the seen cache is kept");
  assert.deepEqual(result.state.reviewEpoch, legacy.reviewEpoch, "the review epoch is kept");
  assert.equal(result.state.discovered.length, 1, "the carried discovery candidate is kept");
  assert.equal(result.state.discovered[0].item.number, 11);
  assert.equal(result.state.searchCursor, 2, "the discovery cursor is kept");
  assert.equal("lastPoll" in result.state, false, "the legacy mention window is migrated");
  assert.equal(result.state.scan.maintainer.cursor, legacy.lastPoll, "the maintainer scan cursor keeps the legacy position");
  assert.equal(result.state.scan.bot.cursor, legacy.lastPoll, "the bot scan cursor keeps the legacy position");
  assert.deepEqual(result.state.policies, { [policyId]: policyText }, "the queued entry keeps its policy fingerprint");
  assert.deepEqual(result.state.notifications.ack, legacy.notifications.ack, "the notification acknowledgement is kept");
  assert.equal(result.state.notifications.seen["10"], legacy.notifications.seen["10"], "the notification seen stamp is kept");
  assert.equal("page" in result.state.notifications, false, "the obsolete notification pagination cursor is dropped");
  assert.equal("pageSize" in result.state.notifications, false, "the obsolete notification page size is dropped");
  assert.ok(result.state.reported["aaaaaaaaaaaaaaaa"], "the delivered report fingerprints are kept");
  assert.equal(result.state.pendingReports.length + (result.send ? 1 : 0), 1, "the queued report is kept or handed off");
});

test("a notification acknowledgement lost to pressure is re-derived, never falsely marked read", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replace("const OUTPUT_BUDGET_BYTES = 32000;", "const OUTPUT_BUDGET_BYTES = 2600;"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const thread = {
    id: "10",
    unread: true,
    reason: "assign",
    updated_at: "2026-12-11T10:05:00Z",
    subject: { title: "item 1", type: "Issue", url: "https://api.github.com/repos/o/r/issues/1" }
  };
  const fixture = {
    notifications: [[thread]],
    items: { 1: { number: 1, title: "item 1", html_url: "https://github.com/o/r/issues/1", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } } },
    comments: { 1: [{ id: 5, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } }] },
    dismiss: [],
    dismissed: []
  };
  const previous = {
    seen: {},
    pending: [],
    notifications: { seen: { "10": "2026-12-11T10:00:00Z" } }
  };
  const result = await run(toolsFor(fixture), null, previous);
  // The ack is created by this pass, so the thread must not be dismissed
  // before that state is durable - whether or not the ack survives the fit.
  assert.deepEqual(fixture.dismissed, []);
  assert.ok(result.state.pending.some((entry) => entry.key === "o/r#1"), "the queued work is kept");
  if (result.state.notifications.ack["10"]) {
    assert.equal(result.state.notifications.ack["10"].stamp, "2026-12-11T10:05:00Z");
  }
});

test("a discovery candidate trimmed by the budget is rediscovered instead of lost", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replace("const DISCOVERED_BUDGET_BYTES = 3000;", "const DISCOVERED_BUDGET_BYTES = 0;"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const fixture = () => ({
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    assigned: [item(42)],
    comments: {}
  });
  // Six seconds per call: the search fits, the tracking does not, so the
  // candidate is carried - and then trimmed by the zero discovery budget.
  const firstFixture = fixture();
  const first = await withClock((advance) =>
    run(chargeTools(toolsFor(firstFixture), () => advance(6000)), null, null)
  );
  assert.deepEqual(first.state.discovered, [], "nothing is carried when it cannot fit");
  assert.equal(Number.isInteger(first.state.searchCursor), true, "the discovery cursor is kept");
  // The search channel runs again and finds the same open item.
  const second = await poll(fixture(), first.state);
  assert.ok(second.state.pending.some((entry) => entry.key === "o/r#42"), "the item is queued on rediscovery");
});

// ---- GitHub rate limits ----------------------------------------------------

test("a rate-limited notification listing backs off without reporting or falling back", async () => {
  const fixture = {
    notifications: [],
    notificationsError: "Request failed with status code 429: Too Many Requests",
    dismiss: [],
    assigned: [item(1)]
  };
  await withClock(async () => {
    const now = Date.now();
    const { result, lines } = await pollWithOutput(fixture, null);
    assert.equal(result.send, undefined, "a rate limit is not reported as a failure");
    assert.equal(result.state.rateLimit.attempts, 1);
    assert.equal(result.state.rateLimit.nextAttemptAt, new Date(now + 5 * 60 * 1000).toISOString());
    assert.match(result.state.rateLimit.lastError, /429/);
    assert.equal(
      (fixture.calls || []).filter((call) => call.tool === "search_issues").length,
      0,
      "no useless search fallback while rate limited"
    );
    const status = JSON.parse(lines[lines.length - 1]);
    assert.equal(status.ok, true, "a backed-off pass is not a failed pass");
  });
});

test("a backed-off rate limit skips GitHub calls until the retry time", async () => {
  const fixture = { notifications: [[]], dismiss: [], assigned: [item(1)] };
  await withClock(async (advance) => {
    const now = Date.now();
    const state = {
      pending: [],
      seen: {},
      notifications: { seen: {}, ack: {} },
      rateLimit: { attempts: 2, nextAttemptAt: new Date(now + 60 * 1000).toISOString(), lastError: "429" }
    };
    const skipped = await poll(fixture, state);
    assert.equal(fixture.calls, undefined, "no GitHub MCP call is made during backoff");
    assert.equal(skipped.send, undefined);
    assert.equal(skipped.state.rateLimit.attempts, 2);
    assert.equal(skipped.state.rateLimit.nextAttemptAt, state.rateLimit.nextAttemptAt);

    // Past the deadline the pass polls normally and clears the backoff.
    advance(61 * 1000);
    const recovered = await poll(fixture, skipped.state);
    assert.ok((fixture.calls || []).some((call) => call.tool === "list_notifications"));
    assert.equal(recovered.state.rateLimit, null);
  });
});

test("a secondary rate limit MCP error envelope starts the backoff", async () => {
  const fixture = {
    notifications: [],
    notificationsEnvelopeError: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
    dismiss: [],
    assigned: [item(1)]
  };
  const result = await poll(fixture, null);
  assert.equal(result.send, undefined);
  assert.equal(result.state.rateLimit.attempts, 1);
  assert.match(result.state.rateLimit.lastError, /secondary rate limit/i);
  assert.equal((fixture.calls || []).filter((call) => call.tool === "search_issues").length, 0);
});

test("a rate limit during search stops further search channels and keeps progress", async () => {
  const fixture = { notifications: [], notificationsError: "listing failed", dismiss: [], assigned: [item(1)] };
  const tools = toolsFor(fixture);
  let searchCalls = 0;
  tools.github.search_issues = async () => {
    searchCalls += 1;
    return mcpError("API rate limit exceeded for user ID 1");
  };
  const result = await runPoller(tools, null, { pending: [], seen: {}, lastPoll: "2026-12-11T09:00:00Z" });
  assert.equal(searchCalls, 1, "only the first search call is made");
  assert.equal(result.state.rateLimit.attempts, 1);
  assert.equal(result.state.lastPoll, undefined, "the legacy wall-clock window is migrated away");
  assert.ok(Object.values(result.state.scan || {}).some((entry) => entry && entry.cursor === "2026-12-11T09:00:00Z"), "the mention window is preserved as a scan cursor");
  assert.equal(result.send && /rate limit/i.test(result.send.prompt), false, "the rate limit is not reported as a failure");
});

test("a rate limit while reading activity defers the item without other calls", async () => {
  const fixture = { assigned: [item(1, { pr: true })], comments: {} };
  const tools = toolsFor(fixture);
  let issueReads = 0;
  let pullReads = 0;
  tools.github.issue_read = async () => {
    issueReads += 1;
    return mcpError("429 Too Many Requests");
  };
  tools.github.pull_request_read = async () => {
    pullReads += 1;
    return {};
  };
  const result = await runPoller(tools, null, { pending: [], seen: {}, lastPoll: "2026-12-11T09:00:00Z" });
  assert.equal(issueReads, 1, "the first rate-limited read stops the activity read");
  assert.equal(pullReads, 0, "no further PR reads are attempted");
  assert.deepEqual(result.state.pending, [], "nothing is queued from an incomplete classification");
  assert.equal(result.state.seen["o/r#1"], undefined, "nothing is cached from an incomplete classification");
  assert.equal(result.state.rateLimit.attempts, 1);
});

test("the rate limit backoff grows exponentially and stays bounded", async () => {
  await withClock(async () => {
    let state = { pending: [], seen: {} };
    const attempts = [];
    const delays = [];
    for (let index = 0; index < 8; index += 1) {
      if (state.rateLimit) {
        state = {
          ...state,
          rateLimit: { ...state.rateLimit, nextAttemptAt: new Date(Date.now() - 1000).toISOString() }
        };
      }
      const now = Date.now();
      const result = await poll({
        notifications: [],
        notificationsEnvelopeError: "429 Too Many Requests",
        dismiss: []
      }, state);
      state = result.state;
      attempts.push(state.rateLimit.attempts);
      delays.push(Date.parse(state.rateLimit.nextAttemptAt) - now);
    }
    assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6, 6, 6]);
    assert.deepEqual(delays, [
      5 * 60 * 1000,
      10 * 60 * 1000,
      20 * 60 * 1000,
      40 * 60 * 1000,
      60 * 60 * 1000,
      60 * 60 * 1000,
      60 * 60 * 1000,
      60 * 60 * 1000
    ]);
  });
});

// ---- focused contracts: dedup, ack retry, migration, budget, output fit ----

test("an item found by several search channels is queued once under the first kind", async () => {
  const fixture = {
    assigned: [item(50)],
    authored: [item(50)],
    mentioned: [item(50)],
    comments: { 50: [HUMAN] }
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 1, "the item is queued once");
  assert.equal(result.state.pending[0].key, "o/r#50");
  assert.equal(result.state.pending[0].kind, "issue assigned", "the first channel wins");
  assert.equal((fixture.reactions || []).length, 1, "the marker is added once");
});

test("duplicate notification threads for one item queue one entry and acknowledge both", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = {
    notifications: [[
      { id: "51", unread: true, reason: "assign", updated_at: stamp, subject: { title: "item 51", type: "Issue", url: "https://api.github.com/repos/o/r/issues/51" } },
      { id: "52", unread: true, reason: "mention", updated_at: stamp, subject: { title: "item 51", type: "Issue", url: "https://api.github.com/repos/o/r/issues/51" } }
    ]],
    items: { 51: { number: 51, title: "item 51", html_url: "https://github.com/o/r/issues/51", updated_at: stamp, comments: 0, user: { login: "human" } } },
    dismiss: []
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 1, "the item is queued once");
  assert.equal(result.state.pending[0].key, "o/r#51");
  assert.ok(result.state.notifications.ack["51"], "the first thread is acknowledged");
  assert.ok(result.state.notifications.ack["52"], "the duplicate thread is acknowledged too");
  assert.equal((fixture.reactions || []).length, 1, "the marker is added once");
});

test("a notification already seen at the same stamp is swept without reading its item", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = {
    notifications: [[
      { id: "53", unread: true, reason: "assign", updated_at: stamp, subject: { title: "item 53", type: "Issue", url: "https://api.github.com/repos/o/r/issues/53" } }
    ]],
    dismiss: [],
    dismissed: []
  };
  const result = await poll(fixture, { notifications: { seen: { "53": stamp }, ack: {} }, pending: [], seen: {} });
  assert.deepEqual(fixture.dismissed, ["53"], "the known thread is marked read");
  assert.deepEqual(result.state.pending, [], "no work is queued again");
  assert.equal(result.state.notifications.seen["53"], stamp);
  assert.equal(result.send, undefined, "the item is not read or reported");
});

test("a failed notification acknowledgement is retried until it succeeds", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = () => ({
    notifications: [[{ id: "60", unread: true, reason: "assign", updated_at: stamp, subject: { title: "item 60", type: "Issue", url: "https://api.github.com/repos/o/r/issues/60" } }]],
    items: { 60: { number: 60, title: "item 60", html_url: "https://github.com/o/r/issues/60", updated_at: stamp, comments: 0, user: { login: "human" } } },
    dismiss: [],
    dismissed: []
  });
  const first = await poll(fixture(), null);
  assert.ok(first.state.notifications.ack["60"]);

  const retryFixture = fixture();
  retryFixture.dismissFailures = { "60": 1 };
  const retry = await poll(retryFixture, first.state);
  assert.ok(retry.state.notifications.ack["60"], "the acknowledgement is kept for a retry");
  assert.equal(retry.state.notifications.ack["60"].attempts, 1);
  assert.match(retry.state.notifications.ack["60"].lastError, /dismiss failed/);
  assert.deepEqual(retryFixture.dismissed, [], "nothing is marked read");
  assert.equal(retry.state.pending.length, 1, "the queued work is not lost");

  const recoveredFixture = fixture();
  const recovered = await poll(recoveredFixture, retry.state);
  assert.deepEqual(recoveredFixture.dismissed, ["60"]);
  assert.equal(recovered.state.notifications.ack["60"], undefined);
  assert.equal(recovered.state.notifications.seen["60"], stamp);
});

test("a notification acknowledgement that keeps failing is reported and forgotten", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = {
    notifications: [[{ id: "61", unread: false, updated_at: stamp }]],
    dismiss: [],
    dismissed: [],
    dismissFailures: { "61": 1 }
  };
  const result = await poll(fixture, {
    notifications: { seen: {}, ack: { "61": { key: "o/r#61", stamp, attempts: 9 } } },
    pending: []
  });
  assert.equal(result.state.notifications.ack["61"], undefined, "the exhausted acknowledgement is dropped");
  assert.deepEqual(fixture.dismissed, []);
  assert.ok(result.send, "the failure is handed off");
  assert.match(result.send.prompt, /dismiss notification 61/);
});

test("a 404 on a notification acknowledgement drops it without a failure report", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = { notifications: [[{ id: "62", unread: false, updated_at: stamp }]], dismiss: [], dismissed: [] };
  const tools = toolsFor(fixture);
  tools.github.dismiss_notification = async () => { throw new Error("404 Not Found"); };
  const result = await runPoller(tools, null, {
    notifications: { seen: {}, ack: { "62": { key: "o/r#62", stamp, attempts: 0 } } },
    pending: []
  });
  assert.equal(result.state.notifications.ack["62"], undefined);
  assert.equal(result.send, undefined);
  assert.deepEqual(result.state.pendingReports, []);
});

test("an MCP error envelope from dismiss is a failed acknowledgement, not success", async () => {
  const stamp = "2026-12-11T10:05:00Z";
  const fixture = { notifications: [[{ id: "63", unread: false, updated_at: stamp }]], dismiss: [] };
  const tools = toolsFor(fixture);
  tools.github.dismiss_notification = async () => mcpError("dismiss rejected");
  const result = await runPoller(tools, null, {
    notifications: { seen: {}, ack: { "63": { key: "o/r#63", stamp, attempts: 0 } } },
    pending: []
  });
  assert.equal(result.state.notifications.ack["63"].attempts, 1);
  assert.match(result.state.notifications.ack["63"].lastError, /dismiss rejected/);
});

test("an acknowledgement for a thread outside the listing is kept for a later window", async () => {
  const fixture = { notifications: [[]], dismiss: [], dismissed: [] };
  const record = { key: "o/r#64", stamp: "2026-12-11T10:05:00Z", attempts: 0 };
  const result = await poll(fixture, {
    notifications: { seen: {}, ack: { "64": record } },
    pending: []
  });
  assert.deepEqual(result.state.notifications.ack["64"], record);
  assert.deepEqual(fixture.dismissed, []);
});

test("a bare v3 entry inherits the previous policy id and rebuilds its text", async () => {
  const oldPolicy = "an older stored policy";
  const { text, policyId, ...bare } = queuedEntry(1);
  const result = await poll({ notifications: [], dismiss: [] }, { policy: oldPolicy, pending: [bare], seen: {} });
  const migrated = result.state.pending[0];
  const policyIds = Object.keys(result.state.policies || {});
  assert.equal(policyIds.length, 1, "the previous policy is retained under its fingerprint");
  assert.equal(migrated.policyId, policyIds[0], "the entry references the stored policy");
  assert.equal(result.state.policies[policyIds[0]], oldPolicy);
  assert.equal(
    migrated.text,
    "- [issue assigned] item 1: https://github.com/o/r/issues/1 [opened by human]",
    "the missing ticket text is rebuilt"
  );
  assert.equal(migrated.key, bare.key);
  assert.equal(migrated.stamp, bare.stamp);
  assert.deepEqual(migrated.event, bare.event);
});

test("a pull request is deferred when the remaining budget cannot cover its four reads", async () => {
  const fixture = {
    notifications: [],
    notificationsError: "listing failed",
    dismiss: [],
    assigned: [item(1, { pr: true }), item(2)],
    comments: {}
  };
  // 1.4 seconds per tool call: the listing failure, four searches and the two
  // scan queries leave 5.2 seconds - enough for an issue (one read), not for
  // a pull request (four sequential reads at two seconds each).
  const result = await withClock((advance) =>
    runPoller(chargeTools(toolsFor(fixture), () => advance(1400)), null, { seen: {}, pending: [], reviewEpoch: {} })
  );
  assert.deepEqual(result.state.pending.map((entry) => entry.key), ["o/r#2"], "only the issue is tracked");
  assert.equal(result.state.seen["o/r#1"], undefined, "the deferred pull request is not cached");
  assert.ok(result.state.discovered.some((entry) => entry.item.number === 1), "the deferred pull request is carried");
});

test("the output fitter normalizes malformed legacy sections", async () => {
  const result = await poll({ searchError: true }, {
    seen: "not-an-object",
    notifications: "not-an-object",
    pendingReports: "not-an-array",
    discovered: { not: "an array" },
    reviewEpoch: ["bad"],
    reported: 7
  });
  assert.deepEqual(result.state.seen, {});
  assert.deepEqual(result.state.reviewEpoch, {});
  assert.deepEqual(result.state.discovered, []);
  assert.deepEqual(result.state.notifications.seen, {});
  assert.deepEqual(result.state.notifications.ack, {});
  assert.equal(Array.isArray(result.state.pendingReports), true);
  assert.equal(result.state.pendingReports.length, 1, "one report is handed off and the rest stay queued");
  assert.equal(result.state.pendingReports[0].operation, "search issues");
  assert.equal(Array.isArray(result.state.reported), false);
  assert.equal(typeof result.state.reported, "object");
});

test("the output fitter keeps the queue and its policy while trimming caches", async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "poller-github.automation.json"), "utf8"));
  const code = renderDefaults(raw.action.code.replace("const OUTPUT_BUDGET_BYTES = 32000;", "const OUTPUT_BUDGET_BYTES = 8000;"));
  const run = new AsyncFunction("tools", "args", "state", code);
  const seed = await poll(QUIET, null);
  const seen = {};
  for (let index = 0; index < 300; index += 1) {
    seen["o/r#" + index] = { u: "2026-12-11T10:00:00Z", c: index, e: "2026-12-11T10:00:00Z|human" };
  }
  const result = await run(toolsFor({ notifications: [], dismiss: [] }), null, {
    policy: seed.state.policy,
    seen,
    pending: [queuedEntry(1)]
  });
  assert.ok(outputBytes(result) <= 8000, "the result is " + outputBytes(result) + " bytes");
  assert.equal(result.state.pending.length, 1, "the queue is intact");
  assert.equal(result.state.pending[0].key, "o/r#1");
  assert.equal(result.state.policy, seed.state.policy, "the shared policy stays while a v3 entry is queued");
  assert.ok(Object.keys(result.state.seen).length < 300, "the seen cache is trimmed");
});
