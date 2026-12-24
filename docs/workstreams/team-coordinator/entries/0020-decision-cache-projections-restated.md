---
id: 01a2a477-7629-7f46-8e86-c2ae136d2a8d
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T19:53:42Z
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
  - 01a28eae-3bf0-7e93-a4da-c48a883523d4 # workstream-coordinator-core 0021, Coordinator cache projections
links:
  - docs/workstreams/workstream-coordinator-core/entries/0021-decision-coordinator-cache-projections.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - 0015-decision-coordinator-store-member-scopes.md
  - packages/client/src/WorkstreamCollections.ts
---

## Choice

The client caches projections of the Coordinator's change log. This restates
workstream-coordinator-core 0021 with the log's identity, which it did not have.

There is a projection for each kind of record: workstreams by id, entries by
entry id and queryable by workstream, attachments by session id, and since then
subscriptions, events, forge items and workflow versions. Entries retain the
change cursor for log order. The history uses the shared `deriveDecisionStates`
for each workstream. A detach leaves a row with its cursor and an empty
attachment. Membership is unknown while its feed is catching up or unavailable.

Each projection commits its cursor with its rows, and beside it the identity of
the log and the first and the most recent change applied. It waits for SQLite
hydration and checks TanStack's baseline evidence. It resumes only when the page
it reads from the live log names the same identity and has the same change at
both places. Otherwise it rebuilds a snapshot up through a sampled head and
swaps it in with its checkpoint. That holds for a reconnect in the running app
as for a start from the cache. Unfamiliar changes advance the cursor. Status
becomes live after the sampled head is applied.

A Coordinator from before 0.9.0 names no log. One projection of it resumes on
another such page, by the two changes alone. The first page that names a log
rebuilds it once.

## Options rejected

- **The identity alone.** A database restored from a backup keeps its identity
  while its log goes back (0015). The change at the cursor still tells, unless
  it is one that both histories share.
- **Taking a cache with no identity for the log now named.** The two changes
  match in nearly every case, but the rebuild happens once and needs no such
  guess.
- What 0021 rejected stands, for its reasons: going by the last number alone,
  fetching full lists of every workstream and its entries, keeping the whole
  change log, and reading membership from the Agent Manager's creation reply.

## Rationale

The change log supplies the complete record and its sequence. Independently
committed projections can resume at the position covered by their own cache
transaction. 0021 accepted that a log which keeps both compared records while
its middle differs resumes wrongly. Another Coordinator, as after a machine
joins a team, is now known by name.
