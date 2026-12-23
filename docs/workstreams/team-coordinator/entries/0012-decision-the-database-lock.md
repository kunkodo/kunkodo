---
id: 01a2a3b8-136f-7fc3-acb7-3dca9af7147f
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
supersedes: []
links:
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - docs/workstreams/workstream-coordinator-core/entries/0009-decision-local-server-package.md
  - apps/workstream-coordinator/src/SingleProcess.ts
  - .reference/effect/packages/sql/pg/src/PgConnection.ts
  - https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS
---

## Choice

How a Coordinator on Postgres holds its database for itself, which 0002 leaves
open.

- **Order.** The lock is taken before the port, the migrations and the token. A
  process that waits listens on nothing.
- **A connection of its own,** outside the pool, for as long as the process
  runs. It sets `statement_timeout`, `lock_timeout` and `idle_session_timeout`
  to none for itself, whatever the server or the URL sets.
- **When that connection ends, the process stops,** with an error and exit code
  1, and whatever runs it starts it again. That holds from the moment it has the
  lock: a process still migrating or starting goes no further. It has five
  seconds to close, since a write that waits on the database cannot be
  interrupted. It learns of the loss from a `LISTEN` on the same connection, on
  which nothing is ever sent.
- **A side gone without a word** is found by TCP keepalives: the process gives
  up on Postgres after about 20 seconds, and Postgres on the process after about
  25, so that a holder cut off from its database stops before another can take
  its place.
- **The connection keeps a session.** The database is reached directly, or
  through a pooler that keeps sessions, not one that shares them between
  transactions. It is a database of the Coordinator's own: two on one database
  wait for each other, whatever schema they use. Postgres 14 or later.

## Options rejected

- **Taking the lock again without stopping.** Another process may have had the
  database in between. The subscribers, nonces and pollers in this one's memory
  would then run beside or behind the other's.
- **Asking the connection every few seconds whether it is alive.** It learns
  later than the connection itself says.
- **A row with a lease, renewed on a timer.** A process that pauses past its
  lease goes on without knowing, and the lease adds a clock to compare. Postgres
  already ends the lock with its session.
- **Taking the port first,** as on SQLite. Clients would connect to a process
  that does not answer, and one started beside the last on the same machine
  would fail on the port and not wait.

## Rationale

The lock is only as good as knowing that it is held. Stopping is the one answer
that needs no list of what to reset, and a container is started again anyway.
For the moment between the lock's end and the stop, the record itself is safe:
writes still take the lock on the change log, one at a time.

On Postgres nothing locks the data directory, which still holds the token and
the forges' tokens. Two Coordinators on two databases need two of them.
