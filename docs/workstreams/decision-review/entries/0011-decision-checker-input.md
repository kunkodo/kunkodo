---
id: 01a2906b-e44f-797b-a1e5-d742365ff4f4
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T22:28:39Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-the-checker.md
  - apps/agent-manager/src/Snapshots.ts
  - apps/agent-manager/src/CheckerPrompt.ts
  - apps/agent-manager/src/Checker.ts
---

## Choice

The checker gets everything it checks in its first prompt:

- **The report and the decisions,** whole: the decisions that the reporting
  session wrote since its previous report, by log order, at most 100 (the most
  one check holds; the prompt says how many are left out).
- **The diff** between two snapshots of the session's folder. A snapshot is a
  tree object in the repository's object database, written through an index of
  its own in a temporary folder (`read-tree HEAD`, `add --all`, `write-tree`):
  the engineer's index, branches, stash and files are never touched, no hook
  runs, and files that git ignores are left out. One is taken as a session is
  created (only HEAD's tree for a worktree just made, which holds nothing else),
  and one at each report, once per report. The diff is `git diff-tree` between
  the previous report's tree, or the start's, and this report's.
- **The tool calls** from the Agent Manager's own log between the cursors that
  the two snapshots noted: name, kind, status, input and output, each cut short.
- **The engineer's rules,** up to 10,000 characters.

What others wrote is in `<kunkodo-*>` elements, escaped as events are (0014).
The diff is cut at 200,000 characters and the tool calls at 100,000, at a line,
and the prompt says how much is left out. Without a snapshot (a session from
before this version, a snapshot that failed or took more than 30 seconds, a tree
that git has since pruned), the prompt says there is no diff, and the checker
reads the files.

## Options rejected

- **Files that the checker reads.** Claude's checker has no command to run, and
  a file outside the folder would ask for a permission that nobody may be asked
  for; inside the folder it would change the engineer's work.
- **The diff from a commit.** A session's work is mostly uncommitted, and on a
  shared checkout the engineer's own changes would show as the agent's.
- **A stash or a temporary commit** for the snapshot. Both change what the
  engineer sees in git; a tree that nothing refers to does not.
- **The whole diff, uncut.** One large generated file would fill the model's
  context before the evidence it needs.

## Rationale

0003 wants the check to rest on what the agent did, not on its account. The diff
and the log are that evidence; putting them in the prompt gives both agents the
same input, with nothing to run and nothing to ask for.
