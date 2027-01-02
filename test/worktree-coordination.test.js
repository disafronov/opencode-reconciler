// Deterministic regression tests for the dispatcher worktree lifecycle.
//
// The dispatcher is the only owner of worktrees: it provisions them and removes
// the ones no session owns. Each test extracts the exact shell command from
// dispatcher.automation.json - the deployed artifact - runs it against a temporary
// git repository and a fake OpenCode CLI, and asserts on the filesystem and
// the payload output. Nothing here talks to a real server.
//
// The safety rules under test (README.md, "Session and worktree
// lifecycle"): a complete paginated inventory with strict cursor and entry
// validation, fail-closed inventory handling, canonical ownership
// revalidation right before a removal, preservation of dirty, unpushed and
// live worktrees, and removal without killing - forcing only a clean worktree
// git refuses solely because it initialised a submodule.
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const h = require("./helpers");

const DISPATCHER = h.loadCommand("dispatcher.automation.json");

// Run one dispatcher pass in the sandbox.
function run(box) {
  return h.run(box, DISPATCHER);
}

// Queue one dispatchable item: the dispatcher provisions its worktree before
// starting the session. The repository is the sandbox one, so the clone step
// is skipped and only the worktree branch is exercised.
function queueItem(box, number) {
  h.setControl(box, {
    sessions: { "": { data: [h.systemSession()] } },
    automations: {
      data: [{
        name: "poller-github",
        state: {
          pending: [{
            key: "acme/demo#" + number,
            contractVersion: 2,
            ticketType: "issue",
            number,
            stamp: "2026-12-14T08:00:00.000Z",
            title: "acme/demo#" + number + ": disable IPv6 by default",
            text: "Disable IPv6 by default.",
            dispatch: true,
            repo: "acme/demo",
            directory: box.repo
          }]
        }
      }]
    }
  });
}

// The source-scoped worktree path the dispatcher derives for a queued item.
function worktreeFor(box, number) {
  const digest = crypto.createHash("sha1").update(["poller-github", "acme/demo", "issue", number].join("|")).digest("hex").slice(0, 8);
  const sessionID = ("ses_github_acme_demo_issue_" + number + "_" + digest).toLowerCase();
  const token = crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
  return path.join(box.worktrees, "dispatch-issue-" + number + "-" + token);
}

// --- inventory -----------------------------------------------------------

test("dispatcher keeps a worktree owned by a session", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-owned");
  h.setControl(box, { sessions: { "": { data: [h.systemSession(), h.ownerSession(worktree)] } } });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "an owned worktree must survive cleanup");
  assert.doesNotMatch(out, /orphan worktree removed/);
});

test("dispatcher pages the session inventory to its end", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-page-two");
  // The owner sits on the second page: a first-page-only inventory would
  // mistake the worktree for an orphan.
  h.setControl(box, {
    sessions: {
      "": { data: [h.systemSession()], cursor: { previous: null, next: "page-2" } },
      "page-2": { data: [h.ownerSession(worktree)], cursor: { previous: null, next: null } }
    }
  });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "a session on a later page still owns its worktree");
  assert.doesNotMatch(out, /orphan worktree removed/);
});

test("dispatcher fails closed when a session page is unavailable", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-inventory-error");
  h.setControl(box, {
    sessions: {
      "": { data: [h.systemSession()], cursor: { previous: null, next: "page-2" } },
      "page-2": { error: "session service unavailable" }
    }
  });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "an unavailable page is not proof of orphanhood");
  assert.match(out, /cleanup skipped: session inventory unavailable/);
});

test("dispatcher fails closed on a malformed session page", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-inventory-malformed");
  h.setControl(box, { sessions: { "": { data: [h.systemSession()], malformed: true } } });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "a page without a cursor is not proof of orphanhood");
  assert.match(out, /cleanup skipped: session inventory unavailable: the API returned an incomplete session page/);
});

test("dispatcher fails closed when cursor.next is missing", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-cursor-missing");
  // A terminal page says next is null explicitly; a page without the key is a
  // truncated response, not the end of the listing.
  h.setControl(box, { sessions: { "": { data: [h.systemSession()], cursor: { previous: null } } } });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "a page without cursor.next is not proof of orphanhood");
  assert.match(out, /cleanup skipped: session inventory unavailable: the API returned an invalid session cursor/);
});

test("dispatcher fails closed on an invalid cursor.next", (t) => {
  for (const next of ["", 42, { page: 2 }]) {
    const box = h.sandbox(t);
    const worktree = h.addWorktree(box, "issue-cursor-invalid");
    h.setControl(box, { sessions: { "": { data: [h.systemSession()], cursor: { previous: null, next } } } });

    const out = run(box);

    assert.ok(fs.existsSync(worktree), "an invalid cursor is not proof of orphanhood: " + JSON.stringify(next));
    assert.match(out, /cleanup skipped: session inventory unavailable: the API returned an invalid session cursor/);
  }
});

