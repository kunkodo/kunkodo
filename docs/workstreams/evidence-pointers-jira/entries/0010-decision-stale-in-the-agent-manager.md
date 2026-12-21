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

- **From its own records, at the boundary.** In 5b every evidence entry is
  written by this machine's Agent Manager (another machine's sessions are epic
  7's), so the overlap needs no Coordinator. The boundary's transaction (0009)
  also keeps, with no other call:
  - **each boundary that evidences decisions:** one per workstream whose
    decision attempts are due at it (own or late, as 0009 makes them due), with
    the session's project and the files its turn changed (`decision_boundaries`,
    `decision_boundary_files`, migration 0015). Its file list comes from the
    local snapshots, so it is there before the evidence entry is built or
    delivered;
  - **the touches:** every earlier such boundary of the same project, but the
    session's own of this turn, whose files include a file this turn changed,
    with the files in common (`stale_touches`);
  - **the checker's setting at this boundary:** with it on, each workstream
    touched has the turn due for a check, as a turn that wrote decisions does. A
    change of the setting afterwards changes nothing for that turn.
- **The turn's changed files** are the paths that differ between the previous
  boundary's tree (the session's start for turn 1) and this one, both sides of a
  rename or copy (`git diff-tree --name-status`): two trees, no files read,
  under the lock that takes the snapshot, and only when the boundary evidences
  decisions or the project has such boundaries. Without both trees, or when git
  fails or takes over 30 seconds, nothing is touched.
- **The Coordinator only filters,** when a touch is used, by its log: which
  decisions the touched boundary evidenced (its evidence entry's lists, or
  before that entry is written, the session's decisions of that turn and, for a
  late boundary, its uncovered ones of the turn before, as the evidence worker
  will list them), and which of them are `approved` by `deriveDecisionStates`,
  never the session's own of the touching turn or later (0008). Only touches of
  the workstream the session is in then count: **decisions of other workstreams
  are not judged,** even in the same repository, since the Coordinator takes a
  verdict only in the check's own workstream.
- **What the checker is given:** when it starts, the touches of the session's
  turns after its last checked turn and through this one, filtered as above,
  each decision once with every file. A checker with neither decisions of its
  own nor touched ones does not start. At most 100, those that went longest
  without a stale verdict first, so the rest come first the next time. Each is a
  `kunkodo-approved-decision` element: the decision, the files touched, its
  evidence's files (at most 50) and its patch, 60,000 characters shared among
  them, or a line saying the evidence is not written yet.
- **`write_check`** takes an optional `stale` list of
  `{ decisionId, verdict: upended | holds, reason }`. The Agent Manager refuses
  a verdict on a decision that checker was not given, and a check without one
  for each it was given, as it does results (decision-review 0013). A check of a
  turn that wrote no decision has empty `results`. When the Coordinator refuses
  the check because a decision with a verdict is no longer approved
  (`not_approved` or `stale`: a person reviewed it, or a check made it stale,
  after the checker was given it), the Agent Manager leaves out exactly that
  verdict and writes the rest under the same key; a refused write keeps no key.
  Any other refusal, and an unconfirmed write, fail as they were.
- **A check that fails waits alone.** The checker's worker retries a check that
  failed for the store or the connection after one second, doubling up to 30,
  for that session alone; other sessions' checks go on meanwhile. The checker's
  ordering (decision-review 0028) is unchanged.

## Options rejected

- **A scan after the boundary, through the Coordinator** (this entry's first
  form). Asynchronous, it raced everything near it: a check started before the
  scan, a prompt dispatched before it, the checker's setting read when it
  finished, evidence not yet delivered when it read the log, and one failing
  scan held every session's. The boundary has all it needs locally.
- **Reading the evidence entries' files from the Coordinator.** An entry not yet
  built or delivered would be missed, and nothing reconsiders a turn later.
- **Judging the touches at the boundary.** Whether a decision is still approved
  can change before it is used; the checker and the notice read it when they
  need it.
- **Comparing with every workstream of the project.** The Coordinator refuses a
  verdict outside the check's workstream (0008), so a checker could not record
  one; and the session is told of decisions in work it is part of.
- **Failing the whole check for a verdict the Coordinator refuses.** The turn's
  own results would be lost to a review the engineer made meanwhile, and the
  checker could not write them again without the verdict.
- **Comparing hunks, not files.** 0003: lines alone do not decide it; the
  checker judges, and the file is the cheap filter.

## Rationale

Everything the overlap needs is on this machine at the boundary, so it is
decided there, once, in one transaction, and survives a restart with the
snapshot. The Coordinator is asked only what only it knows, the decisions'
status, when that is needed, so a slow or failing Coordinator delays no other
session's work.
