---
id: 01a28eae-3bf0-7e93-a4da-c48a883523d4
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T14:21:53Z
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
  - 0010-decision-workstream-records-on-the-wire.md
  - 0012-decision-coordinator-store.md
  - ../../client/entries/0013-decision-client-layer.md
  - packages/client/src/WorkstreamCollections.ts
---

## Choice

Cache three projections of the Coordinator's change log. Workstreams are keyed
by workstream id, entries by entry id and queryable by workstream, and
attachments by session id. Entries retain the change cursor for log order. The
history uses the shared deriveDecisionStates for each workstream. A detach
leaves a row with its cursor and an empty attachment. Membership is unknown
while its feed is catching up or unavailable.

Each projection commits its cursor with its rows. It waits for SQLite hydration
and checks TanStack's baseline evidence, then checks the first and most recent
applied change against the live log before resuming. The first change normally
identifies the log by its first workstream's UUID. A mismatch rebuilds a
snapshot up through a sampled head and swaps it in with its checkpoint.
Unfamiliar changes advance the cursor. Status becomes live after the sampled
head is applied.

## Options rejected

- Using the last number alone would mix an old cache with a new database whose
  log reached the same cursor.
- Fetching a full list of every workstream and that workstream's entries would
  need many RPCs and still need a coherent change cursor.
- Persisting the entire change log would duplicate every edit to a workstream
  and keep old attachment rows that the UI never shows.
- Using the Agent Manager's creation reply for membership would miss moves,
  detaches and writes that were committed after an unconfirmed reply.

## Rationale

The change log supplies the complete record and its sequence. Independently
committed projections can resume at the position covered by their own cache
transaction. The current wire API has no store id. Comparing both ends covers a
separate database and many restored histories. A fork that keeps both compared
records while changing the middle can still resume incorrectly.
