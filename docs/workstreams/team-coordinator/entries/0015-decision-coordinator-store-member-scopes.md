---
id: 01a2a3fd-fc43-70c7-ad91-ffb6077f662c
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T17:41:01Z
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
  - 01a2a3b8-136f-714f-983e-5422a5fe5dec # team-coordinator 0011
links:
  - 0011-decision-coordinator-store-restated.md
  - 0003-decision-members-and-machines.md
  - apps/workstream-coordinator/src/Keyed.ts
  - apps/workstream-coordinator/src/TeamStore.ts
---

## Choice

The Coordinator's store, on SQLite and on Postgres (0002), with one set of
migrations. This restates 0011, with per-member idempotency and membership
authorization from 0003.

- **Timestamps and cursors are BIGINT.** Timestamps are Unix milliseconds, as in
  the protocol and the Agent Manager. INTEGER cursors had 64 bits on SQLite and
  32 on Postgres. Migration 0007 widens every cursor column on Postgres. Tables
  use portable definitions and store JSON in TEXT.
- **`int8` is read as a number,** by a codec on the Coordinator's own type
  registry (0002). A value beyond JavaScript's safe integers fails the query
  that reads it.
- **One change log for the whole Coordinator,** `changes`, with a cursor that
  starts at one and has no gaps. Every write appends its changes in the same
  transaction as the rows they describe. On Postgres, a write first takes an
  exclusive lock on `changes`, so writes run one at a time there as they do on
  SQLite.
- **The log has an identity** (0004). Migration 0007 writes a permanent UUIDv7
  to `change_log`. Both groups of `Health` and every page of `ReadChanges` carry
  the log's `changeLogId`. The fields are optional for Coordinators before
  0.9.0.
- **Entries and changes are immutable.** SQLite uses `RAISE(ABORT)` triggers on
  UPDATE and DELETE. It also refuses any INSERT that conflicts with an existing
  id, cursor or hidden `rowid` of `entries`, since `INSERT OR REPLACE` can
  delete without firing a DELETE trigger. Postgres uses PL/pgSQL triggers on
  UPDATE, DELETE and TRUNCATE, which also catch `ON CONFLICT DO UPDATE`.
- **Idempotency keys are scoped.** A person's writes share their `member:<id>`
  scope across machines. A session has its own `session:<id>` scope. An
  enablement has `enablement:<id>:<managerId>`. Starting the first local member
  moves pre-epic client keys to that member's scope, preserving their stored
  replies. Old entries keep their authors as written.
- **Keys and permission are checked in the write transaction.** An active
  member's key is checked before operation-specific validation or changes. A
  membership-management call also checks the caller's current role before it can
  replay a receipt. A retry gets the recorded reply, with the exception of an
  invitation code, which appears only in the first reply (0016). A key first
  used for a different operation fails with `IdempotencyKeyReused`. Keys are
  kept for good.
- **The live feed follows agent-manager-core 0013.** A subscriber reads the log
  a page at a time and sleeps until a committed write wakes it. The wake is
  registered with `afterCommit` inside the write's transaction, before the key
  is checked, so a retry wakes the feed too and a rolled-back write wakes
  nobody. A page also ends before it passes 8 MiB, counted in UTF-8 bytes with
  an allowance for each change's envelope, and is bounded by the head it
  reports. A single change is at most 4 MiB. An unreadable change fails the
  read.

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
- What workstream-coordinator-core 0012 rejected stands, for its reasons:
  ISO-8601 TEXT timestamps, a cursor per workstream, Postgres sequences or
  `AUTOINCREMENT`, immutability only in the store's code, keys unscoped or
  scoped per workstream, and skipping an unreadable change.

## Rationale

The store keeps to 0020's portable conventions where the two dialects differ. A
single gapless log lets a client resume the whole Coordinator from one number,
now with the name of the log that the number is of, and checking the key before
performing the write makes a retry safe after a lost answer.

A restored database keeps its identity even as its log goes back. A reader can
detect the restore while its cursor is beyond the current head. The backlog
calls for giving the restored database a new identity so all readers can detect
the restore.
