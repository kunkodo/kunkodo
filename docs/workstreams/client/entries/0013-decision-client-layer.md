---
id: 01a28172-19a6-745e-b023-c16231282c76
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-17T00:41:08Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 8
  }
authority: externally-informed
source_trust:
  vendor docs and package source (TanStack DB 1.0.0-rc.1.8 and its SQLite
  persistence core), the Effect 4.2.1 checkout, and a probe against the real
  persistence core over in-memory SQLite
needs_review: true
supersedes: []
links:
  - docs/workstreams/repo-scaffolding/entries/0022-decision-client-state-layer.md
  - https://tanstack.com/db/latest/docs/guides/collection-options-creator
  - https://tanstack.com/db/latest/docs/guides/sqlite-persistence
  - packages/client/README.md
---

## Choice

How `packages/client` carries out repo-scaffolding 0022.

- **TanStack DB 1.0.0-rc.1.8,** pinned. 1.0.0-rc.1.10 came out the day this was
  written, too new for the release-age rule. `@tanstack/react-db` is left to
  `packages/ui`, which uses it.
- **One adapter** turns an Effect stream into a TanStack collection: each batch
  is one `begin`/`write`/`commit`, and the cursor moves only once the commit is
  confirmed. A rejected commit ends a transcript's feed until it is reloaded;
  the session list and projects reload themselves from a fresh snapshot after
  the same wait. Anything else is retried, waiting 250 ms doubling to 8 s, and
  at once when the connection comes back. The wait shrinks back once a caught-up
  feed has stayed open.
- **Collections:** `projects`, `sessions` (the list feed, 0010) and
  `transcript:<sessionId>`, whose ids become SQLite tables in step 6.
- **The session feed resumes after the last applied cursor,** without gaps or
  duplicates. It is ready once it reaches the session's `headCursor`, read just
  before it subscribes, since the stream has no "caught up" of its own. A
  session that no longer exists ends the feed as `missing`.
- **The list feed** holds what it receives until `caught_up`, then applies it at
  once, as a snapshot (replacing every row) or as changes.
- **Projects** are read whole when subscribed, on reconnecting and after the
  client's own project calls. There is no project feed (0010), so a change from
  another client shows on the next reconnect. A session that names a project the
  client does not know does not refresh projects yet; it is planned, with the
  project feed.
- **The transcript** is one pure, incremental fold of a session's updates.
  Pieces are joined by message id, a message and a thought with the same id kept
  apart. A message is finished once the agent moves on to another message or a
  tool, needs input, or the turn ends; a tool call once the log moves on past
  its end, since both agents can send output or a diff after it; a late piece
  still lands on a finished entry. Each plan revision and each change of config
  or info is an entry of its own. Finished entries go into the collection;
  in-flight ones are in a small store per session.
- **Resuming from a stored cache** (the seam for step 6): the checkpoint
  (cursor, head and the fold's status before the oldest unfinished entry) is
  written with the rows it covers, in one transaction. It is trusted only if its
  store id matches the list's, `cursor <= head <= headCursor`, and TanStack
  confirms that the stored rows and metadata belong together; otherwise the feed
  replays from the start. That confirmation uses TanStack's persistence
  protocol, which its source marks internal: it must be checked again on any
  upgrade.
- **Optimistic actions** (prompt, answering a permission or a question) are kept
  in a store of their own and confirmed only by their own update in the
  transcript the view shows: a prompt by its `user_message` id, an answer by its
  request's resolution at the cursor the call returned (0008). A cursor alone
  never confirms, since a replaced store or a log still loading can show another
  history's cursor. The client refuses to send when the feed cannot confirm.
  Once the Agent Manager has accepted, an action resolves once, as confirmed or
  as sent but unconfirmed, never as failed: unconfirmed after 15 seconds, or
  when the view is cleaned up or its runtime disposed; a prompt that may have
  been lost in transit fails with its idempotency key, so a retry cannot send it
  twice. Nothing is retried for the caller.
- **The connection's state** is `connecting`, `live`, `retrying` (also when
  nothing answers) or `unproven` with the step that failed (a wrong token or
  proof, 0012). A subscriber that throws is logged and cannot break a feed or
  the connection.
- **A view of a session retires when its collection is cleaned up;** the caller
  asks the client for the session again.
- **Accepted limit:** a transcript kept only in memory does not check the store
  id, so if the data directory is replaced by one with the same session id and a
  head at or past the cursor, the old fold continues until the view is opened
  again.

## Options rejected

- **Confirming by cursor alone,** counting an action confirmed once the feed
  passed its cursor. A review found three ways a replaced store, a log still
  loading or a disposed view gave a false confirmation or none at all; tracking
  each fold's history to patch that kept finding more.
- **TanStack's own optimistic transactions.** With persistence, a pending
  transaction holds back the commit from the feed that would confirm it.
- **Rejecting an action that the Agent Manager accepted** when the feed is lost
  before confirming it. The caller would retry, and a prompt would run twice.
- **Readiness on the first batch.** The transcript would flash half-loaded.
- **Paging `ReadSessionUpdates` first, then subscribing.** Two code paths for
  one log, for no gain over reading the head first.
- **Applying the list's rows as they arrive.** If a snapshot from a replaced
  store were cut short, rows of two databases would mix.
- **Polling for projects.** Recurring work for changes that are rare and that no
  protocol announces.
- **Storing every streamed piece,** or only the latest cursor. The first defeats
  the small in-flight store; with the second, a resumed session would lose the
  output of a message still in flight.
- **Sealing a tool call when it reports its end.** Both agents can still send
  output or a diff after that.
- **Keeping only the latest plan.** The engineer loses the history of how the
  plan changed.
- **Letting a retired view restart its collection.** It ran a second feed beside
  the client's, with its own pending actions.
- **Trusting a stored cursor alone.** It cannot tell a cache from a replaced
  data directory.
- **Making the transcript fail when the list stops.** A list restarting, or
  reloaded, would leave transcripts failed after it recovered.
- **Checking the store id for in-memory transcripts too.** It would make every
  transcript depend on the list feed, for a case that ends when the view is
  reopened.

## Rationale

0022 set the split between Effect and TanStack DB; these are the choices it left
open, settled over three review rounds. The rules that matter most to the
engineer are that nothing shows twice or goes missing across a reconnect, and
that no prompt is sent twice.
