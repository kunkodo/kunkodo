---
id: 01a27283-a82b-7cd1-bf23-d1f575024f81
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T03:06:00Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 18
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 01a2726f-1b8f-79a0-acf7-b6e7df6c0474 # report 0016: stack spike results
---

## Choice

Effect 4 is the foundation for the Agent Manager and the Workstream Coordinator,
and for the shared, non-view logic of the clients.

What follows from it:

- **Schemas.** Effect Schema for every wire format and shared data type. Zod is
  out.
- **Errors, cancellation and resource lifetimes.** Effect's typed errors, fibers
  and interruption, and Scope.
- **Workflows.** Effect's workflow module is the starting candidate for the
  durable engine. Choosing the engine is still a separate decision, to be made
  by research and reasoning, as 0014 planned.
- **Pinning.** Effect is pinned to an exact version. Upgrades are deliberate,
  and the release notes are read for breaking changes in unstable modules.

Two mitigations come with the choice, both aimed at comprehensibility, the risk
the operator named:

1. **Agent scaffolding.** Every package that uses Effect ships an AGENTS.md that
   points agents at a local checkout of Effect's source for the pinned version,
   plus its `LLMS.md`, `ai-docs/` and migration guides. API names are checked
   against that source, not recalled from memory. The spike showed this setup
   catches v3 drift.
2. **A small house style.** The project documents the Effect idioms it uses:
   services and layers, `Effect.gen`, scoped resources, `FiberMap`, `Stream`,
   `Schema`. Each comes with a short explanation of what it does at runtime,
   written for a reader who does not know Effect. Reaching for anything outside
   that set needs a reason in review. This doc is written while setting up the
   repository.

Still open, and not decided here: the client state layer (TanStack DB with our
own cursor adapter, or Effect Atom), and the RPC layer.

## Options rejected

- **The composed stack** (Zod, AbortSignal and `await using`,
  `@railway-effects`). It was just as correct in the spike, and the operator
  found it far easier to read and reason about. It was rejected for three
  reasons:
  - its guarantees depend on sequencing kept by hand, so the architecture would
    need constant enforcement;
  - its error library needed porting and extending;
  - it has no durable workflow engine that runs inside our own process on
    SQLite.

## Rationale

From report 0016: Effect made "cancelled means every process is gone" a
structural property. It also let the supervisor be tested without real
processes. The operator's reasoning: Effect "will produce safer code in the
long-term". Most code will be generated rather than written by hand. And
shipping a workflow engine, even an unstable one, gives a foundation that can be
relied on more over time.

The cost is the operator's own words: Effect "is not readable to me at first
blush … I do worry about long-term comprehensibility." The two mitigations above
target that cost directly. If they don't hold up, supersede this decision.
