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

- **The decisions,** whole, in workstream log order. A decision is eligible if
  this session wrote it in this workstream at or before the checked turn and no
  check's results name it yet (0028). The prompt names at most 100 and says how
  many are left out.
- **Reports in the interval,** as the agent's untrusted account. The prompt
  holds up to 100 reports and 100,000 code units of report text and indicates
  omissions.
- **The diff** between two snapshots of the session's folder. A snapshot is a
  tree object in the repository's object database, written through an index of
  its own in a temporary folder (`read-tree HEAD`, `add --all`, `write-tree`):
  the engineer's index, branches, stash and files are never touched, and files
  that git ignores are left out. No hook of the repository's runs
  (`core.hooksPath` is an empty folder of the snapshot's own), and no filter:
  every filter driver that git's config names has its `clean` and `process`
  emptied for the snapshot, so a file under Git LFS, for one, goes into the tree
  as it is in the folder, and no command of the repository's runs. The cost:
  such a file is stored whole in the object database until git prunes it. One is
  taken as a session is created (only HEAD's tree for a worktree just made,
  which holds nothing else), and one at the end of each turn due for a check.
  The diff is `git diff-tree` between the previous checked turn's tree, or the
  start's, and the tree taken at the end of this turn.
- **The tool calls** from the Agent Manager's own log between the cursors that
  the two snapshots noted: name, kind, status, input and output, each cut short.
  The log is read a page at a time, and only what a prompt holds is kept: at
  most 500 calls, each name, title, input and output cut at its bound; the
  updates of later calls are counted, their ids not kept.
- **The engineer's rules,** up to 10,000 characters.

What others wrote is in `<kunkodo-*>` elements, escaped as events are (0014).
The diff is cut at 200,000 characters and the tool calls at 100,000, at a line,
and the prompt says how much is left out. Git's output past the diff's bound is
read and counted, never kept.

A turn is marked due in the same transaction that records its snapshot. It stays
due until its checker session exists or the engineer is told why. A start of the
Agent Manager starts the checkers that a crash left due. Without a snapshot (a
session from before this version, a snapshot that failed or took more than 30
seconds, a tree that git has since pruned), the prompt says there is no diff,
and the checker reads the files.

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
- **Running the repository's clean filters.** They are commands of the
  repository's, and Git LFS's writes to the repository's own store.
- **No snapshot where a filter is configured.** Git LFS is often configured for
  every repository, so its users would never get a diff.

## Rationale

0003 wants the check to rest on what the agent did, not on its account. The diff
and the log are that evidence; putting them in the prompt gives both agents the
same input, with nothing to run and nothing to ask for.
