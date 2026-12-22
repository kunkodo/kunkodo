---
id: 01a29cbc-49f0-7c1f-ba24-3f2fe1afa69a
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-22T07:51:52Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0002-decision-evidence.md
  - 0007-decision-evidence-and-pointers-on-the-wire.md
  - 0010-decision-stale-in-the-agent-manager.md
  - 0011-decision-the-stale-notice.md
  - packages/protocol/src/Workstream.ts
  - apps/agent-manager/src/KunkodoTools.ts
  - apps/agent-manager/src/CheckerPrompt.ts
---

## Choice

What an agent reads of evidence through the Agent Manager's tools, where 0002
and 0007 leave it open:

- **`get_workstream` gives evidence outlined:** the entry as the log has it,
  without the patch (`diff`) and without each file's `hunks`. The decision
  lists, the project, the commits, the files with their change, previous path,
  binary flag and line counts, the test runs, `cut` and the span stay. The
  tool's description says so. The protocol defines the shape (`EvidenceOutline`,
  `OutlinedEntry`, `outlineEntry`) beside evidence's own, so it follows
  evidence's fields as they change.
- **Every other kind is given whole,** as before, and a kind from a later
  Coordinator stays `unknown` with its raw body.
- **No other agent-facing read carries evidence.** `list_workstreams` and
  `get_session_workstream` give workstreams only, the write tools give back the
  entry written (never evidence), and the stale notice (0011) names decisions,
  turns and at most ten files each. The checker is given evidence through its
  prompt, with its share of 60,000 characters of patches, at most 50 of each
  evidence's files, and now at most ten of the files the session touched for
  each decision, with a count of the rest, as the notice names them.

## Options rejected

- **The whole entry, as before.** `write_decision` and the stale notice tell an
  agent to read the workstream with `get_workstream` first, and one full
  evidence entry is about 200,000 characters of patch and 2,000 hunks: one
  decision and its evidence made 208,000 characters (the whole branch's review),
  and every evidence entry of the log comes with each read. The agent can read
  the changes in its own checkout; the outline tells it which commits and files
  to look at.
- **An empty `diff` and empty `hunks`.** The entry would still decode as
  evidence, but it would say there was no patch and no hunk, which is false: a
  reader could not tell a cut-away patch from none.
- **A tool of its own for a decision's evidence, with the patch.** No agent
  needs the patch through Kunkodo: the checker has it in its prompt, and the
  working agent has the repository. A tool can be added when one does.
- **The outline cut further,** files past some count or commits past some count.
  With every list at its bound and paths and subjects of an ordinary length, an
  outline is about 55,000 characters (`KunkodoTools.test.ts`), a quarter of the
  patch alone; the files are what stale and the engineer compare, and `cut`
  already says when the evidence was cut.

## Rationale

Evidence is for the engineer and the checker to judge a turn; the agents read
the log to see what was decided and why. Outlining evidence keeps the decisions,
what each turn changed and whether its tests passed in what an agent reads, at
the size of the rest of the log, while the patch stays in the record for the app
and the checker.
