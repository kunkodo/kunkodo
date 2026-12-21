---
id: 01a299f1-3842-7bec-b1ef-10136eed6fcc
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T18:50:24Z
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
  - docs/workstreams/evidence-pointers-jira/entries/0002-decision-evidence.md
  - docs/workstreams/evidence-pointers-jira/entries/0007-decision-evidence-and-pointers-on-the-wire.md
  - docs/workstreams/decision-review/entries/0028-decision-capture-the-turn-before-dispatch.md
---

## Choice

Capture every ordinary session's boundary locally. A session can be attached,
moved or detached through the Coordinator while its Agent Manager has no fresh
membership information. This takes local snapshots for unattached sessions too.
Only a recorded decision attempt makes evidence due, and only decisions found in
the Coordinator's log can be covered. The Coordinator must still accept the
workstream at the write. The checker keeps its own pending intervals and
compares with the last checked turn.

A decision attempt records its due boundary before contacting the Coordinator.
An attempt after capture targets the next boundary. The worker handles each
session's ready boundaries in order, one session's after another's. It reads
current decisions for that turn and any uncovered decisions from the prior turn
when a late attempt is due. If a late decision commits before its own turn's
evidence is accepted, 0007 requires it in that original entry. If a late
decision has no later boundary, it stays pending. When the turn's own decisions
exceed the limit, log the count and skip the entry. When the late list exceeds
the limit, keep the first 100 in log order, log the omitted IDs and mark the
entry cut. The boundary still covers all of its own decisions.

The snapshot and transcript cursors are local. The worker reads Git and the
transcript outside the session lock and saves the exact payload before sending
it with a key derived from the turn and workstream in the session's scope. A
connection or store failure keeps the work due. That session then waits 0028's
retry delay of one second, doubling with each failure in a row up to 30 seconds,
counted from the failure, while other sessions' evidence is written: the worker
takes sessions without a failure first, then the one whose retry is due earliest
(`FairRetries.ts`, shared with the checker's worker, 0010). It resumes on
Manager startup. A definite stale decision list can be rebuilt once from the
Coordinator's log. The pending row keeps that count across restarts. A further
refusal is logged and clears the attempt so later turns can proceed.

A missing or pruned tree yields empty files and patch with `cut: true`. Evidence
still carries any commit range, test results and span it can recover. A missing
HEAD at either boundary likewise omits commits and sets `cut`. A known unborn
branch serves as the start of the available history. The span starts at the
dispatch update and ends at capture. For a turn dispatched by an older Manager
it falls back to the previous boundary's cursor plus one, or the start of the
log if that boundary is unavailable.

Evidence records a shell call if one of its simple commands runs a recognised
runner or a `test` or `test:*` package script. Recognition skips here-document
bodies, splits shell lists at control and grouping boundaries, and strips
redirections, environment assignments and known utility prefixes
(`mise exec … --` among them). The shell result is attributed only to a single
test invocation, optionally preceded by `cd … &&` or wrapped by a single plain
`time` or `timeout N`. Pipelines, background launches and other compound
commands carry an unknown result.

A denial ends the tool call as `cancelled` in both transcripts. Claude uses the
permission callback, denial frames and structured denials in the turn result.
Codex uses its declined status or its existing rejection signal for MCP calls.
Evidence takes cancellation from that shared status. A Claude Bash call that
Claude Code moved to the background, because the input asked for it or because
it reached its timeout, returns before its command ends: the driver gives the
background task's id as its `rawOutput` instead of the output, and evidence
records it as unknown. Codex's command item has no corresponding flag. Its exit
code comes with the terminal command update, and an explicit shell background
operator makes that command's result ambiguous.

## Options rejected

- **Look up the attachment before capture.** A slow or unavailable Coordinator
  would hold the session's turn lock for a network call before Git even starts.
- **Capture only after a decision attempt.** The previous boundary might be
  missing on the very next turn that needs it.
- **Save only the idempotency key.** A retry after a lost answer could see a
  different decision list or lose its Git objects. Saving the submitted body
  makes the retry replayable even after the checkout goes away.
- **Copy the patch under the session lock.** The immutable tree IDs let Git
  build the patch in the worker. Copying it at capture would extend the time
  every due turn holds the lock.

## Rationale

The turn lock supplies the checkout boundary the checker uses. Saving that
boundary before marking an interrupted turn idle gives restart recovery a
durable point. The worker keeps Git comparison and network delivery off the
prompt path. The wider snapshot coverage makes the existing capturing-state
backlog apply to ordinary turns even when the checker is off.
