---
id: 01a2a399-c3cb-712f-8c3a-3f9592db4da5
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
  - docs/workstreams/events-integrations/entries/0017-decision-events-through-the-coordinator-restated.md
  - docs/workstreams/events-integrations/entries/0007-decision-subscriptions-and-events-on-the-wire.md
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - docs/workstreams/workstream-coordinator-core/entries/0021-decision-coordinator-cache-projections.md
---

## Choice

**Sessions belong to a machine.** The Coordinator records, for every session it
hears of, the machine whose Agent Manager told it (0003); on the Coordinator's
own machine, the local token's Agent Manager. A session the Coordinator knew
before this version belongs to that machine.

- An Agent Manager writes only for its own sessions (entries, attachments,
  subscriptions, checks, evidence, pointers) and its own enablements. The
  Coordinator refuses the rest.
- `managerId` is read from the connection, not from the payload.

**Events go only to their machine.** The event stream gives an Agent Manager the
pending events of its own sessions and of its own enabled workflows, and no
others. Delivery reports are accepted only from that machine. This supersedes,
when its step is built, the stream of every session's events to every Agent
Manager (events-integrations 0007).

**The Coordinator's clock.** Wherever the Agent Manager compares a time with the
Coordinator's, such as a workflow's receipt for a state it set (workflows 0011),
it uses times the Coordinator gave, and never its own clock.

**A cursor per Coordinator.** The change log gets an identity, made with the
database and kept by an import (0006). The Agent Manager keeps its event cursor
and its closure acknowledgements under that identity, so that a Coordinator
switched, reset or restored starts again from its own log rather than from a
cursor of another. The desktop's cache does the same with its projections
(workstream-coordinator-core 0021).

**Where the Agent Manager connects.** The Agent Manager is told the
Coordinator's URL, and reads the machine's secret, or the local token when the
Coordinator is on its machine, from its data directory before each connection.
It still connects out, and the Coordinator still never commands it.

## Options rejected

- **Routing by the projects a session's machine has.** Projects are local to an
  Agent Manager (agent-manager-core 0010); the machine that told the Coordinator
  of a session is known for certain.
- **Keeping every session's events on every stream, filtered by each Agent
  Manager.** Every machine would read the team's events, including what outside
  authors wrote to sessions not theirs.
- **Allowing for clock skew with a margin.** Any margin is a guess; the
  Coordinator's own times need none.
- **Resetting the Agent Manager's cursor by hand when the Coordinator changes.**
  A cursor kept under another log's identity would skip or replay events
  silently.

## Rationale

Once several machines share a Coordinator, the Coordinator must know which
machine each session lives on, both to keep a machine's events to itself and to
stop one machine writing for another's sessions. The connection already proves
the machine, so the mapping is a fact, not a claim in the payload.
