---
id: 01a2a0f1-b727-7b30-8c81-339272551654
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-23T03:28:45Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29cbc-49f0-7c1f-ba24-3f2fe1afa69a # evidence outlined for agents (evidence-pointers-jira 0017)
links:
  - docs/workstreams/workflows/entries/0014-decision-authoring-by-chat.md
  - docs/workstreams/evidence-pointers-jira/entries/0017-decision-evidence-outlined-for-agents.md
  - docs/workstreams/workstream-coordinator-core/entries/0018-decision-mcp-tools.md
  - apps/agent-manager/src/WorkstreamTools.ts
  - apps/agent-manager/src/ToolAnswers.ts
---

## Choice

How `get_workstream` answers, for Claude and Codex alike, now that a workflow
can add an entry for each of its writes:

- **In pages of at most 11,000 bytes** of JSON, the bound 0014 measured for the
  workflow tools. Entries come in log order, as many as fit. `nextEntry` names
  the first one left out, and the same call with it as `fromEntry` goes on from
  there. It is missing on the last page. The tool's description tells the agent
  to go on while there is one. An entry never moves, and new ones go at the end,
  so nothing written between two pages is missed.
- **A decision's status is still the whole log's.** The Agent Manager reads the
  whole log from the Coordinator for each page and derives every status from it,
  so a decision on the first page says that an entry on a later one superseded
  or disputed it.
- **The first page has the workstream** and the ten sessions put in it last,
  with `sessionCount` for all of them. The other pages have entries only.
- **What no page has room for is outlined,** in an answer of its own shape:
  `cutId`, its kind, a decision's status and whether it needs review, and an
  `outline` with each text over 200 characters cut to its start and its length,
  and each list to its first ten items and how many more there are. That is so
  for one entry, and for a workstream with a long brief or many links.
- **`item` reads one in full,** an entry by its id or the workstream by its own,
  as it is or, where it is too long for that, as its JSON in parts.

**evidence-pointers-jira 0017, restated.** It is superseded whole, since two
parts of it no longer hold: that every kind but evidence is given whole, and
that evidence's outline is not cut further. Both let one entry pass what an
agent is shown. What holds:

- **`get_workstream` gives evidence outlined:** the entry as the log has it,
  without the patch (`diff`) and without each file's `hunks`. The decision
  lists, the project, the commits, the files with their change, previous path,
  binary flag and line counts, the test runs, `cut` and the span stay. The
  protocol defines the shape (`EvidenceOutline`, `OutlinedEntry`,
  `outlineEntry`). With all its lists full it is about 55,000 characters, so a
  page then shows it cut as above, and `item` gives all of it.
- **Any other kind is given whole where a page has room for it,** and a kind
  from a later Coordinator with its raw body.
- **No other agent-facing read carries evidence.** `list_workstreams` and
  `get_session_workstream` give workstreams only, the write tools give back the
  entry written (never evidence), and the stale notice names decisions, turns
  and at most ten files each. The checker is given evidence through its prompt,
  with its share of 60,000 characters of patches, at most 50 of each evidence's
  files, and at most ten of the files the session touched for each decision,
  with a count of the rest.

## Options rejected

- **The whole record in one answer,** as before. A workstream with 1,000
  workflow pointers answered with 549,950 bytes (the whole branch's review).
  Codex cuts the middle out of an answer over 12,000 bytes, so its agent read
  neither the decisions there nor that they were missing, and Claude Code saves
  a long one to a file.
- **A page of a fixed number of entries.** One decision can have 300,000
  characters and one note ten.
- **Newest first.** The agent is told to read the decisions before it makes one
  that relates to them. It still needs all of them, and a log read backwards
  puts each dispute and supersede before what it is about.
- **Leaving out what is too long,** or answering with it whole. The first hides
  a decision; the second is cut by the agent's own program without a word.
- **Pages from the Coordinator.** A status needs the whole log wherever it is
  derived, and the log is read on one machine. It can be added without a change
  to the tool (workstream-coordinator-core's backlog has it).
- **A filter by kind,** beside the pages. It would spare an agent that only
  wants decisions the pointers and evidence between them. The pages bound the
  answer without it, so it waits in the backlog.

- **Evidence with its patch, with an empty patch, or through a tool of its own**
  (0017). The patch is in the agent's own checkout and the checker's prompt, an
  empty one would say that there was none, and no agent needs it here.

## Rationale

The bound is what an agent is really shown, so it holds for every answer rather
than for the usual one. An outline that names what it leaves out, and how to
read it, keeps the record complete for the agent that needs it.
