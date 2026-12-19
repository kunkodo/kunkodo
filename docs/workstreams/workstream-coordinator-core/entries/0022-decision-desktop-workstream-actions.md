---
id: 01a28eae-3bf0-7f40-a99b-001e79ae849c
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
  - 0013-decision-sessions-and-agent-limits.md
  - 0016-decision-workstream-at-session-start.md
  - ../../client/entries/0019-decision-ux-sweep.md
  - packages/client/src/WorkstreamClient.ts
  - packages/ui/src/pages/NewSessionPage.tsx
---

## Choice

Workstream writes use the engineer's idempotency key. The client keeps pending
edits and membership choices apart from committed rows so the UI can show the
latest intent. Creates and entries show as pending actions until the Coordinator
assigns their ids and records their content. Approving and disputing send an
ordinary review. Attach and move use the same operation.

An accepted write confirms against its own committed row and change cursor. A
detach confirms against the row that records that session's removal. If the feed
is lost, the affected row is superseded, or no confirmation arrives within 15
seconds, the write can return sent but unconfirmed. A lost RPC reply preserves
the key for the engineer to retry. A late reply can settle its own action, with
newer pending choices left in place.

The New Session form includes its workstream choice in the creation key's input
and sends it alongside the first prompt. The picker in step 7 supplies the
choice. Membership continues to come from the Coordinator.

## Options rejected

- Creating a speculative workstream or entry with a client-generated id would
  leave the UI reconciling ids and guessing the author or timestamp.
- Putting pending edits in a TanStack transaction could hold back the feed
  commit that confirms them.
- Resending writes on reconnect could apply intent after the engineer has moved
  on or made a different choice.
- Confirming an action merely because the feed passed its cursor would mistake a
  replacement log's unrelated write for the engineer's action.

## Rationale

The feed reflects writes from this client, the agents, and other clients. The
optimistic display stays responsive while the server assigns identity and
ordering. The durable record resolves membership and decision status.
