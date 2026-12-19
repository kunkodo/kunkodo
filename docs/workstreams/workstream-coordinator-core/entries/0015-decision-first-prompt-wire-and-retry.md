---
id: 01a28d6d-51b4-7691-9683-4d6a4c07cf35
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T08:31:21Z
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
  - 0005-decision-first-prompt-and-title.md
  - ../../agent-manager-core/entries/0011-decision-client-protocol.md
  - ../../agent-manager-core/entries/0012-decision-prompt-delivery-and-storage.md
  - ../../client/entries/0014-decision-desktop-shell.md
---

## Choice

The current desktop app requires a first prompt. `CreateSession` accepts a
`firstPrompt` object with the prompt and its idempotency key. An older client
can omit the object and create an empty session with the title it sends.
`Health` reports Agent Manager 0.3.0, so the desktop replaces an older manager
before using the new field.

The Agent Manager takes the first non-blank line across the prompt's text blocks
and trims it. It keeps at most 200 UTF-16 code units without cutting a surrogate
pair, then trims any trailing space left by the cut. Unpaired surrogates and NUL
become replacement characters. If no non-blank text line exists, the title is
“Untitled session”. The prompt runs as supplied.

One transaction commits the session, the creation key, and the first prompt in
the same queue as later prompts. A creation key is unique in the Agent Manager's
store and is also the first prompt's key within its session. A repeated creation
key returns the same session and the outcome of its original workstream attempt,
even if the request has changed. The session itself is read in its current
state. The form reuses the key for a resubmission of the same input.

## Options rejected

- A second creation RPC would need a second name and handler for the same
  operation. The old call's struct can accept a field without changing the
  behavior of an older client.
- Making the first prompt mandatory on the wire would break existing clients.
- Accepting it with a separate call leaves a window for a session to be created
  and the prompt lost if the client disconnects.
- Scoping the creation key to a session would require the caller to know its id
  before the Agent Manager has minted it.

## Rationale

The database can remember exactly which creation accepted a prompt, even if its
reply never reached the client. Dispatch uses the ordinary prompt queue and its
at-most-once delivery and restart rules.
