---
id: 01a272b4-59a2-7486-a68b-9d4b9c952ce2
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T03:59:11Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 23
  }
authority: externally-informed
source_trust: vendor source code (Effect 4.2.1 checkout) and vendor docs
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "stored as data … with one-way conversion to code"
---

## Choice

Durable workflows run on Effect's workflow engine: `effect/workflow` on
`ClusterWorkflowEngine` with `SingleRunner`, using SQL storage in the Agent
Manager's SQLite file.

- **Code workflows** run as Effect workflows directly.
- **Data-defined workflows** run through one generic interpreter workflow. Its
  payload is the pinned definition plus the run's inputs, so the definition is
  frozen for that run. Each step is an `Activity` named `stepId#iteration`, so
  loop iterations never collide.
- **A run finishes on the version it started with, or fails.** Each workflow is
  registered as `name@version`, and old versions stay registered until their
  runs have ended. A version pin only decides which version new runs use.
- **A projection table for the UI.** Steps write a small run/step table that the
  UI and queries read: current step, gate waiting since and expiring at, and
  results. The table is derived, not authoritative. The engine's `cluster_*`
  tables are its internal message log, with a schema Effect owns and has tagged
  unstable.
- **Pruning is ours.** We remove a run's engine rows once the run is terminal,
  following the engine's documented constraints. The engine doesn't prune
  workflow history, and `MessageRetention` must not be used for workflows.
- **Effect is pinned exactly** (0017).

## Options rejected

- **Our own step journal on Effect SQL.** It was recommended at first, on the
  assumption that definitions are purely data. They aren't: they can be
  converted to code, and code workflows can only be resumed by deterministic
  replay. That is the engine we would otherwise rebuild.
- **DBOS.** It needs Postgres. PGlite isn't supported, and its SQLite support is
  an unmerged pull request.

## Rationale

This keeps the operator's reason for choosing Effect: the foundation ships a
durable engine we can rely on more as it matures. The engine's gaps (no pruning,
an internal storage schema, versioning by convention) are covered by the
conventions above.
