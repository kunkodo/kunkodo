---
id: 01a2a399-c3cf-7085-ac78-cfa4e134e4a2
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T15:51:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workstream-coordinator-core/entries/0023-decision-workstream-screens.md
  - docs/workstreams/decision-review/entries/0020-decision-inbox-page.md
  - docs/workstreams/workstream-coordinator-core/entries/0027-decision-coordinator-required-to-configure.md
---

## Choice

- **Settings, Coordinator:** which Coordinator this machine uses (this
  machine's, or a team's at an address); "Join a team Coordinator" with the
  address and a code; leaving a team; the engineer's own name, changed here.
- **Settings, Members and machines,** for every member to read and admins to
  change: members with their role and machines; inviting a person, with the code
  shown once and its expiry; enrolling another machine of one's own; revoking a
  machine or a member; changing a role.
- **Import:** choosing workstreams on the Coordinator left behind and importing
  them, with what was refused and what did not move (0006).
- **Authors** shown by the member's current name, and the name written when it
  differs.
- **Sessions on other machines** in a workstream show their member and machine,
  and open read-only from the uploaded transcript (0005), without the prompt box
  or session actions. A session first attached to a workstream on a team
  Coordinator says that teammates will read its transcript.
- **The inbox** shows the sessions on the engineer's own machines, as today; the
  workstream page shows everyone's. The sidebar count and the dock badge count
  the inbox only.
- **The Coordinator's state** names the team Coordinator's address, and a
  revoked machine says it was revoked, with no Retry; Start is offered only for
  this machine's Coordinator (workstream-coordinator-core 0027).

Every new state has a story.

## Options rejected

- **A team inbox of everyone's sessions.** Each person reviews the work they
  started; a teammate's decisions are one click away on the workstream page.
- **Members managed outside the app,** by a command on the Coordinator's
  machine. Inviting a teammate would need a shell on the server.
- **Teammates' sessions hidden.** The design says teammates see the whole run
  and transcript.

## Rationale

A team member needs three new things in the app: to join, to see who and which
machines are in the team, and to read a teammate's work. Everything else keeps
its screen and gains names and machines where it showed one person before.
