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
  - apps/agent-manager/src/FairRetries.ts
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
    `decision_boundary_files`, migration 0015);
  - **the touches:** every earlier such boundary of the same project, but the
    session's own of this turn, whose files include a file this turn changed,
    with the files in common and the touched boundary's workstream
    (`stale_touches`). The query's plan is fixed with `CROSS JOIN`: each changed
    path, its boundary files through the path index, then their boundaries by
    key, so its cost follows the turn's changes, not the history;
  - **the checker's setting at this boundary:** with it on, each workstream
    touched has the turn due for a check, marked as due for touches alone unless
    the turn wrote decisions there, and each touch keeps that setting. A change
    of the setting afterwards changes nothing for that turn. Only a touch made
    with the checker on is ever given to a check, then or later; one made with
    it off is told in the notice alone (`check_due`, as `findTouches` reads it).
- **The turn's changed files** are the paths that differ between the previous
  boundary's tree (the session's start for turn 1) and this one, both sides of a
  rename or copy (`git diff-tree --name-status`): two trees, no files read, at
  every boundary where both trees exist (a few milliseconds), under the lock
  that takes the snapshot. When git fails or takes over 30 seconds, nothing is
  touched.
- **Which decisions a touched boundary evidenced is read, never inferred:** the
  lists of its evidence entry in the Coordinator's log. Until that entry is
  written, the touch waits: 0007 puts a late decision in its own turn's entry if
  it commits before that entry is written, so only the written entry says which
  boundary a decision belongs to. A boundary whose evidence was refused or
  skipped evidences nothing.
- **Each touch is judged in its own workstream,** the touched boundary's, by
  that workstream's log, wherever the touching session is now: the decisions
  that are `approved` by `deriveDecisionStates`, never the session's own of the
  touching turn or later (0008). The log is indexed once per read, whatever the
  number of touches.
- **A pending touch holds no other check.** A turn due for its own decision
  writes is checked at once, with the touches whose evidence is written. A turn
  due for touches alone waits only while all of its touches wait for their
  evidence. A touch is judged once a check given it is written (the touches a
  checker was given are kept with its run); until then a later check gives it
  again. When a touched boundary's evidence is written, its touches with the
  checker on at their boundary that no check judged are due for a check of
  touches alone at the touching session's latest boundary, unless a due check
  will cover them; when that boundary has its check already, the session's next
  boundary with the checker on makes them due.
- **What the checker is given:** when it starts, the checker of a workstream
  gets the touches there of the session's turns through this one that no written
  check judged and whose evidence is written, each decision once with every
  file; and the session's own uncovered decisions only when the turn wrote
  decisions there. A checker with neither does not start, and those touches are
  judged, with nothing in force to check. At most 100 touched decisions, those
  that went longest without a stale verdict first. Each is a
  `kunkodo-approved-decision` element: the decision, the files touched, its
  evidence's files (at most 50) and its patch, 60,000 characters shared among
  them.
- **`write_check`** takes an optional `stale` list of
  `{ decisionId, verdict: upended | holds, reason }`. The Agent Manager refuses
  a verdict on a decision that checker was not given, and a check without one
  for each it was given, as it does results (decision-review 0013). A check of a
  turn that wrote no decision has empty `results`. When the Coordinator refuses
  the check because a decision with a verdict is no longer approved
  (`not_approved` or `stale`), the Agent Manager leaves out exactly that verdict
  and writes the rest under the same key; a refused write keeps no key. A check
  the Coordinator answers with, under the run's key, is taken as this one when
  its results and the rest are the same and its verdicts are among those
  submitted: a repeat after a lost answer to the reduced write is then recorded
  as written. Any other refusal fails as it was.
- **Retries per session.** The checker's worker, like the evidence worker
  (0009), takes each session's first due check, sessions without a failure
  first, then the one whose retry is due earliest; a session's failures in a row
  are counted until it succeeds, its wait doubling from one second up to 30,
  from the failure (`FairRetries.ts`). The checker's ordering
  (decision-review 0028) is unchanged.

## Options rejected

- **A check that waits for every touch's evidence** (the third form). One
  boundary whose evidence kept failing held the touching session's checks in
  that workstream, its own decisions' included.
- **Touches given by the turns since the last check.** A check that ran while a
  touch waited for its evidence would put that touch behind it for good; an
  explicit judged mark cannot skip one.

- **A scan after the boundary, through the Coordinator** (this entry's first
  form). Asynchronous, it raced everything near it: a check started before the
  scan, a prompt dispatched before it, the checker's setting read when it
  finished, evidence not yet delivered when it read the log, and one failing
  scan held every session's.
- **Inferring a pending boundary's decisions from the log** (the second form):
  the turn's decisions and, for a late boundary, the uncovered ones before it.
  Before the earlier turn's evidence is written, that names decisions the
  written entry will not list.
- **A local assignment of each decision to a boundary,** made when the write is
  recorded. Under 0007 a late decision belongs to its own turn's entry if it
  commits before that entry is written, so the assignment is only final when the
  evidence is; the written entry is that record already.
- **Judging a touch by the session's current workstream.** A session moved after
  its turn lost the touches it had made, and a check of touches alone could give
  the checker the session's own decisions of another workstream.
- **Listing the changed files only when the project has boundaries.** The
  project's first one could commit between that look and the boundary's
  transaction; the files cost a few milliseconds.
- **Failing the whole check for a verdict the Coordinator refuses.** The turn's
  own results would be lost to a review the engineer made meanwhile, and the
  checker could not write them again without the verdict.
- **Comparing hunks, not files.** 0003: lines alone do not decide it; the
  checker judges, and the file is the cheap filter.

## Rationale

Everything the overlap needs is on this machine at the boundary, so it is
decided there, once, in one transaction, and survives a restart with the
snapshot. The Coordinator is asked only what only it knows, which decisions an
evidence entry lists and their status, when that is needed and in the workstream
the touch belongs to, so a slow or failing Coordinator delays no other session's
work.
