const fs = require("node:fs");

// The payload sources carry deployment parameters as {{NAME}} or
// {{NAME:default}}; the tests run with fixed sandbox values.
const TEST_PARAMETERS = {
  BOT_LOGIN: "disafronov-bot",
  BOT_EMAIL: "367550453+disafronov-bot@users.noreply.github.com",
  MAINTAINER_LOGIN: "disafronov"
};
const source = JSON.parse(fs.readFileSync(__dirname + "/dispatch/poller-github.automation.json", "utf8")).action.code
  .replace(/\{\{([A-Z0-9_]+)(?::([^}]*))?\}\}/g, (match, name, fallback) =>
    TEST_PARAMETERS[name] !== undefined ? TEST_PARAMETERS[name] : fallback !== undefined ? fallback : match
  );
// The automation code uses top-level await/return; wrap it in an async IIFE.
// `args` carries the one-shot bootstrap seed, exactly like the automation runtime.
const run = new Function("tools", "state", "args", "return (async () => {\n" + source + "\n})();");

const BOT = "disafronov-bot";

// The actual MCP tool result shape: a text block carrying JSON (verified
// against openapi-to-mcp for the invitation backend and the official GitHub
// MCP for notifications), or an isError envelope instead of a thrown error.
function mcpResult(payload) {
  return { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] };
}

function mcpError(message) {
  return { content: [{ type: "text", text: "Error: " + message }], isError: true };
}

function item(number, options) {
  const opts = options || {};
  return {
    number,
    title: "item " + number,
    html_url: "https://github.com/o/r/issues/" + number,
    repository_url: "https://api.github.com/repos/o/r",
    updated_at: opts.updated || "2026-12-11T10:00:00Z",
    comments: opts.comments || 0,
    pull_request: opts.pr ? { html_url: "https://github.com/o/r/pull/" + number } : undefined
  };
}

function tools(fixture) {
  // Every backend call is recorded, so a scenario can assert order, retries
  // and what was never called.
  const calls = fixture.calls || (fixture.calls = []);
  const github = {
    search_issues: async (request) => {
      if (fixture.searchError) throw new Error("search failed");
      if (request.query.indexOf("assignee") === 0) return { items: fixture.assigned || [] };
      if (request.query.indexOf("review-requested") === 0) return { items: fixture.reviews || [] };
      if (request.query.indexOf("mentions") === 0) return { items: fixture.mentions || [] };
      if (request.query.indexOf("user:") === 0) return { items: fixture.recentlyUpdated || [] };
      return { items: fixture.authored || [] };
    },
    issue_read: async (request) => {
      if (request.method === "get") {
        calls.push({ tool: "issue_read", request });
        const item = (fixture.items || {})[request.issue_number];
        if (!item) throw new Error("unknown item " + request.issue_number);
        return { issue: item };
      }
      return { comments: (fixture.comments || {})[request.issue_number] || [] };
    },
    add_issue_comment: async (request) => {
      if (fixture.reactionError) throw new Error("reaction failed");
      (fixture.reactions = fixture.reactions || []).push(request);
      return { id: "reaction" };
    },
    add_reply_to_pull_request_comment: async (request) => {
      (fixture.reviewReactions = fixture.reviewReactions || []).push(request);
      return { id: "reaction" };
    },
    pull_request_read: async (request) => {
      if (request.method === "get_reviews") return (fixture.reviewsByPr || {})[request.pullNumber] || [];
      if (request.method === "get_commits") return (fixture.commitsByPr || {})[request.pullNumber] || [];
      if (request.method === "get_review_comments") {
        return { review_threads: (fixture.reviewThreadsByPr || {})[request.pullNumber] || [] };
      }
      return null;
    },
    // The bulk clear must never be called; it is recorded so a test can prove
    // the poller does not use it.
    mark_all_notifications_read: async (request) => {
      (fixture.markAll = fixture.markAll || []).push(request);
    },
    actions_get: async (request) => {
      (fixture.actionCalls = fixture.actionCalls || []).push(request);
      return { workflow_run: (fixture.workflowRuns || {})[request.resource_id] || null };
    },
    list_pull_requests: async () => fixture.openPullRequests || []
  };
  // Notification tools are optional, like in a deployment without the
  // notifications toolset: only fixtures that exercise them provide them.
  if (fixture.notifications !== undefined) {
    github.list_notifications = async (request) => {
      calls.push({ tool: "list_notifications", request });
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
      calls.push({ tool: "dismiss_notification", request });
      const failures = fixture.dismissFailures || {};
      if ((failures[request.threadID] || 0) > 0) {
        failures[request.threadID] -= 1;
        throw new Error("dismiss failed");
      }
      if (fixture.dismissEnvelopeError) return mcpError(fixture.dismissEnvelopeError);
      (fixture.dismissed = fixture.dismissed || []).push(request.threadID);
      // Like GitHub: a dismissed thread is no longer unread in later listings.
      const pages = fixture.notifications;
      const all = Array.isArray(pages) && pages.every((entry) => Array.isArray(entry)) ? pages.flat() : Array.isArray(pages) ? pages : [];
      for (const thread of all) {
        if (thread && String(thread.id) === String(request.threadID)) thread.unread = false;
      }
      return mcpResult("Notification marked as read");
    };
  }
  const toolset = { github };
  // The invitation backend is optional too: it is the github-extra MCP server.
  if (fixture.invitations !== undefined) {
    toolset["github-extra"] = {
      github_user_repository_invitations: async (request) => {
        calls.push({ tool: "list_invitations", request });
        if (fixture.invitationListError) throw new Error(fixture.invitationListError);
        if (fixture.invitationListEnvelopeError) return mcpError(fixture.invitationListEnvelopeError);
        if (fixture.invitationListOddShape) return { unexpected: true };
        const pages = fixture.invitations;
        const page = Array.isArray(pages) && pages.every((entry) => Array.isArray(entry))
          ? pages[request.page - 1] || []
          : pages;
        return mcpResult(page);
      },
      github_user_repository_invitations_invitation_id: async (request) => {
        calls.push({ tool: "accept_invitation", request });
        const failure = (fixture.acceptFailures || {})[request.invitation_id];
        if (failure === "404") throw new Error("GitHub API error: 404 Not Found");
        if (failure === "envelope") return mcpError("Request failed with status code 500");
        if (failure) throw new Error(failure);
        // HTTP 204 No Content, as the adapter reports it.
        return mcpResult("");
      }
    };
  }
  return toolset;
}

