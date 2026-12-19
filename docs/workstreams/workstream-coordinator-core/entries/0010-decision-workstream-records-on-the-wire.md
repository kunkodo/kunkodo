---
id: 01a28cec-19bc-7576-b913-b2f7b06a25d7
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
  - 0001-decision-epic-3-scope.md
  - ../../agent-manager-core/entries/0011-decision-client-protocol.md
  - ../../repo-scaffolding/entries/0001-decision-markdown-layout.md
  - packages/protocol/src/Workstream.ts
  - packages/protocol/src/ClientCoordinatorRpcs.ts
  - packages/protocol/src/ManagerCoordinatorRpcs.ts
---

## Choice

The Coordinator's records on the wire, in `packages/protocol`:

- **Ids.** `WorkstreamId` and `EntryId` are UUIDv7, minted by the Coordinator. A
  session is named by the Agent Manager's `SessionId` (0002).
- **A workstream** has a title (at most 200 characters), a brief in Markdown, a
  stage and links. A **link** is a struct, `{ target, label? }`, where the
  target is a URL or a path in a repository.
- **An entry** has an author `{ type: person | agent, name }`, an optional
  `recordedBy` of the same shape, an optional `session: { id, turn }`, a
  creation time and a `body` tagged by `type`: `note` and `report` hold `text`;
  `decision` holds `choice`, `optionsRejected` and `rationale`, an `authority`,
  a `sourceTrust` only when externally informed, `needsReview`, `supersedes` and
  `links`; `review` holds a `verdict`, `targets` and `text`. Every text is
  Markdown, at most 100,000 UTF-16 units, with no unpaired surrogate.
- **What is read is open, what is written is closed** (agent-manager-core 0011).
  An entry of a kind this build does not know decodes to `type: "unknown"`; a
  stage, an author type, an authority or a verdict it does not know is kept. The
  write payloads take only the values this build knows: the engineer writes a
  note, a decision or a review (`PersonEntryInput`); an agent a note, a report
  or a decision (`AgentEntryInput`).
- **The change log is the whole record.** Each change carries the full state it
  describes: the workstream as it is now, the entry, the attachment (and the
  workstream it moved from) or the detachment. It is open in the same way. A
  client that reads it from cursor 0 needs no other call, as with a session's
  update log.
- **The calls.** The client group lists, gets, creates and updates workstreams,
  lists a workstream's entries, writes the engineer's entries (approving and
  disputing are reviews, written with the same call), attaches, moves and
  detaches sessions, finds a session's workstream, and reads the change log by
  page (`ReadChanges`) or as a stream that replays and stays live (`Changes`).
  The manager group has the reads, an agent's write, and the two calls that
  start a session in a workstream (0013). Every manager call names the session;
  a write also names its turn. Every write takes an idempotency key and answers
  with the cursor of its last change, so a client can tell when its feed has
  caught up (repo-scaffolding 0022). No new call answers with `Void`.

## Options rejected

- **Links as plain strings,** as the markdown records have them. A string can
  never get a field, and epic 5 adds metadata from integrations.
- **One schema for reading and writing.** An open verdict on the write side
  would let a client record `"abstain"`, which no build counts; a closed one on
  the read side would break an older client on the first new verdict.
- **Options rejected as a list of `{ option, reason }`.** The records write them
  as prose with sub-points, and an agent writes them the same way. A list can
  come later as a new field.
- **A turn on every manager call, reads included.** A read records nothing, so
  the turn would be carried and ignored.
- **The change log carrying only ids,** with clients fetching what changed. A
  client would need a second call per change, and what it fetched could be newer
  than the cursor it is at.
- **No limit on the size of a text.** One message holds a whole page of the
  feed, and too large a message fails every call on the connection. So texts are
  capped at 100k characters, lists (links, `supersedes`, `targets`) at 100 and
  `sourceTrust` at 200 characters, which keeps the largest change the protocol
  allows under the log's 4 MiB per change.
- **NUL in texts, names and keys.** It is valid in a JSON string, but Postgres
  refuses it in TEXT, so a record the protocol accepts would fail only on the
  team Coordinator. Every text, name, link and Coordinator idempotency key
  refuses it (`CoordinatorIdempotencyKey`; the Agent Manager's own key is left
  as it is).

## Rationale

The shape follows the markdown records, so the import of epic 3's records is a
mapping rather than a translation. Open values on the read side keep an older
desktop app working against a newer Coordinator, as the Agent Manager's protocol
does; closed values on the write side keep anything a build cannot interpret out
of the log.
