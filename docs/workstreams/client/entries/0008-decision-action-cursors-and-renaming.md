---
id: 01a28039-5b95-7775-b2a8-6e0b2fa919e2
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
  - docs/workstreams/repo-scaffolding/entries/0022-decision-client-state-layer.md
  - packages/protocol/src/ClientManagerRpcs.ts
---

## Choice

**Actions return the cursor of the update they cause,** so that a client can
confirm an optimistic change once its feed has passed that cursor
(repo-scaffolding 0022):

- `PromptSession` answers `{ messageId, cursor }`, the cursor of its
  `user_message`. A retry with the same idempotency key answers the first
  message's cursor.
- A new call, `ResolvePermissionRequest`, answers `{ cursor }`, the cursor of
  the `permission_resolved`. `AnswerPermissionRequest` stays as it was,
  answering nothing, for clients from before it.
- `SetSessionConfig`, `CloseSession` and the new `RenameSession` answer the
  `Session`, whose `headCursor` is at or past their update.
- `CancelSession`, `RemoveSessionWorktree` and `RemoveProject` still answer
  nothing: a client changes nothing optimistically for them.
- From now on a new call answers a struct, never nothing, so that a field can be
  added later.

**The other direction of compatibility.** agent-manager-core 0011 promises that
a newer Agent Manager never breaks an older client. A newer client cannot read
`PromptSession`'s answer from an older Agent Manager, which has no `cursor`. The
desktop app leaves the Agent Manager running when it quits (0002), so after an
update it can meet an older one: it checks the Agent Manager's version before
sending anything, and restarts an older one (step 6).

**Renaming:** `RenameSession(sessionId, title)`, under the session's lock,
logged as `session_info_update`. A closed session can be renamed. The same title
again logs nothing. A title cannot be cleared.

## Options rejected

- **Changing `AnswerPermissionRequest` to answer a cursor.** A test shows an
  older client failing on it: where it expects nothing, Effect's decoding
  refuses a value ("Expected null"). An older client that expects a struct
  ignores a new field, which is why the struct rule above keeps later changes
  safe.
- **Optional cursor fields.** Every client would need a second path for an
  answer without one, for an Agent Manager that is never older than the client
  once step 6 checks the version.
- **Confirming by id alone,** watching for the `user_message` or
  `permission_resolved` of a known id. It works for these two, but 0022 names
  the cursor, and one rule for every action is simpler to build and test.
- **A cursor from `CancelSession`.** The client shows nothing optimistically
  when cancelling; the stopped turn arrives through the feed.
- **Refusing to rename a closed session.** In the list, its title is all that
  tells a closed session apart, and the log already takes updates after closing
  (removing the worktree).
- **Clearing a title.** `session_info_update` cannot say "no title" without a
  change to its schema, and nothing needs it yet.

## Rationale

Optimistic answers to permission prompts are in 0022's plan, and they need a
point at which the client knows the server has caught up. Adding a call keeps
every older client working, as 0011 requires; the newer-client direction is
covered by the version check rather than by weakening the schema.