// Number of recorded calls of one backend tool.
function callCount(fixture, tool) {
  return (fixture.calls || []).filter((call) => call.tool === tool).length;
}

let failures = 0;

async function scenario(name, fixture, state, check) {
  // The poller logs to stdout/stderr (twelve-factor); keep the test output
  // readable by muting it for the duration of the run.
  const saved = { log: console.log, error: console.error };
  console.log = () => {};
  console.error = () => {};
  let result;
  try {
    result = await run(tools(fixture), state);
  } finally {
    console.log = saved.log;
    console.error = saved.error;
  }
  const pending = (result.state && result.state.pending) || [];
  const previous = state && typeof state === "object" ? state : null;
  const prevByKey = new Map(((previous && previous.pending) || []).map((entry) => [entry.key, entry]));
  // A wake is a newly queued item or one re-queued for a newer activity
  // stamp (the poller stores the stamp it queued for).
  const queued = pending.filter((entry) => {
    const before = prevByKey.get(entry.key);
    return !before || before.stamp !== entry.stamp;
  });
  // Failure reports are covered by the dedicated error scenarios (and by
  // automation-errors.test.js): the dispatch scenarios count only work sends,
  // so a report for an optional backend that is simply not deployed does not
  // mask what they test. The report prompt stays available to checks that
  // assert it.
  const reportPrompt = result.send && /^poller-github automation failure:/.test(result.send.prompt)
    ? result.send.prompt
    : "";
  const workSend = result.send && !reportPrompt;
  const sent = workSend || queued.length ? 1 : 0;
  const problem = check(pending, sent, result.state, result.send ? result.send.prompt : "", reportPrompt);
  if (problem) {
    failures += 1;
    console.log("FAIL " + name + " -> " + problem + " | " + JSON.stringify({ pending, sent }));
  } else {
    console.log("PASS " + name);
  }
  return result.state;
}

