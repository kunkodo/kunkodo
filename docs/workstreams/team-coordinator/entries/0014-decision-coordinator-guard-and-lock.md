---
id: 01a2a3fd-fc43-742f-99bc-472187697d24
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
  - 01a28cc8-b795-7c0a-a40f-81ef83cd8541 # workstream-coordinator-core 0009
links:
  - docs/workstreams/workstream-coordinator-core/entries/0009-decision-local-server-package.md
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - 0012-decision-the-database-lock.md
  - packages/local-server/src/ConnectionGuard.ts
  - apps/workstream-coordinator/src/TeamAccess.ts
---

## Choice

The shared Node server remains in `@kunkodo/local-server`. Each app gives it a
service identity, port, allowed origins, data directory and placeholder. It owns
the HTTP listener, request guard, challenge state, exclusive SQLite startup, RPC
defect handling and shutdown signal. Token files stay in
`@kunkodo/data-directory`. Browser-safe proof encoding and verification stay in
`@kunkodo/protocol`.

Service labels still follow workstream-coordinator-core 0009. The server uses
its own identity in both proof labels, and the client checks the identity it
asked for. The nonce accepts one proof, under the label chosen when issued. The
Agent Manager still uses its original labels if the client omits `service`, so a
desktop can read the version of a 0.1 server and ask it to shut down. The
Coordinator always uses its own labels.

The Agent Manager listens on IPv4 loopback only. The Coordinator defaults to the
same listener, and takes `KUNKODO_COORDINATOR_LISTEN_HOST` and
`KUNKODO_COORDINATOR_PUBLIC_ADDRESSES` as in 0002. Authorities use the spelling
a URL has on HTTPS, with lower-case host and the default port omitted. The proof
covers the authority on the challenge and upgrade. The Coordinator checks
machine secrets in addition to its local token (0003). The verified connection
principal is carried in the server's request context. Only a local-token
connection can call `Shutdown`.

A Coordinator on SQLite locks its database in its data directory before
migrations and token creation, and fails a second start there. A Coordinator on
Postgres waits for the database's lock before binding the port or touching the
data directory (0012). Two Coordinators on different databases must use
different data directories. The Postgres lock guards its database. The token
file, the admin code and forge tokens belong to the data directory, so two
databases cannot use the same directory as a source for them.

The Coordinator registers each admitted machine socket in the single process
that owns the database and checks that its credential is still active after
registration. Revocation closes registered sockets after the transaction
commits. A racing upgrade either sees the revocation or has its socket closed by
that callback.

## Options rejected

- Sharing an HTTP guard through the Agent Manager app, the data-directory
  package or a browser package. The dependency and runtime boundaries from
  workstream-coordinator-core 0009 still apply.
- Retiring the Agent Manager's original labels now. An updated desktop still
  needs to identify and stop an older local instance.
- Trusting a principal supplied in RPC metadata. Those headers are supplied by
  the caller, independently of the authenticated upgrade.
- A data-directory lock in addition to the Postgres lock. The lock needs to work
  across machines, where a data-directory lock has no effect. Each deployment
  supplies a private volume of its own.

## Rationale

Keeping the guard shared preserves the existing local protocol and its request
checks. A machine's author and privileges come from the connection that proved
its secret. The single committed revocation and the in-process socket registry
make both new and already open connections obey that revocation.
