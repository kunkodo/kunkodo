---
id: 01a2a477-7625-7f8d-b5b2-8bcfce88bd3c
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T19:53:42Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-members-and-machines.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - 0016-decision-enrolment-and-membership.md
  - apps/workstream-coordinator/src/SessionMachines.ts
  - apps/workstream-coordinator/src/Keyed.ts
---

## Choice

How the Coordinator keeps and checks which machine a session or an enabled
workflow is on (0004), where that leaves it open:

- **The machine is the connection's.** It is the enrolled machine whose secret
  the connection proved, or the Coordinator's own for one that proved the local
  token. The path a call came in by says nothing, and neither does its payload.
- **The first write has it.** `session_machines` keeps a session's machine for
  good. A manager write for a session that no machine has makes it the
  connection's, in the write's transaction, so a write that is refused claims
  nothing. An enablement's machine is kept with the enablement in the same way.
- **The app can be the first to name a session.** A session in no workstream is
  not known to the Coordinator until the engineer attaches it in the app. An
  enrolment covers a machine's desktop and Agent Manager together (0003), and
  the app learns of such a session only from its own machine's Agent Manager, so
  `AttachSession` gives it to the connection's machine too. A member may still
  attach, move or follow for any session, which changes nothing of whose it is.
- **What was known before is the Coordinator's own.** Migration 0007 enters
  every session that any record names: an attachment, a detachment, a closure, a
  checker, a subscription, an event or an idempotency key.
- **Writes are refused, reads are not.** Every manager write for a session of
  another machine fails with `SessionNotOnMachine`, and for an enablement of
  another machine with `EnablementMismatch` (`other_manager`). The check is in
  the write's transaction, after the machine's enrolment is checked there and
  before the idempotency key is looked up, so another machine gets no recorded
  answer either. An Agent Manager reads any workstream, as its member does.
- **`managerId` is a name.** Records and the keys of an enablement carry it as
  before. The Coordinator takes the one the machine was enrolled with. The local
  token's connection has none, and neither has a machine enrolled without one:
  there the call's own is written down, since an older Agent Manager looks for
  its name on the events it is sent. Two machines can be enrolled under one
  name, and one machine's Agent Manager can come back under another, as when its
  database is made anew. So nothing is allowed, refused or streamed by it: where
  workflows 0009 has an enablement be its Agent Manager's for good, it is its
  machine's. The name is only in the scope of the enablement's keys, where a
  retry carries the same one.
- **A closed session is told of all the same.** The Agent Manager reports each
  closed session to every change log it comes to (0021), also one that was in no
  workstream, and the report makes it the machine's. It is the one call that
  names such a session. The Coordinator cannot say which of them it follows
  something for, since what it follows can have been made by the app, or by a
  call whose answer was lost, and one left out would keep its subscriptions and
  be told events for good. All that is told is an id and that it is closed.

## Options rejected

- **Comparing `managerId`.** It is claimed at enrolment and in the payload, and
  proven in neither.
- **Refusing the manager route by its path,** as before this step. The router
  takes several spellings of one path, and a machine needs the route now.
- **The app attaching a session and leaving it to no machine.** Its events would
  reach nobody until its agent wrote something, and those recorded before that
  would be behind the reader's cursor by then.
- **The Agent Manager telling of every open session as it connects.** It would
  name sessions the engineer has kept out of every workstream, and nothing is
  lost by waiting for the first write. A closed one is the exception above: it
  makes no later write that would tell.
- **Treating a session that no machine has as the Coordinator's own.** On a team
  Coordinator it could be any machine's.
- **Dropping `managerId` from the calls.** The records of workflows 0009 and
  0010 name it, and an older Agent Manager would pass over its own events.

## Rationale

A session's machine decides who may write as it and who hears its events, so it
has to be a fact the Coordinator holds and not something each call says anew.
Checking it where the idempotency key is checked leaves no manager write that
can go around it.

A machine enrolled again gets a new id, and the sessions of its old one stay
with that. The same holds for the machine that runs the Coordinator, should it
join its own as an enrolled one. Handing a machine's sessions on is in the
backlog.