(async () => {
  const humanComment = { created_at: "2026-12-11T10:05:00Z", user: { login: "human" } };
  const botComment = { created_at: "2026-12-11T10:05:00Z", user: { login: BOT } };

  await scenario(
    "human comment wakes",
    { assigned: [item(1)], comments: { 1: [humanComment] } },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "bot comment does not wake",
    { assigned: [item(1)], comments: { 1: [botComment] } },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no pending send")
  );

  const afterRequest = await scenario(
    "review request wakes once",
    { reviews: [item(2, { pr: true })] },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one review send")
  );

  const afterSecondRun = await scenario(
    "same review request does not wake again",
    { reviews: [item(2, { pr: true })] },
    afterRequest,
    (pending, sent) => (sent === 0 ? null : "expected no repeat send")
  );

  await scenario(
    "bot comment inside review epoch does not wake",
    {
      reviews: [item(2, { pr: true, updated: "2026-12-11T10:10:00Z", comments: 1 })],
      comments: { 2: [botComment] }
    },
    afterSecondRun,
    (pending, sent) => (sent === 0 ? null : "expected no repeat send")
  );

  const afterGone = await scenario(
    "review request handled (gone)",
    { reviews: [] },
    afterSecondRun,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "re-request after review wakes again",
    { reviews: [item(2, { pr: true, updated: "2026-12-11T11:00:00Z" })] },
    afterGone,
    (pending, sent) => (sent === 1 ? null : "expected new review send")
  );

  await scenario(
    "bot review as latest activity does not wake",
    {
      assigned: [item(3, { pr: true })],
      comments: { 3: [{ created_at: "2026-12-11T10:00:00Z", user: { login: "human" } }] },
      reviewsByPr: { 3: [{ submitted_at: "2026-12-11T10:10:00Z", user: { login: BOT } }] }
    },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "human commit on assigned PR wakes",
    {
      assigned: [item(3, { pr: true })],
      comments: { 3: [{ created_at: "2026-12-11T10:00:00Z", user: { login: "human" } }] },
      commitsByPr: { 3: [{ author: { email: "someone@example.com", date: "2026-12-11T10:20:00Z" } }] }
    },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "bot commit on assigned PR does not wake",
    {
      assigned: [item(3, { pr: true })],
      comments: { 3: [{ created_at: "2026-12-11T10:00:00Z", user: { login: "human" } }] },
      commitsByPr: {
        3: [{ author: { email: "367550453+disafronov-bot@users.noreply.github.com", date: "2026-12-11T10:20:00Z" } }]
      }
    },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  const botSeen = await scenario(
    "first bot comment seeds state without waking",
    {
      assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
      comments: { 1: [botComment] }
    },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  const invisibleAfterBot = await scenario(
    "invisible change after bot activity wakes once",
    {
      assigned: [item(1, { updated: "2026-12-11T10:06:00Z", comments: 1 })],
      comments: { 1: [botComment] }
    },
    botSeen,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "same invisible change does not wake twice",
    {
      assigned: [item(1, { updated: "2026-12-11T10:06:00Z", comments: 1 })],
      comments: { 1: [botComment] }
    },
    invisibleAfterBot,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "new bot comment does not wake",
    {
      assigned: [item(1, { updated: "2026-12-11T10:07:00Z", comments: 2 })],
      comments: {
        1: [botComment, { created_at: "2026-12-11T10:07:00Z", user: { login: BOT } }]
      }
    },
    invisibleAfterBot,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  const noEventsSeen = await scenario(
    "item without events wakes on first sighting",
    { assigned: [item(4, { updated: "2026-12-11T10:00:00Z" })] },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "body edit without comments wakes once",
    { assigned: [item(4, { updated: "2026-12-11T10:09:00Z" })] },
    noEventsSeen,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "human review on authored PR wakes",
    {
      authored: [item(5, { pr: true, updated: "2026-12-11T10:30:00Z" })],
      reviewsByPr: {
        5: [{ submitted_at: "2026-12-11T10:30:00Z", user: { login: "human" } }]
      }
    },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "bot comment on authored PR does not wake",
    {
      authored: [item(5, { pr: true, updated: "2026-12-11T10:35:00Z", comments: 1 })],
      comments: { 5: [{ created_at: "2026-12-11T10:35:00Z", user: { login: BOT } }] }
    },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "human review comment newer than a bot review wakes",
    {
      assigned: [item(3, { pr: true })],
      comments: { 3: [botComment] },
      reviewsByPr: { 3: [{ submitted_at: "2026-12-11T10:05:00Z", user: { login: BOT } }] },
      reviewThreadsByPr: {
        3: [{ comments: [{ created_at: "2026-12-11T10:15:00Z", user: { login: "human" } }] }]
      }
    },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send")
  );

  await scenario(
    "bot review comment newer than a human comment does not wake",
    {
      assigned: [item(3, { pr: true })],
      comments: { 3: [{ created_at: "2026-12-11T10:00:00Z", user: { login: "human" } }] },
      reviewThreadsByPr: {
        3: [{ comments: [{ created_at: "2026-12-11T10:15:00Z", user: { login: BOT } }] }]
      }
    },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  const markedFixture = { assigned: [item(9)], comments: { 9: [humanComment] }, reactions: [] };
  await scenario(
    "wake marks the item with an eyes reaction",
    markedFixture,
    null,
    (pending, sent) => {
      const reactions = markedFixture.reactions;
      return sent === 1 &&
        reactions.length === 1 &&
        reactions[0].reaction === "eyes" &&
        reactions[0].issue_number === 9
        ? null
        : "expected one eyes reaction on item 9";
    }
  );

  await scenario(
    "reaction failure does not block the wake",
    { assigned: [item(10)], comments: { 10: [humanComment] }, reactionError: true },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one send despite reaction failure")
  );

  const commentFixture = {
    assigned: [item(18, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: {
      18: [{ id: 555, created_at: "2026-12-11T10:05:00Z", user: { login: "human" }, body: "@disafronov-bot ping" }]
    }
  };
  await scenario(
    "reaction goes on the processed comment",
    commentFixture,
    null,
    () => {
      const reaction = (commentFixture.reactions || [])[0];
      return reaction && reaction.comment_id === 555 && reaction.issue_number === 18 && reaction.reaction === "eyes"
        ? null
        : "expected the eyes reaction on comment 555";
    }
  );

  const firstComment = { id: 601, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } };
  const secondComment = { id: 602, created_at: "2026-12-11T10:10:00Z", user: { login: "human" } };
  const firstReactionFixture = {
    assigned: [item(20, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 20: [firstComment] }
  };
  const afterFirstReaction = await scenario(
    "reaction on the first comment",
    firstReactionFixture,
    null,
    () => ((firstReactionFixture.reactions || []).length === 1 ? null : "expected one reaction")
  );

  const secondReactionFixture = {
    assigned: [item(20, { updated: "2026-12-11T10:10:00Z", comments: 2 })],
    comments: { 20: [firstComment, secondComment] }
  };
  await scenario(
    "new activity reacts again on the new comment",
    secondReactionFixture,
    afterFirstReaction,
    () => {
      const reaction = (secondReactionFixture.reactions || [])[0];
      return reaction && reaction.comment_id === 602 ? null : "expected a reaction on comment 602";
    }
  );

  const botActivityFixture = {
    assigned: [item(21, { updated: "2026-12-11T10:15:00Z", comments: 2 })],
    comments: { 21: [firstComment, { id: 603, created_at: "2026-12-11T10:15:00Z", user: { login: BOT } }] }
  };
  await scenario(
    "bot activity does not react",
    botActivityFixture,
    {
      seen: { "o/r#21": { u: "2026-12-11T10:05:00Z", c: 1, e: "2026-12-11T10:05:00Z|human" } },
      reviewEpoch: {},
      pending: [{ key: "o/r#21", number: 21, stamp: "2026-12-11T10:05:00Z", repo: "o/r", title: "item 21", kind: "issue assigned" }],
      lastError: null
    },
    () => ((botActivityFixture.reactions || []).length === 0 ? null : "expected no reaction")
  );

  // The seen cache is mutable and keeps tracking the latest activity. A queued
  // entry must decide the acknowledgement reaction from its own event: a stale
  // bot event in the cache must not suppress the reaction to a review request.
  const staleSeenFixture = { reviews: [item(22, { pr: true })], reactions: [] };
  await scenario(
    "review request reacts despite a stale bot event in the seen cache",
    staleSeenFixture,
    {
      seen: { "o/r#22": { u: "2026-12-11T10:00:00Z", c: 1, e: "2026-12-11T10:00:00Z|" + BOT } },
      reviewEpoch: {},
      pending: [],
      lastError: null
    },
    () => {
      const reaction = (staleSeenFixture.reactions || [])[0];
      return reaction && reaction.issue_number === 22 && reaction.reaction === "eyes"
        ? null
        : "expected an eyes reaction on the review request";
    }
  );

  const reviewCommentFixture = {
    assigned: [item(19, { pr: true, updated: "2026-12-11T10:15:00Z" })],
    reviewThreadsByPr: {
      19: [{ comments: [{ id: 777, created_at: "2026-12-11T10:15:00Z", user: { login: "human" } }] }]
    }
  };
  await scenario(
    "review comment reaction uses the reply tool",
    reviewCommentFixture,
    null,
    () => {
      const reaction = (reviewCommentFixture.reviewReactions || [])[0];
      return reaction && reaction.commentId === 777 && reaction.reaction === "eyes"
        ? null
        : "expected a reaction on review comment 777";
    }
  );

  const quietFixture = { assigned: [], reactions: [] };
  await scenario(
    "no wake means no reaction",
    quietFixture,
    null,
    (pending, sent) => (sent === 0 && quietFixture.reactions.length === 0 ? null : "expected no send and no reaction")
  );

  await scenario(
    "queued entry carries its prompt and directory",
    { assigned: [item(11)], comments: { 11: [humanComment] } },
    null,
    (pending, sent, state) =>
      pending.length === 1 &&
      pending[0].directory === "/srv/github.com/o/r" &&
      pending[0].contractVersion === 3 &&
      !pending[0].text.includes("GitHub task instructions:") &&
      String(state.policy).includes("GitHub task instructions:") &&
      String(state.policy).includes("Closes #N") &&
      !pending[0].text.includes("Execution contract:")
        ? null
        : "expected a composed queue entry"
  );

  let firstErrorReport = "";
  const afterPollerError = await scenario(
    "a poller error is handed to the console",
    { searchError: true },
    null,
    (pending, sent, state, prompt, report) => {
      firstErrorReport = report;
      return sent === 0 && report.length > 0 && state.lastError === "search failed"
        ? null
        : "expected the error to be reported to the system session";
    }
  );

  await scenario(
    "the same poller error is not repeated",
    { searchError: true },
    afterPollerError,
    (pending, sent, state, prompt, report) => (report !== firstErrorReport ? null : "expected no repeated report")
  );

  const ciFixture = {
    notifications: [
      [
        {
          id: "95",
          unread: true,
          reason: "ci_activity",
          updated_at: "2026-12-11T10:20:00Z",
          repository: { full_name: "o/r" },
          subject: {
            title: "Topology workflow run failed for feat/x",
            type: "CheckSuite",
            url: "https://api.github.com/repos/o/r/actions/runs/777"
          }
        }
      ]
    ],
    workflowRuns: { 777: { conclusion: "failure", head_branch: "issue-51" } },
    openPullRequests: [
      {
        number: 51,
        title: "o/r#51: fix",
        html_url: "https://github.com/o/r/pull/51",
        updated_at: "2026-12-11T10:20:00Z",
        comments: 1,
        user: { login: "disafronov" },
        head: { ref: "issue-51" }
      }
    ],
    dismiss: []
  };
  await scenario("a failed CI notification queues its pull request", ciFixture, null, (pending) =>
    pending.some((entry) => entry.key === "o/r#51" && entry.kind === "CI failed")
      ? null
      : "expected the pull request to be queued"
  );

  const ciNoPrFixture = {
    notifications: [
      [
        {
          id: "96",
          unread: true,
          reason: "ci_activity",
          updated_at: "2026-12-11T10:21:00Z",
          repository: { full_name: "o/r" },
          subject: {
            title: "Topology workflow run failed for feat/y",
            type: "CheckSuite",
            url: "https://api.github.com/repos/o/r/actions/runs/778"
          }
        }
      ]
    ],
    workflowRuns: { 778: { conclusion: "failure", head_branch: "no-pr-branch" } },
    openPullRequests: [],
    dismiss: []
  };
  await scenario("a failed CI without an open pull request is cleared", ciNoPrFixture, null, () =>
    (ciNoPrFixture.dismissed || []).indexOf("96") !== -1 ? null : "expected the notification to be marked read"
  );

  const lastPollState = {
    seen: {},
    reviewEpoch: {},
    pending: [],
    lastError: null,
    lastPoll: "2026-12-11T09:50:00Z"
  };

  const commentMentionFixture = {
    recentlyUpdated: [item(16, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: {
      16: [
        {
          created_at: "2026-12-11T10:05:00Z",
          user: { login: "human" },
          body: "@disafronov-bot please take this"
        }
      ]
    }
  };
  const commentMentionSeen = await scenario(
    "mention inside a recent comment wakes",
    commentMentionFixture,
    lastPollState,
    (pending, sent, state) =>
      sent === 1 && state.lastPoll ? null : "expected one send and an advanced lastPoll"
  );

  await scenario(
    "the same comment mention does not wake twice",
    commentMentionFixture,
    commentMentionSeen,
    (pending, sent) => (sent === 0 ? null : "expected no repeat send")
  );

  await scenario(
    "mention older than the window does not wake",
    {
      recentlyUpdated: [item(16, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
      comments: {
        16: [{ created_at: "2026-12-11T09:45:00Z", user: { login: "human" }, body: "@disafronov-bot old" }]
      }
    },
    { ...lastPollState, lastPoll: "2026-12-11T10:04:00Z" },
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "bot comment with the mention does not wake",
    {
      recentlyUpdated: [item(17, { updated: "2026-12-11T10:06:00Z", comments: 1 })],
      comments: {
        17: [{ created_at: "2026-12-11T10:06:00Z", user: { login: BOT }, body: "cc @disafronov-bot" }]
      }
    },
    lastPollState,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  const mentionSeen = await scenario(
    "mention wakes",
    { mentions: [item(6)], comments: { 6: [humanComment] } },
    null,
    (pending, sent) => (sent === 1 ? null : "expected one mention send")
  );

  await scenario(
    "same mention does not wake twice",
    { mentions: [item(6)], comments: { 6: [humanComment] } },
    mentionSeen,
    (pending, sent) => (sent === 0 ? null : "expected no repeat send")
  );

  await scenario(
    "bot-only mention does not wake",
    { mentions: [item(7)], comments: { 7: [botComment] } },
    null,
    (pending, sent) => (sent === 0 ? null : "expected no send")
  );

  await scenario(
    "assigned item that also mentions the bot wakes once as assigned",
    { assigned: [item(8)], mentions: [item(8)], comments: { 8: [humanComment] } },
    null,
    (pending) =>
      pending.length === 1 && pending[0].kind === "issue assigned"
        ? null
        : "expected the assigned kind only"
  );

  // ---- repository invitations ---------------------------------------------
  // The invitation backend is the optional github-extra MCP server. The
  // policy trusts disafronov as inviter or repository owner by default.

  const mixedInvitations = {
    invitations: [
      [
        { id: 2, inviter: { login: "stranger" }, repository: { full_name: "stranger/repo", owner: { login: "stranger" } } },
        { id: 1, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/proj", owner: { login: "disafronov" } } }
      ]
    ]
  };
  const afterInvitations = await scenario(
    "a trusted invitation is accepted and an unknown one stays pending",
    mixedInvitations,
    null,
    (pending, sent, state) => {
      const accepted = (mixedInvitations.calls || [])
        .filter((call) => call.tool === "accept_invitation")
        .map((call) => call.request.invitation_id);
      if (accepted.length !== 1 || accepted[0] !== 1) return "expected only invitation 1 accepted: " + JSON.stringify(accepted);
      if (!state.invitations["1"] || state.invitations["1"].state !== "accepted") return "expected invitation 1 accepted in state";
      if (!state.invitations["2"] || state.invitations["2"].state) return "expected invitation 2 pending";
      if (sent !== 0) return "expected no dispatch for invitations";
      return pending.length === 0 ? null : "expected no queued item";
    }
  );

  await scenario(
    "an accepted invitation is not accepted twice",
    mixedInvitations,
    afterInvitations,
    () => (callCount(mixedInvitations, "accept_invitation") === 1 ? null : "expected no second accept")
  );

  const ownerInvitation = {
    invitations: [
      [{ id: 3, inviter: { login: "collaborator" }, repository: { full_name: "disafronov/owned", owner: { login: "disafronov" } } }]
    ]
  };
  await scenario(
    "an invitation to a trusted owner's repository is accepted",
    ownerInvitation,
    null,
    (_pending, _sent, state) =>
      state.invitations["3"] && state.invitations["3"].state === "accepted" ? null : "expected invitation 3 accepted"
  );

  // A full first page forces the poller to read the second page before any
  // accept: the complete list is a deterministic snapshot.
  const manyInvitations = [];
  for (let id = 100; id < 200; id += 1) {
    manyInvitations.push({ id, inviter: { login: "nobody" }, repository: { full_name: "nobody/r", owner: { login: "nobody" } } });
  }
  const pagedInvitations = {
    invitations: [manyInvitations, [{ id: 200, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/p", owner: { login: "disafronov" } } }]]
  };
  await scenario(
    "all invitation pages are listed before the first acceptance",
    pagedInvitations,
    null,
    (_pending, _sent, state) => {
      const calls = pagedInvitations.calls || [];
      const firstAccept = calls.findIndex((call) => call.tool === "accept_invitation");
      const pages = calls.filter((call) => call.tool === "list_invitations").map((call) => call.request.page);
      if (pages.join(",") !== "1,2") return "expected pages 1,2 listed, got " + pages.join(",");
      if (firstAccept === -1) return "expected the trusted invitation to be accepted";
      if (firstAccept < 2) return "expected the listing to finish before the first accept";
      if (callCount(pagedInvitations, "accept_invitation") !== 1) return "expected exactly one accept";
      return state.invitations["200"] && state.invitations["200"].state === "accepted" ? null : "expected invitation 200 accepted";
    }
  );

  // A full first page keeps the pagination going; the same invitation is then
  // listed again on the second page.
  const duplicateFirstPage = [];
  for (let id = 300; id < 399; id += 1) {
    duplicateFirstPage.push({ id, inviter: { login: "nobody" }, repository: { full_name: "nobody/r", owner: { login: "nobody" } } });
  }
  duplicateFirstPage.push({ id: 5, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/d", owner: { login: "disafronov" } } });
  const duplicateInvitations = {
    invitations: [
      duplicateFirstPage,
      [{ id: 5, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/d", owner: { login: "disafronov" } } }]
    ]
  };
  await scenario(
    "an invitation listed on two pages is accepted once",
    duplicateInvitations,
    null,
    () => (callCount(duplicateInvitations, "accept_invitation") === 1 ? null : "expected one accept for the duplicate")
  );

  const expiredInvitation = {
    invitations: [[{ id: 6, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/e", owner: { login: "disafronov" } } }]],
    acceptFailures: { 6: "404" }
  };
  const afterExpired = await scenario(
    "an expired or already accepted invitation is not retried",
    expiredInvitation,
    null,
    (_pending, _sent, state) =>
      state.invitations["6"] && state.invitations["6"].state === "gone" ? null : "expected invitation 6 marked gone"
  );
  await scenario(
    "a gone invitation is not called again",
    expiredInvitation,
    afterExpired,
    () => (callCount(expiredInvitation, "accept_invitation") === 1 ? null : "expected no retry of a gone invitation")
  );

  const failingInvitation = {
    invitations: [[{ id: 7, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/f", owner: { login: "disafronov" } } }]],
    acceptFailures: { 7: "backend hiccup" }
  };
  const afterFailure = await scenario(
    "a failed acceptance is recorded for a retry",
    failingInvitation,
    null,
    (_pending, _sent, state) =>
      state.invitations["7"] && state.invitations["7"].attempts === 1 && state.invitations["7"].lastError === "backend hiccup"
        ? null
        : "expected a recorded failure"
  );
  await scenario(
    "a failed acceptance backs off instead of retrying every run",
    failingInvitation,
    afterFailure,
    (_pending, _sent, state) =>
      callCount(failingInvitation, "accept_invitation") === 1 && state.invitations["7"].attempts === 1
        ? null
        : "expected no retry before the backoff elapsed"
  );
  // More than ten failures is not abandonment: once the (capped) backoff has
  // elapsed the trusted invitation is tried again and can recover.
  failingInvitation.acceptFailures = {};
  await scenario(
    "a trusted invitation recovers after more than ten failures",
    failingInvitation,
    {
      ...afterFailure,
      invitations: {
        ...afterFailure.invitations,
        "7": { ...afterFailure.invitations["7"], attempts: 12, nextAttemptAt: new Date(Date.now() - 1000).toISOString() }
      }
    },
    (_pending, _sent, state) =>
      callCount(failingInvitation, "accept_invitation") === 2 && state.invitations["7"].state === "accepted"
        ? null
        : "expected the invitation to be accepted after the backoff"
  );
  const callsBeforeBackoffRun = callCount(failingInvitation, "accept_invitation");
  await scenario(
    "a future backoff keeps the invitation instead of abandoning it",
    failingInvitation,
    {
      lastPoll: "2026-12-11T09:00:00Z",
      invitations: {
        "7": { attempts: 12, lastError: "hiccup", nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() }
      }
    },
    (_pending, _sent, state) =>
      callCount(failingInvitation, "accept_invitation") === callsBeforeBackoffRun &&
      state.invitations["7"] &&
      state.invitations["7"].attempts === 12
        ? null
        : "expected the invitation to be kept for a later run"
  );

  const unavailableInvitations = {
    invitations: [],
    invitationListError: "backend unavailable",
    assigned: [item(12)],
    comments: { 12: [humanComment] }
  };
  await scenario(
    "an unavailable invitation backend does not disrupt polling",
    unavailableInvitations,
    null,
    (pending, sent, state) =>
      sent === 1 && pending.length === 1 && state.invitationsError === "backend unavailable"
        ? null
        : "expected the normal poll to continue"
  );

  // The MCP adapter can answer with an isError envelope instead of throwing.
  const envelopeErrorInvitations = {
    invitations: [],
    invitationListEnvelopeError: "Request failed with status code 500",
    assigned: [item(12)],
    comments: { 12: [humanComment] }
  };
  await scenario(
    "an invitation MCP error envelope is an error, not an empty list",
    envelopeErrorInvitations,
    null,
    (pending, sent, state) =>
      sent === 1 &&
      pending.length === 1 &&
      /500/.test(state.invitationsError || "")
        ? null
        : "expected the envelope error to be recorded"
  );

  const oddInvitations = {
    invitations: [],
    invitationListOddShape: true,
    assigned: [item(12)],
    comments: { 12: [humanComment] }
  };
  const beforeOdd = {
    lastPoll: "2026-12-11T09:00:00Z",
    invitations: { "9": { attempts: 0 } },
    invitationsError: null
  };
  await scenario(
    "an unexpected invitation shape fails observably without losing state",
    oddInvitations,
    beforeOdd,
    (pending, sent, state) =>
      sent === 1 &&
      /unexpected invitation response/.test(state.invitationsError || "") &&
      state.invitations["9"] &&
      state.invitations["9"].attempts === 0
        ? null
        : "expected the tracking to survive an unexpected shape"
  );

  const envelopeAcceptFailure = {
    invitations: [[{ id: 8, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/g", owner: { login: "disafronov" } } }]],
    acceptFailures: { 8: "envelope" }
  };
  await scenario(
    "an acceptance MCP error envelope is not a success",
    envelopeAcceptFailure,
    null,
    (_pending, _sent, state) =>
      state.invitations["8"] && !state.invitations["8"].state && state.invitations["8"].attempts === 1
        ? null
        : "expected the failed acceptance to be recorded, not accepted"
  );

  // A search failure returns early, but the invitation phase already ran.
  const searchFailsWithInvitation = {
    searchError: true,
    invitations: [[{ id: 9, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/h", owner: { login: "disafronov" } } }]]
  };
  await scenario(
    "a trusted invitation is still accepted when the search fails",
    searchFailsWithInvitation,
    null,
    (_pending, sent, state, prompt, report) =>
      sent === 0 &&
      report.length > 0 &&
      state.invitations["9"] &&
      state.invitations["9"].state === "accepted"
        ? null
        : "expected the invitation outcome in the early return"
  );

  // ---- notifications ------------------------------------------------------
  // The notification tools are optional; when present they feed the same
  // queue and are marked read only after the queued state was persisted.

  const notificationItem = {
    // The item stays assigned: the next run's search keeps it tracked.
    assigned: [item(30, { updated: "2026-12-11T10:05:00Z" })],
    notifications: [
      [
        { id: "10", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 30", type: "Issue", url: "https://api.github.com/repos/o/r/issues/30" } }
      ]
    ],
    items: {
      30: { number: 30, title: "item 30", html_url: "https://github.com/o/r/issues/30", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const afterNotification = await scenario(
    "an assignment notification queues the item",
    notificationItem,
    null,
    (pending, sent, state) =>
      pending.length === 1 && pending[0].key === "o/r#30" && state.notifications.ack["10"] && sent === 1
        ? null
        : "expected one queued item and an ack"
  );

  const afterDismiss = await scenario(
    "the notification is marked read on the next run",
    notificationItem,
    afterNotification,
    (pending, sent, state) => {
      const dismissed = notificationItem.dismissed || [];
      if (dismissed.length !== 1 || dismissed[0] !== "10") return "expected thread 10 to be dismissed: " + JSON.stringify(dismissed);
      if (state.notifications.ack["10"]) return "expected the ack to be cleared";
      if (pending.length !== 1 || sent !== 0) return "expected no new dispatch";
      return null;
    }
  );

  await scenario(
    "a lingering read notification is not dismissed again",
    notificationItem,
    afterDismiss,
    () => (callCount(notificationItem, "dismiss_notification") === 1 ? null : "expected no second dismiss")
  );

  const dismissFailure = {
    notifications: [[{ id: "20", unread: true, reason: "mention", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 32", type: "Issue", url: "https://api.github.com/repos/o/r/issues/32" } }]],
    items: { 32: { number: 32, title: "item 32", html_url: "https://github.com/o/r/issues/32", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } } },
    dismiss: [],
    dismissFailures: { 20: 1 }
  };
  const afterDismissFailure = await scenario(
    "a mention notification queues the item",
    dismissFailure,
    null,
    (_pending, _sent, state) => (state.notifications.ack["20"] ? null : "expected an ack for thread 20")
  );
  const afterDismissRetry = await scenario(
    "a failed dismiss is kept for a retry",
    dismissFailure,
    afterDismissFailure,
    (_pending, _sent, state) =>
      state.notifications.ack["20"] && state.notifications.ack["20"].attempts === 1
        ? null
        : "expected the failed dismiss to be retried"
  );
  await scenario(
    "a retried dismiss succeeds",
    dismissFailure,
    afterDismissRetry,
    (_pending, _sent, state) =>
      !state.notifications.ack["20"] && (dismissFailure.dismissed || []).indexOf("20") !== -1 ? null : "expected thread 20 dismissed"
  );

  const noiseNotification = {
    notifications: [[{ id: "30", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 33", type: "Issue", url: "https://api.github.com/repos/o/r/issues/33" } }]],
    items: { 33: { number: 33, title: "item 33", html_url: "https://github.com/o/r/issues/33", updated_at: "2026-12-11T10:05:00Z", comments: 1, user: { login: "human" } } },
    comments: { 33: [botComment] },
    dismiss: []
  };
  await scenario(
    "a notification caused by the bot queues nothing and stays unread",
    noiseNotification,
    null,
    (pending, sent, state) =>
      pending.length === 0 && sent === 0 && !state.notifications.ack["30"] && state.notifications.seen["30"]
        ? null
        : "expected the bot noise to be ignored"
  );

  const subscriptionNoise = {
    notifications: [[{ id: "40", unread: true, reason: "subscribed", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 34", type: "Issue", url: "https://api.github.com/repos/o/r/issues/34" } }]],
    items: { 34: { number: 34, title: "item 34", html_url: "https://github.com/o/r/issues/34", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } } },
    dismiss: []
  };
  await scenario(
    "a subscription notification for an untracked item is left alone",
    subscriptionNoise,
    null,
    (_pending, _sent, state) =>
      callCount(subscriptionNoise, "issue_read") === 0 && !state.notifications.ack["40"]
        ? null
        : "expected the subscription noise to be skipped without a read"
  );

  const notificationError = {
    notifications: [],
    notificationsError: "notifications unavailable",
    dismiss: [],
    assigned: [item(13)],
    comments: { 13: [humanComment] }
  };
  await scenario(
    "a notification failure keeps the search polling as fallback",
    notificationError,
    null,
    (pending, sent, state) =>
      sent === 1 && pending.length === 1 && state.lastNotificationsError === "notifications unavailable"
        ? null
        : "expected the search polling to continue"
  );

  // The MCP server can answer with an isError envelope instead of throwing.
  const notificationEnvelopeError = {
    notifications: [],
    notificationsEnvelopeError: "Request failed with status code 502",
    dismiss: [],
    assigned: [item(13)],
    comments: { 13: [humanComment] }
  };
  await scenario(
    "a notification MCP error envelope is recorded, not read as empty",
    notificationEnvelopeError,
    null,
    (pending, sent, state) =>
      sent === 1 && pending.length === 1 && /502/.test(state.lastNotificationsError || "")
        ? null
        : "expected the envelope error to be recorded"
  );

  // A thread acked by an earlier run but updated since: the newer event must
  // be processed before the read marker, never silently marked read.
  const newerEvent = {
    notifications: [[{ id: "70", unread: true, reason: "assign", updated_at: "2026-12-11T10:20:00Z", subject: { title: "item 41", type: "Issue", url: "https://api.github.com/repos/o/r/issues/41" } }]],
    items: { 41: { number: 41, title: "item 41", html_url: "https://github.com/o/r/issues/41", updated_at: "2026-12-11T10:20:00Z", comments: 2, user: { login: "human" } } },
    comments: { 41: [humanComment, { id: 705, created_at: "2026-12-11T10:20:00Z", user: { login: "human" } }] },
    dismiss: []
  };
  await scenario(
    "a newer event in an acked thread is queued before it is marked read",
    newerEvent,
    {
      lastPoll: "2026-12-11T09:00:00Z",
      seen: {},
      reviewEpoch: {},
      pending: [],
      notifications: {
        seen: { "70": "2026-12-11T10:15:00Z" },
        ack: { "70": { key: "o/r#41", stamp: "2026-12-11T10:15:00Z", attempts: 0 } }
      }
    },
    (pending, sent, state) => {
      const dismissed = newerEvent.dismissed || [];
      if (dismissed.indexOf("70") !== -1) return "the newer activity was marked read";
      if (pending.length !== 1 || sent !== 1) return "expected the newer activity to be queued";
      if (!state.notifications.ack["70"] || state.notifications.ack["70"].stamp !== "2026-12-11T10:20:00Z") {
        return "expected the ack to move to the newer stamp";
      }
      return null;
    }
  );

  // A failed listing cannot prove the thread is unchanged: never dismiss.
  const dismissOnFailedList = {
    notifications: [],
    notificationsError: "listing failed",
    dismiss: []
  };
  await scenario(
    "a failed notification listing does not dismiss a pending ack",
    dismissOnFailedList,
    {
      lastPoll: "2026-12-11T09:00:00Z",
      seen: {},
      reviewEpoch: {},
      pending: [],
      notifications: {
        seen: {},
        ack: { "71": { key: "o/r#42", stamp: "2026-12-11T10:15:00Z", attempts: 0 } }
      }
    },
    (_pending, _sent, state) => {
      const dismissed = dismissOnFailedList.dismissed || [];
      if (dismissed.length !== 0) return "a pending ack was dismissed without a listing";
      return state.notifications.ack["71"] ? null : "expected the ack to be preserved";
    }
  );

  // Rotating pagination: one small page of persistent unread noise per run,
  // with an actionable thread on page 2. The fixed first window would never
  // reach it; the cursor does.
  const noisePage = [];
  for (let index = 0; index < 3; index += 1) {
    noisePage.push({
      id: "9" + index,
      unread: true,
      reason: "subscribed",
      updated_at: "2026-12-11T09:00:00Z",
      subject: { title: "noise " + index, type: "Issue", url: "https://api.github.com/repos/o/r/issues/" + (500 + index) }
    });
  }
  const actionableThread = {
    id: "80",
    unread: true,
    reason: "assign",
    updated_at: "2026-12-11T10:05:00Z",
    subject: { title: "item 50", type: "Issue", url: "https://api.github.com/repos/o/r/issues/50" }
  };
  const rotating = {
    notifications: [noisePage, [actionableThread]],
    items: { 50: { number: 50, title: "item 50", html_url: "https://github.com/o/r/issues/50", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } } },
    dismiss: []
  };
  const afterFirstWindow = await scenario(
    "the first notification window cannot see past the noise",
    rotating,
    null,
    (_pending, _sent, state) => (state.notifications.page === 2 ? null : "expected the cursor to advance to page 2")
  );
  await scenario(
    "the next notification window reaches the actionable thread",
    rotating,
    afterFirstWindow,
    (pending) =>
      pending.length === 1 && pending[0].key === "o/r#50" ? null : "expected the actionable thread from page 2"
  );

  // A notification-only item: the search does not see it yet (index lag, or it
  // is not in any of the polled queries). Its queued work must survive later
  // polls - including after the notification was acknowledged - until the
  // runner delivers it.
  const notificationOnly = {
    assigned: [],
    notifications: [
      [{ id: "90", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 60", type: "Issue", url: "https://api.github.com/repos/o/r/issues/60" } }]
    ],
    items: { 60: { number: 60, title: "item 60", html_url: "https://github.com/o/r/issues/60", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } } },
    dismiss: []
  };
  const afterNotificationOnly = await scenario(
    "a notification-only item is queued",
    notificationOnly,
    null,
    (pending, sent, state) =>
      pending.length === 1 && sent === 1 && state.notifications.ack["90"]
        ? null
        : "expected the notification-only item to be queued with an ack"
  );
  const afterNotificationAck = await scenario(
    "notification-only pending work survives the acknowledgement",
    notificationOnly,
    afterNotificationOnly,
    (pending, sent, state) =>
      pending.length === 1 && !state.notifications.ack["90"] && sent === 0
        ? null
        : "expected the queued work to survive the read marker"
  );
  await scenario(
    "notification-only pending work survives a poll that no longer lists the thread",
    { ...notificationOnly, notifications: [] },
    afterNotificationAck,
    (pending) => (pending.length === 1 ? null : "expected the queued work to survive before search discovers it")
  );

  // The same activity arrives through both channels: one queue entry.
  const bothChannels = {
    assigned: [item(14, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 14: [humanComment] },
    notifications: [
      [{ id: "50", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 14", type: "Issue", url: "https://api.github.com/repos/o/r/issues/14" } }]
    ],
    items: { 14: { number: 14, title: "item 14", html_url: "https://github.com/o/r/issues/14", updated_at: "2026-12-11T10:05:00Z", comments: 1, user: { login: "human" } } },
    dismiss: []
  };
  await scenario(
    "a notification for an already queued item does not duplicate it",
    bothChannels,
    null,
    (pending) => (pending.length === 1 && pending[0].kind === "issue assigned" ? null : "expected the single search entry")
  );

  // A human comment on an item tracked by an earlier run: the notification
  // reason is not actionable by itself, the tracked item makes it eligible.
  const trackedActivity = {
    notifications: [[{ id: "60", unread: true, reason: "comment", updated_at: "2026-12-11T10:09:00Z", subject: { title: "item 40", type: "Issue", url: "https://api.github.com/repos/o/r/issues/40" } }]],
    items: { 40: { number: 40, title: "item 40", html_url: "https://github.com/o/r/issues/40", updated_at: "2026-12-11T10:09:00Z", comments: 2, user: { login: "human" } } },
    comments: { 40: [humanComment, { id: 704, created_at: "2026-12-11T10:09:00Z", user: { login: "human" } }] },
    dismiss: []
  };
  await scenario(
    "human activity on a tracked item is queued from its notification",
    trackedActivity,
    { seen: { "o/r#40": { u: "2026-12-11T10:05:00Z", c: 1, e: "2026-12-11T10:05:00Z|human" } }, reviewEpoch: {}, pending: [], lastError: null },
    (pending, sent) => (pending.length === 1 && sent === 1 ? null : "expected one queued activity")
  );

  if (failures) {
    console.log(failures + " scenario(s) failed");
    process.exitCode = 1;
  } else {
    console.log("all scenarios passed");
  }
})();
