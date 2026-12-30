// GitHub block-watch automation template: the dispatcher installs the blocked
// items into the automation args and runs this code unattended in the system
// session's automation location. Every run checks each blocked session's
// blockers through the GitHub MCP issue_read tool and records the sessions
// whose blockers all closed after the baseline in state. The dispatcher reads
// that state and wakes the blocked session itself, so this code never runs in
// a worktree Location and never sends a prompt.
const items = args && Array.isArray(args.items) ? args.items : [];
const previous = state && state.resolved && typeof state.resolved === "object" && !Array.isArray(state.resolved)
  ? state.resolved
  : {};
const resolved = {};
for (const item of items) {
  if (!item || typeof item.sessionID !== "string" || !item.sessionID) continue;
  const blockedAt = Number.isFinite(item.blockedAt) ? item.blockedAt : 0;
  if (previous[item.sessionID] === blockedAt) {
    resolved[item.sessionID] = blockedAt;
    continue;
  }
  const blockers = Array.isArray(item.blockers) ? item.blockers : [];
  let allClosed = true;
  let closedAfterBlock = false;
  for (const blocker of blockers) {
    const [owner, repo] = String(blocker && blocker.path || "").split("/");
    const response = await tools[__MCP__].issue_read({
      owner: owner,
      repo: repo,
      issue_number: blocker.number,
      method: "get"
    });
    const issue = response && response.issue ? response.issue : response;
    if (!issue || issue.state !== "closed" || !issue.closed_at) {
      allClosed = false;
      break;
    }
    if (Date.parse(issue.closed_at) >= blockedAt) closedAfterBlock = true;
  }
  if (allClosed && closedAfterBlock) resolved[item.sessionID] = blockedAt;
}
return { state: { resolved: resolved } };