test("dispatcher fails closed on a malformed session entry", (t) => {
  // An entry without an id or a usable location could hide a worktree owner,
  // so it invalidates the inventory instead of being skipped.
  const entries = [
    null,
    { id: "ses_no_location" },
    { id: "", location: { directory: "/srv" } },
    { id: "ses_bad_location", location: { directory: 42 } },
    { location: { directory: "/srv" } }
  ];
  for (const entry of entries) {
    const box = h.sandbox(t);
    const worktree = h.addWorktree(box, "issue-malformed-entry");
    h.setControl(box, { sessions: { "": { data: [h.systemSession(), entry] } } });

    const out = run(box);

    assert.ok(fs.existsSync(worktree), "a malformed entry is not proof of orphanhood: " + JSON.stringify(entry));
    assert.match(out, /cleanup skipped: session inventory unavailable: the API returned a malformed session entry/);
  }
});

test("dispatcher fails closed when the inventory lacks the system session", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-inventory-empty");
  // A well-formed but empty listing is not trusted: the system session is
  // part of the desired state, so its absence means the dispatch system is
  // broken, not that every worktree is disposable.
  h.setControl(box, { sessions: { "": { data: [] } } });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "an implausible inventory must not remove worktrees");
  assert.match(out, /the system session is missing from the inventory/);
});

// --- ownership -----------------------------------------------------------

test("dispatcher revalidates ownership before removing a worktree", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-late-session");
  // Call 1 is the pass listing, call 2 the cleanup inventory, call 3 the
  // revalidation right before the removal: it sees the new session.
  h.setControl(box, {
    sessions: [
      { data: [h.systemSession()] },
      { data: [h.systemSession()] },
      { data: [h.systemSession(), h.ownerSession(worktree)] }
    ]
  });

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "a session created after the inventory must protect the worktree");
  assert.match(out, /gained a session; kept/);
});

test("dispatcher compares ownership on canonical paths", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-symlinked");
  // The session records a symlinked path for the same worktree.
  const link = path.join(box.root, "worktree-link");
  fs.symlinkSync(worktree, link);
  h.setControl(box, { sessions: { "": { data: [h.systemSession(), h.ownerSession(link)] } } });

  run(box);

  assert.ok(fs.existsSync(worktree), "a symlinked owner path still owns the worktree");
});

// --- preservation --------------------------------------------------------

test("dispatcher preserves a dirty worktree", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-dirty");
  fs.writeFileSync(path.join(worktree, "notes.txt"), "work in progress\n");

  const out = run(box);

  assert.ok(fs.existsSync(path.join(worktree, "notes.txt")), "uncommitted work must survive cleanup");
  assert.match(out, /kept \(dirty\)/);
});

test("dispatcher preserves unpushed commits", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-unpushed");
  fs.writeFileSync(path.join(worktree, "change.txt"), "committed but not pushed\n");
  h.git(worktree, ["add", "change.txt"]);
  h.git(worktree, ["commit", "-m", "local work"]);

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "unpushed commits must survive cleanup");
  assert.match(out, /kept \(unpushed commits \(1\)\)/);
});

