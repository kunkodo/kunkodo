---
id: 01a2a3b8-136f-714f-983e-5422a5fe5dec
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T16:24:39Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes:
  - 01a28cec-1a22-7209-a148-68df2d125d6c # workstream-coordinator-core 0012, the Coordinator's store
links:
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - docs/workstreams/workstream-coordinator-core/entries/0012-decision-coordinator-store.md
  - docs/workstreams/repo-scaffolding/entries/0020-decision-storage-topology.md
  - apps/workstream-coordinator/src/migrations.ts
  - apps/workstream-coordinator/src/ChangeLog.ts
  - apps/workstream-coordinator/src/Postgres.ts
---

## Choice

The Coordinator's store, on SQLite and on Postgres (0002), with one set of
migrations. This restates workstream-coordinator-core 0012; what is new is the
cursors' width, how `int8` is read and the log's identity.

- **Timestamps and cursors are BIGINT.** Timestamps are Unix milliseconds, as in
  the protocol and the Agent Manager. Cursors were INTEGER, which is 64 bits on
  SQLite and 32 on Postgres; migration 0007 widens every cursor column there.
  Tables are not STRICT, which Postgres does not know. JSON is in TEXT.
- **`int8` is read as a number,** by a codec on the Coordinator's own type
  registry (0002). A value beyond JavaScript's safe integers fails the query
  that reads it.
- **One change log for the whole Coordinator,** `changes`, with a cursor that
  starts at one and has no gaps. Every write appends its changes in the same
  transaction as the rows they describe. On Postgres, a write first takes an
  exclusive lock on `changes`, so writes run one at a time there as they do on
  SQLite.
- **The log has an identity** (0004): a UUIDv7 that migration 0007 writes to a
  table of its own, `change_log`, and nothing changes. The Coordinator answers
  it as `changeLogId` from `Health`, on both groups, and with every page of
  `ReadChanges`, whose head it belongs to. Both are optional fields, left out by
  Coordinators before 0.9.0.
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
  again, even if the call would now fail or answer otherwise. A key first used
  for another call fails with `IdempotencyKeyReused`. Keys are kept for good.
  (0003 gives each member a scope, when its step is built.)
- **The live feed is the Agent Manager's:** a subscriber reads the log itself, a
  page at a time, and sleeps until a committed write wakes it
  (agent-manager-core 0013). The wake is registered with `afterCommit` inside
  the write's transaction, before the key is checked, so a retry wakes the feed
  too and a rolled-back write wakes nobody. A page also ends before it passes 8
  MiB, counted in UTF-8 bytes with an allowance for each change's envelope, and
  is bounded by the head it reports; a single change is at most 4 MiB. A change
  that cannot be decoded fails the read rather than being skipped.

## Options rejected

- **Leaving the cursors INTEGER.** Two billion changes are far off, but the
  protocol allows any safe integer, and the failure would be every write at
  once, in a log that cannot be rewritten.
- **Casting `int8` in each query, or decoding a `bigint` with Schema.** Every
  query on both dialects would carry it, and one forgotten would fail only on a
  real Postgres.
- **The identity only on `Health`.** A client's connection is remade under it,
  so what `Health` said may be of another database than the page it reads next.
  On the page, the identity and the head are one answer. An Agent Manager asks
  `Health` on the very connection that it then streams events on.
- **The identity only on `ReadChanges`.** The manager group has no such call.
- **The first change's workstream as the identity,** as the desktop's cache does
  (workstream-coordinator-core 0021). An empty log has none.
- What 0012 rejected stands, for its reasons: ISO-8601 TEXT timestamps, a cursor
  per workstream, Postgres sequences or `AUTOINCREMENT`, immutability only in
  the store's code, keys unscoped or scoped per workstream, and skipping an
  unreadable change.

## Rationale

The store keeps to 0020's portable conventions where the two dialects differ. A
single gapless log lets a client resume the whole Coordinator from one number,
now with the name of the log that the number is of, and checking the key before
anything else is what makes a retry safe after a lost answer.

A database restored from a backup keeps its identity while its log goes back, so
the identity alone does not show it. A reader whose cursor is past the head can
tell; one whose cursor the restored log has since passed cannot. Whoever
restores one has to give it a new identity. That is in the backlog.
