---
id: 01a272b4-599b-7d6d-a4a1-d6aef7ef01b8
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
  - https://nodejs.org/api/sqlite.html
  - https://pglite.dev/docs/pglite-socket
---

## Choice

Every process owns its own database. An Agent Manager and a solo Coordinator
never share a file, even on the same machine, so the two can always move apart.

- **Agent Manager.** SQLite through `@effect/sql-sqlite-node`, which runs on
  `node:sqlite`. It holds the cache synced from the Coordinator, the cursor,
  session state, and the workflow engine's tables, which take a table prefix.
- **Solo Coordinator.** SQLite, in its own file. Moving it to another machine is
  a `backup()` file copy.
- **Team Coordinator.** Postgres through `@effect/sql-pg`. Only the
  Coordinator's store has to support both dialects. Its tests also run against
  `@effect/sql-pglite` in-process, so nobody has to install Postgres.
- **Teams form by logical import.** Workstreams move through the Coordinator's
  API, with UUIDv7 rows replayed into the target log. They are never moved as a
  database file.
- **Portable storage conventions.** JSON goes in TEXT columns and is decoded
  with Schema. Ids are TEXT UUIDv7. Upserts use `ON CONFLICT … DO UPDATE`.
  Branching per dialect uses `onDialect`, and only where it can't be avoided.

## Options rejected

- **PGlite for every solo process.** Its one advantage is a single dialect.
  Against that: it is pre-1.0 WASM with a single connection, sharing it goes
  through a multiplexer its own docs warn about, it has no dump tooling, and the
  phone's cache would be SQLite anyway.
- **SQLite for the team Coordinator too.** It rules out running more than one
  Coordinator process. It stays possible as a small-team backend.
- **A database shared by the Agent Manager and a co-located Coordinator.** It
  breaks the requirement that they can move apart, and both engines allow only
  one writer process.

## Rationale

From Effect 4.2.1's source:

- **Drivers.** `sql-sqlite-node`, `sql-pg` and `sql-pglite` all ship at 4.2.1.
- **One migration set.** The Migrator runs migrations as Effects, so one set can
  target both dialects. It only migrates forward.
- **Workflow storage.** The workflow engine's SQL storage supports both SQLite
  and Postgres.

Every SQL module is tagged `@stability unstable`, so versions stay pinned
(0017).