test("dispatcher preserves a worktree with live processes and never kills them", async (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-live");
  // A process whose cwd is inside the worktree may change it at any moment.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: worktree, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await h.waitFor(() => child.pid && fs.existsSync("/proc/" + child.pid), "the live process");

  const out = run(box);

  assert.ok(fs.existsSync(worktree), "a worktree with live processes must survive cleanup");
  assert.match(out, /kept \(processes running/);
  assert.equal(child.exitCode, null, "cleanup must never kill worktree processes");
  assert.equal(child.signalCode, null, "cleanup must never signal worktree processes");
});

// Add a repository submodule at mod/ and re-anchor origin/main so fresh
// worktrees contain it. The submodule is a local repository: no network.
function addSubmodule(box) {
  const source = path.join(box.root, "submodule-source");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "README.md"), "submodule\n");
  h.git(source, ["init", "-b", "main"]);
  h.git(source, ["config", "user.name", "Dispatch Test"]);
  h.git(source, ["config", "user.email", "dispatch-test@example.com"]);
  h.git(source, ["add", "."]);
  h.git(source, ["commit", "-m", "init"]);
  h.git(box.repo, ["-c", "protocol.file.allow=always", "submodule", "add", source, "mod"]);
  h.git(box.repo, ["commit", "-m", "add submodule"]);
  h.git(box.repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

// A worktree whose submodule was initialised, like a session that ran the
// repository's own setup in its checkout.
function initializedSubmoduleWorktree(box, branch) {
  const worktree = h.addWorktree(box, branch);
  h.git(worktree, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
  return worktree;
}

// --- removal -------------------------------------------------------------

test("dispatcher removes a clean orphan without forcing", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-clean");
  h.setControl(box, { sessions: { "": { data: [h.systemSession()] } } });

  const out = run(box);

  assert.equal(fs.existsSync(worktree), false, "a clean, unowned worktree is still cleaned up");
  assert.match(out, /orphan worktree removed/);
  const registered = h.git(box.repo, ["worktree", "list", "--porcelain"]);
  assert.equal(registered.includes(worktree), false, "git no longer registers the removed worktree");
});

test("dispatcher does not force-remove a normal clean orphan", (t) => {
  const box = h.sandbox(t);
  h.addWorktree(box, "issue-no-force");
  // Record every git invocation the dispatcher makes.
  const log = path.join(box.root, "git.log");
  // Resolve the real git before the dispatcher's PATH is changed for it.
  const realGit = require("node:child_process").execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(box.bin, "git");
  fs.writeFileSync(wrapper, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + JSON.stringify(log) + "\nexec " + JSON.stringify(realGit) + " \"$@\"\n", { mode: 0o755 });
  h.setControl(box, { sessions: { "": { data: [h.systemSession()] } } });

  run(box);

  const calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  const removals = calls.filter((call) => call.includes("worktree remove"));
  assert.equal(removals.length, 1, "the clean orphan is removed");
  assert.equal(removals[0].includes("--force"), false, "removal must not force");
});

test("dispatcher removes a clean orphan worktree with initialised submodules", (t) => {
  const box = h.sandbox(t);
  addSubmodule(box);
  const worktree = initializedSubmoduleWorktree(box, "issue-submodule");
  assert.equal(h.git(worktree, ["status", "--porcelain"]).trim(), "", "the fixture worktree is clean");
  h.setControl(box, { sessions: { "": { data: [h.systemSession()] } } });
  // Record every git invocation the dispatcher makes.
  const log = path.join(box.root, "git.log");
  const realGit = require("node:child_process").execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(box.bin, "git");
  fs.writeFileSync(wrapper, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + JSON.stringify(log) + "\nexec " + JSON.stringify(realGit) + " \"$@\"\n", { mode: 0o755 });

  const out = run(box);

  assert.equal(fs.existsSync(worktree), false, "a clean submodule worktree is still cleaned up");
  assert.match(out, /orphan worktree removed/);
  assert.doesNotMatch(out, /orphan worktree remove failed/);
  const removals = fs.readFileSync(log, "utf8").split("\n").filter((call) => call.includes("worktree remove"));
  assert.equal(removals.length, 2, "git refuses the plain removal, then the forced retry succeeds");
  assert.equal(removals[0].includes("--force"), false, "the first attempt never forces");
  assert.equal(removals[1].includes("--force"), true, "only the submodule refusal is retried with force");
});

test("dispatcher preserves a worktree whose submodule has uncommitted changes", (t) => {
  const box = h.sandbox(t);
  addSubmodule(box);
  const worktree = initializedSubmoduleWorktree(box, "issue-submodule-dirty");
  fs.writeFileSync(path.join(worktree, "mod", "notes.txt"), "submodule work in progress\n");
  h.setControl(box, { sessions: { "": { data: [h.systemSession()] } } });

  const out = run(box);

  assert.ok(fs.existsSync(path.join(worktree, "mod", "notes.txt")), "submodule work must survive cleanup");
  assert.match(out, /kept \(dirty\)/);
  assert.doesNotMatch(out, /orphan worktree remove failed/);
});

// --- provisioning --------------------------------------------------------

test("dispatcher provisions a worktree from the remote default branch", (t) => {
  const box = h.sandbox(t);
  // Not every repository defaults to main: origin/HEAD records the real one.
  h.git(box.repo, ["branch", "-m", "main", "master"]);
  h.git(box.repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  h.git(box.repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
  h.git(box.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
  const head = h.git(box.repo, ["rev-parse", "HEAD"]).trim();
  queueItem(box, 7);

  const out = run(box);

  const worktree = worktreeFor(box, 7);
  assert.ok(fs.existsSync(worktree), "the worktree is provisioned");
  assert.equal(h.git(worktree, ["rev-parse", "HEAD"]).trim(), head, "the ticket branch starts at the default branch");
  assert.doesNotMatch(out, /worktree failed/);
});

test("dispatcher falls back to the checked-out branch's upstream without origin/HEAD", (t) => {
  const box = h.sandbox(t);
  // No origin/HEAD and no origin/main: the branch upstream is the next anchor.
  h.git(box.repo, ["remote", "add", "origin", box.repo]);
  h.git(box.repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
  h.git(box.repo, ["branch", "-m", "main", "develop"]);
  h.git(box.repo, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
  h.git(box.repo, ["config", "branch.develop.remote", "origin"]);
  h.git(box.repo, ["config", "branch.develop.merge", "refs/heads/develop"]);
  const head = h.git(box.repo, ["rev-parse", "HEAD"]).trim();
  queueItem(box, 8);

  run(box);

  const worktree = worktreeFor(box, 8);
  assert.ok(fs.existsSync(worktree), "the worktree is provisioned");
  assert.equal(h.git(worktree, ["rev-parse", "HEAD"]).trim(), head, "the ticket branch starts at the upstream");
});
