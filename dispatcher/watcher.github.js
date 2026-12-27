// GitHub block-watch automation template: the dispatcher replaces every
// placeholder and installs the resulting code action on the blocked session.
// The common dispatcher renders the generic blocker items; this GitHub
// template derives the owner/repo pair and checks GitHub issue closure.
const items = __ITEMS__;
const blockedAt = __BLOCKED_AT__;
const refs = items.map(function (item) {
  return item.display;
}).join(", ");
const wakePrompt = __WAKE_TEMPLATE__.replace("{refs}", function () { return refs; });
let allClosed = true;
let resolvedAfterBlock = false;
for (const item of items) {
  const [owner, repo] = item.path.split("/");
  const response = await tools[__MCP__].issue_read({
    owner: owner,
    repo: repo,
    issue_number: item.number,
    method: "get"
  });
  const issue = response && response.issue ? response.issue : response;
  if (!issue || issue.state !== "closed" || !issue.closed_at) {
    allClosed = false;
    break;
  }
  if (Date.parse(issue.closed_at) >= blockedAt) resolvedAfterBlock = true;
}
if (!allClosed) return { state: { runs: ((state && state.runs) || 0) + 1 } };
if (!resolvedAfterBlock) return { done: true, state: { alreadyClosed: true } };
return { done: true, state: { woke: true }, send: { prompt: wakePrompt } };
