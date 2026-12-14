---
id: 01a272b4-599f-7b81-b4b9-386e4c4b7667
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
  - https://tanstack.com/db/latest/docs/guides/collection-options-creator
  - https://tanstack.com/db/latest/docs/guides/sqlite-persistence
---

## Choice

The client state layer is a hybrid:

- **Effect owns the transport:** the RPC clients, reconnect, cursor tracking and
  Schema decoding.
- **TanStack DB owns the data views read:** collections and live queries
  (`useLiveQuery`), including derived status such as a decision's state. It
  persists collections to SQLite through its first-party Expo, React Native and
  Electron packages.
- **TanStack Query** handles one-off RPC calls that aren't live.
- **One generic adapter is the seam** between Effect and TanStack DB. It runs an
  Effect RPC stream on a shared `ManagedRuntime` and feeds each batch into a
  collection's `begin`/`write`/`commit`. It interrupts the stream on cleanup,
  and stores the cursor itself, because TanStack's resume metadata for custom
  adapters isn't well documented.
- **Optimistic actions** call the RPC and confirm once the cursor passes the
  action's server sequence number. That covers approve, dispute and answering a
  permission prompt.
- **In-flight agent output** (token deltas) lives in a small store per session.
  Finished entries go into collections.
- **TanStack DB versions are pinned.** It is at 1.0.0-rc.1.8.

## Options rejected

- **Effect Atom on its own.** Its RPC streams are pull-based, and an atom built
  from a stream keeps only the last value. Collections, live queries and
  persistence would all be hand-built. Its React API would also be a second
  unfamiliar paradigm on top of Effect.
- **TanStack with a non-Effect transport.** It would give up typed RPC and
  Schema on the client, which 0017 settled.

## Rationale

The operator works fluently with TanStack. This choice keeps view code in
TanStack idioms, and keeps Effect below the collection boundary, where it is
strongest. One small module is the only glue between the two.

**Risks:**

- **Unverified on React Native:** `crypto.randomUUID` on Hermes, and whether
  Metro resolves `effect`'s subpath exports. Both are covered by the UI/phone
  spike.
- **Churn.** TanStack DB is still a release candidate, which is why its versions
  are pinned.
