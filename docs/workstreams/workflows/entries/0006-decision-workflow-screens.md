---
id: 01a29e15-8a35-7707-84de-f8af2355e9da
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:09:01Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 3
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workflows": "edited as a vertical step list … and a run view on the same list"
---

## Choice

The client gains:

- **A Workflows page:** the library's workflows and their versions; a version as
  a read-only vertical list of steps, with its trigger and the writes it can
  make; enabling a version for a workstream, disabling it, and accepting or
  declining a newer version; starting a run by hand.
- **A run view** on the same step list: the run's state, each step's state and
  typed result, links to the sessions its agent steps started and to its writes;
  cancelling a run.
- **Runs on the workstream page,** and on a session started by a run, a link to
  the run.
- **Write tokens on the Integrations page,** per host, apart from the
  Coordinator's read tokens, for this Agent Manager.

The inbox does not change: nothing in a run waits on the engineer in epic 6, and
a run's sessions ask for permission and questions as any session does.

## Options rejected

- **Runs in the inbox.** A run that fails is not a request; it shows on the
  Workflows page and the workstream.
- **A free-form canvas,** which the design rules out.

## Rationale

The design names two views on one list, the definition and its run; the rest is
what enabling, consenting to writes and following a run need.
