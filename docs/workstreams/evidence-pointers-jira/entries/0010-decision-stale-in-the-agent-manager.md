---
id: 01a29a69-1b40-7a55-8190-2a9b4b9e7eca
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T21:01:49Z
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
  - docs/workstreams/evidence-pointers-jira/entries/0003-decision-stale.md
  - docs/workstreams/evidence-pointers-jira/entries/0008-decision-stale-verdicts-in-the-store.md
  - docs/workstreams/evidence-pointers-jira/entries/0009-decision-capture-and-deliver-turn-evidence.md
  - docs/workstreams/decision-review/entries/0028-decision-capture-the-turn-before-dispatch.md
  - apps/agent-manager/src/Stale.ts
  - apps/agent-manager/src/StaleOverlap.ts
---

## Choice

How the Agent Manager finds the approved decisions a turn touched and gives them
to the checker (0003), where 0003 and 0008 leave it open:

- **A scan after every boundary.** The boundary's transaction (0009) also
  records a stale scan for the turn, for every ordinary session. A worker
  outside the session lock takes the scans in turn order, one at a time, as the
  evidence worker takes evidence.
- **The turn's changed files** are the paths that differ between the previous
  boundary's snapshot (the session's start for turn 1) and this one, both sides
  of a rename or copy (`git diff-tree --name-status`). Without both trees
  nothing is compared. A turn that changed no file asks the Coordinator nothing.
- **The decisions compared** are those of the session's workstream at the scan
  (`FindSessionWorkstream`), read with `ListEntries`, that
  `deriveDecisionStates` has `approved`, whose evidence entry (either list)
  names the session's own `project`. A decision the session wrote in the turn or
  later is left out, as the Coordinator refuses a verdict on it (0008). One
  touches when any `path` or `previousPath` of its evidence's files is among the
  changed files. **Decisions of other workstreams are not compared,** even in
  the same repository: the Coordinator takes a verdict only in the check's own
  workstream.
- **What a scan keeps,** in one transaction with the end of the scan: a notice
  for the session (0011), and with the checker on, the decisions and files it
  touched, with the turn due for a check in that workstream (a `decision_turns`
  row, as a turn that wrote decisions).
- **A check waits for its scans.** The checker takes no turn of a session while
  a scan of that session through that turn is still due, so a turn that both
  wrote decisions and touched approved ones gets one checker with both. Later
  checks still wait for the previous checker to close (0028).
- **Failures.** A Coordinator that is not running or does not answer, and a
  store failure, keep the scan due, retried after one second, doubling up to 30,
  and resumed at startup. No Coordinator set up on the machine, an unknown
  session or workstream, or git failing or taking over 30 seconds, end the scan
  with nothing found.
- **What the checker is given:** the decisions touched by the session's turns
  after its last checked turn and through this one, merged with their files,
  read again from the log when the checker starts: one no longer approved is
  left out, and a checker with neither decisions of its own nor touched ones
  does not start. At most 100; the rest are counted. Each is a
  `kunkodo-approved-decision` element: the decision, the files touched, its
  evidence's files (at most 50) and its patch, 60,000 characters shared among
  them, beside the diff and tool calls since the last check as before.
- **`write_check`** takes an optional `stale` list of
  `{ decisionId, verdict: upended | holds, reason }`. The Agent Manager refuses
  a verdict on a decision that checker was not given, and a check without one
  for each it was given, as it does results (decision-review 0013). A check of a
  turn that wrote no decision has empty `results`.

## Options rejected

- **Scanning before the boundary's dispatch,** under the lock. It would read the
  Coordinator on the prompt path, which 0009 rejected for evidence.
- **Scanning only with the checker on.** The notice (0003) needs the overlap
  either way.
- **Comparing with every workstream of the project.** The Coordinator refuses a
  verdict outside the check's workstream (0008), so a checker could not record
  one; and the session is told of decisions in work it is part of.
- **Computing the overlap in the checker's own start.** It would have no changed
  files of the turn alone, and a turn with no decision of its own would never
  reach it.
- **Starting the checker without waiting for the scan.** A turn that wrote
  decisions could get its check before the scan, and a second checker for the
  same turn would be refused.
- **Comparing hunks, not files.** 0003: lines alone do not decide it; the
  checker judges, and the file is the cheap filter.

## Rationale

The scan keeps git and the Coordinator off the prompt path and survives a
restart, as evidence does. Most turns change nothing or touch nothing, so they
cost one local query. Waiting for the scan keeps one checker per turn with
everything it has to judge.
