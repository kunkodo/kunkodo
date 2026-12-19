---
id: 01a2907a-a97e-7367-9eb5-7a5bd1365fb2
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T22:44:47.614Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - 0016-decision-workstream-at-session-start.md
  - 0020-decision-desktop-coordinator-lifecycle.md
  - 0022-decision-desktop-workstream-actions.md
  - 0023-decision-workstream-screens.md
  - ../../client/entries/0019-decision-ux-sweep.md
  - packages/ui/src/HostConfig.ts
  - packages/ui/src/lib/connection.ts
  - packages/ui/src/components/connection/CoordinatorNotice.tsx
---

## Choice

The Workstream Coordinator is required to configure, and sessions never depend
on reaching it. The operator approved the design; how it is built is this
entry's.

- **Required in the host's contract.** `HostConfig.coordinator` (its address and
  token) is required, as the Agent Manager's is, and the desktop host always
  gives the Coordinator's status. The state "this host has no Coordinator" is
  gone, with every branch that checked for it: the page that said workstreams
  are not available, the New Session form without a workstream choice, the
  sidebar without its Workstreams section, and the session page without its
  workstream bar. Checks that meant "not read yet" stay as they were.
- **The Agent Manager's states.** The page's connection to the Coordinator has
  the same states as its connection to the Agent Manager, and one function words
  both (`connectionProblem` with the service): connecting; starting or replacing
  (the desktop's main process); connected; retrying when it does not answer; and
  failed, with the main process's reason: it could not be started, its token is
  missing or unreadable while something answers, or an older version holds its
  port. A page that cannot get its key, or meets something that cannot prove it
  is the Coordinator, says so and keeps trying.
- **Its notice is the Agent Manager's.** The shell's Coordinator notice uses the
  same component, with Retry now while retrying, and Start Coordinator where the
  desktop can start it, after a failure: a new IPC call to the Coordinator's
  supervisor's `start`, which finds or starts it again. It has no Stop. The
  notice says that sessions still work. A status region stays in place and
  announces its title, since the Coordinator has no line in the sidebar's foot.
- **Workstreams read-only, from the cache.** While the page is not connected
  (connecting included), the workstream features show what the cache last read,
  said to be so: a line on the workstream page, and in the sidebar a short line
  ("Connecting…" or "Coordinator unavailable") above the cached workstreams,
  muted, with the full reason for a screen reader. A session's workstream bar
  keeps the workstream the cache last read it in, "(as last read)", while its
  membership is not known: Move and Detach stay, disabled. The projects a
  workstream touches, derived from those attachments, say "As last read" rather
  than that they are still being read. Every action is disabled with the reason;
  drafts and the keys of pending retries are kept and work again on reconnect,
  as 0022 and 0023 already made them.
- **The New Session form while not connected.** "An existing workstream" is
  disabled, and says why. "A new workstream" stays the default and says that,
  unless the Coordinator can be reached when the session starts, the session
  starts without a workstream, and can be added to one from its page later: the
  form still asks for a new one, which the Agent Manager makes if it reaches the
  Coordinator (0016). "None" works as ever. An existing workstream chosen before
  the Coordinator went stays chosen, and Start waits and says why, until the
  engineer chooses otherwise or it is back.
- **Agents.** A Kunkodo tool called while the Coordinator cannot be reached
  answers, for Claude and Codex alike, "The Workstream Coordinator is
  unavailable", then why, and that nothing was written or read.

This refines 0020 (the Coordinator's failure reported on its own: now with the
Agent Manager's states and actions), 0016 (a session's start never waits on the
Coordinator: now also what the form says before it), and 0022 and 0023 (actions
blocked while it is unavailable: now with the cache marked as not current). None
of them is superseded.

## Options rejected

- **Keeping the Coordinator optional.** No host lacks one, and every page
  carried a branch for a state that no engineer could reach, with stories to
  match.
- **A notice of its own, a line of text.** The Agent Manager's already has the
  states, the actions and the focus handling; a second component would drift
  from it.
- **Sending "none" for a new workstream while the page is not connected.** The
  Agent Manager has its own connection to the Coordinator, and may reach it when
  the page cannot; the engineer chose a new workstream, and the form says what
  happens if it cannot be made.
- **Moving an existing-workstream choice to "new" when the Coordinator goes.** A
  status change never overrides the engineer's own choice (client 0019); Start
  waits instead, with the reason.
- **Hiding the cached workstreams while not connected.** They are the last
  record the engineer saw, and reading them needs no Coordinator; marked as not
  current, they help more than an empty list.

## Rationale

Every host runs a Coordinator, so the app can rely on one being configured, and
the only question left is whether it can be reached now. Answering that the way
the Agent Manager's connection does gives the engineer one model for both
services, and keeping sessions independent of it keeps the work going while the
record catches up.
