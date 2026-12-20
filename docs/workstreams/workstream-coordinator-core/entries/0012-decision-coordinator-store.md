---
id: 01a28cec-1a22-7209-a148-68df2d125d6c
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
  - ../../repo-scaffolding/entries/0020-decision-storage-topology.md
  - ../../agent-manager-core/entries/0011-decision-client-protocol.md
  - ../../agent-manager-core/entries/0013-decision-session-manager.md
  - apps/workstream-coordinator/src/migrations.ts
  - apps/workstream-coordinator/src/WorkstreamStore.ts
  - apps/workstream-coordinator/src/ChangeFeed.ts
---

## Choice

The Coordinator's store, on SQLite now and Postgres for a team, with one set of
migrations that the tests run on SQLite and on PGlite:

- **Timestamps are BIGINT Unix milliseconds,** as in the protocol and the Agent
  Manager, not the ISO-8601 TEXT the empty scaffold's comment named. Tables are
  not STRICT, which Postgres does not know. JSON is in TEXT.
- **One change log for the whole Coordinator,** `changes`, with a cursor that
  starts at one and has no gaps. Every write appends its changes in the same
  transaction as the rows they describe. On Postgres, a write first takes an
  exclusive lock on `changes`, so writes run one at a time there as they do on
  SQLite.
- **Entries and changes are never updated or deleted.** The store has no such
  method, and triggers refuse it on both dialects: on SQLite, `RAISE(ABORT)`
  triggers on UPDATE and DELETE, and on an INSERT that would conflict with an
  existing row, since `INSERT OR REPLACE` deletes without firing a DELETE
  trigger, by its id, its cursor or the hidden `rowid` of `entries`; on
  Postgres, a PL/pgSQL trigger on UPDATE and DELETE (which also catches
  `ON CONFLICT DO UPDATE`) and on TRUNCATE.
- **Idempotency keys are scoped:** the engineer's writes share one scope, and
  each session has its own. A key is checked first, inside the write's
  transaction, and stored with the first call's answer, which a retry gets
  again, even if the call would now fail or answer otherwise (as
  agent-manager-core 0011 does for prompts). A key first used for another call
  fails with `IdempotencyKeyReused`. Keys are kept for good.
- **The live feed is the Agent Manager's:** a subscriber reads the log itself, a
  page at a time, and sleeps until a committed write wakes it
  (agent-manager-core 0013). The wake is registered with `afterCommit` inside
  the write's transaction, before the key is checked, so a retry wakes the feed
  too and a rolled-back write wakes nobody. A page also ends before it passes 8
  MiB, counted in UTF-8 bytes with an allowance for each change's envelope, and
  is bounded by the head it reports; a single change is at most 4 MiB. A change
  that cannot be decoded fails the read rather than being skipped.

## Options rejected

- **ISO-8601 TEXT timestamps.** Every read and write would convert to the
  protocol's milliseconds. PGlite returns a BIGINT as a number, so the integer
  is portable; the team Coordinator on `@effect/sql-pg` will need `pg` to parse
  `int8` as a number (epic 7).
- **A cursor per workstream.** A client following every workstream would hold a
  cursor per workstream and could not order changes across them.
- **Postgres sequences, or `AUTOINCREMENT`.** A sequence leaves gaps when a
  transaction rolls back, and the two dialects differ.
- **Immutability only in the store's code.** A migration, a script or a later
  method could still change the record; the import of the markdown records
  writes through a script.
- **Keys unscoped, or scoped per workstream.** Unscoped, two sessions' agents
  could collide on a key like `decision-1`; per workstream, a session moved
  between a call and its retry would write twice.
- **Skipping an unreadable change, as the Agent Manager shows an unreadable
  update as a notice.** The change log has no notice to put in its place, and a
  client that silently passes over a change holds a wrong record for good.

## Rationale

The store follows the Agent Manager's, which works, and keeps to 0020's portable
conventions where the two dialects differ. A single gapless log lets a client
resume the whole Coordinator from one number, and checking the key before
anything else is what makes a retry safe after a lost answer.
