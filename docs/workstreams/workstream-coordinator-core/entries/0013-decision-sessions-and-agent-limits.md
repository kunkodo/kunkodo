---
id: 01a28cec-1a56-778e-b09d-1b6dca637b73
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T06:10:13Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-agents-and-the-coordinator.md
  - docs/ideas/kunkodo.md # "Workstreams"
  - packages/protocol/src/ManagerCoordinatorRpcs.ts
  - apps/workstream-coordinator/src/WorkstreamStore.ts
---

## Choice

**Sessions in workstreams.** A session is in at most one workstream.

- The engineer attaches, moves and detaches sessions through the client group
  (`AttachSession`, `DetachSession`). That never changes a stage. Attaching a
  session to the workstream it is in changes nothing.
- A workstream becomes active only when a session **starts** in it: through the
  manager group, as the Agent Manager creates the session.
  `AttachStartedSession` attaches a session that is in no workstream and moves
  the workstream from the backlog or from done to active; another stage is left
  as it is. `CreateSessionWorkstream` creates a workstream that is active from
  the start, with the session attached, for a session that is in none: the "new
  workstream" choice when a session is created, and an agent creating one for
  its session.

**The agent's limits are enforced in the Coordinator,** in the store's methods
behind the manager group, not only in the MCP server to come:

- The manager group has no call to write a review, edit a workstream, change a
  stage, move or detach a session.
- An agent's write names the workstream it means to write to. It fails with
  `SessionNotAttached` when its session is in none, and with
  `NotSessionWorkstream` when its session is in another: a session moved
  meanwhile does not take the entry with it.
- `AttachStartedSession` and `CreateSessionWorkstream` fail with
  `SessionAlreadyAttached` for a session that is in a workstream, so they cannot
  move one.
- For everyone, a review's targets and a decision's `supersedes` must be
  decisions already in the same workstream (`InvalidDecisionReference`).

## Options rejected

- **Any attach making the workstream active.** Moving an old session into a
  finished workstream to file it would reopen the workstream.
- **Activating on every prompt to a session in a done workstream.** The design
  moves to done by hand and backlogs automatic rules; a prompt is the Agent
  Manager's to see, and the Coordinator would need an event for it. Left to the
  backlog.
- **The agent's write going to whatever workstream the session is in now,** with
  no workstream named. An agent that read one workstream and wrote after a move
  would record its work in the wrong place.
- **Reviews and supersedes across workstreams.** A decision in one workstream
  changing the status of a decision in another breaks "an agent never changes
  another workstream" (0003), and a workstream moves whole when Coordinators
  merge.
- **Enforcing the limits only in the MCP server.** The Coordinator holds the
  record; any other client of the manager group would have none.

## Rationale

The stage says what the engineer is working on, so only the start of work
changes it on its own, as the design doc says. The limits sit where the record
is, so they hold whatever calls the manager group.
