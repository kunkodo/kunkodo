---
id: 01a28039-5b98-786c-9ba9-0ecdabb69732
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T18:59:32Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - docs/workstreams/agent-manager-core/entries/0013-decision-session-manager.md
  - packages/protocol/src/SessionList.ts
---

## Choice

**`SessionListUpdates({ after? })`** is the feed across all sessions that
agent-manager-core 0011 left epic 2 to show a need for (0001).

- It carries each session's summary as it is now: the `Session` and its number
  of pending permission requests. It is state, not a log: several changes to one
  session can arrive as one.
- **Every change to a summary gives the session the next revision,** in the same
  transaction as the update that announces it (a state, permission, config or
  session-info update). Streamed output changes no revision.
- The feed sends sessions with a revision after the client's cursor, then
  `caught_up` with a cursor and whether it was a snapshot, then each change.
  `caught_up` comes once the client has read as far as the list was when it
  subscribed, so a slow client under steady change still catches up.
- **The cursor is `{ storeId, revision }`.** A cursor from another database, or
  one ahead of this one, gets everything, marked as a snapshot, so the client
  drops what it was not sent.
- **Cost:** while somebody watches, each committed write reads the highest
  revision once, shared by all watchers, and wakes them only if it grew; each
  watcher then makes one indexed query. A test counts a watcher's queries across
  50 appends of output: none.
- Existing sessions are numbered by creation order when the store is migrated.
- Not in it yet: projects (the union is open for them) and questions from the
  agent (step 3).

## Options rejected

- **A full snapshot on each reconnect.** Sessions are never deleted, so it grows
  without end, and a phone on a poor connection would pay for it later.
- **A queue per subscriber.** agent-manager-core 0013 rejected that for the
  session feed: a slow client would cost the server memory.
- **Stores marking changed sessions in memory for the feed.** It saves one read,
  but couples every store to the feed, and goes stale without notice if a wake
  names the wrong session.
- **An event on every append.** One per streamed piece of every session.
- **A separate table of list events.** The sessions table already holds the
  state; a second record of it could disagree.
- **Sending sessions in creation order during the snapshot.** Exact, but out of
  revision order, so a client keeping its highest revision as its cursor would
  skip changes.

## Rationale

The sidebar shows every session's state live, and one stream per session would
replay each log from its cursor just to learn a state. A revision per session
gives a durable cursor across restarts at the cost of one column, and keeps the
per-session log as the record.
