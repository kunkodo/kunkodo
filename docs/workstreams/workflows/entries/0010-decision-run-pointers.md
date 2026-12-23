---
id: 01a29e2f-797c-772d-8d2d-be8506f81772
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:37:21Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0005-decision-outside-writes.md
  - docs/workstreams/evidence-pointers-jira/entries/0004-decision-pointer-entries.md
  - docs/workstreams/evidence-pointers-jira/entries/0007-decision-evidence-and-pointers-on-the-wire.md
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - packages/protocol/src/Workstream.ts
  - apps/workstream-coordinator/src/WorkstreamStore.ts
---

## Choice

A run's outside write is recorded as an entry of the workstream the run is for,
written by the Agent Manager with `WriteWorkflowPointer`:

- **A kind of its own, `workflow_pointer`,** beside a session's `pointer`. It
  holds the workflow (id, name and version), the run (the Agent Manager's id,
  the run's, the step's and its iteration), what was done and the linked item. A
  `pointer` requires a session's turn and a tool call, which a run has not, and
  a client from before workflows would fail on one without them; it skips a kind
  it does not know.
- **Authored by the workflow:** `{ type: "workflow", name }`, a new author type
  beside `person` and `agent`, which is read open. The name is the version's in
  the library, never the caller's.
- **What was done** is `commented`, `labels_changed` with the labels added and
  removed, `closed`, `reopened`, or `transitioned` with the status reached: what
  0005 lets a workflow write, and no more.
- **The item** is a pull request, an issue or a Jira issue, read from its
  address by the Coordinator, and polled from then on as any pointer's is. What
  was done must be something done to such an item, or the entry is refused
  (`WorkflowActionNotOnItem`): a transition only at a Jira site, labels and a
  state only at a forge. No session follows it.
- **Not tied to the enablement being live.** A run that finishes after its
  workflow was disabled still made its write. The version, any of the
  workflow's, and the workstream must exist.
- **Only from the enablement's Agent Manager, and for its workflow:** any other
  is refused with `EnablementMismatch`, in the write's transaction. The first
  call for an enablement binds it to its Agent Manager and workflow. For one
  that no event starts that is usually its first run's pointer, which leaves it
  at revision 0; an `EndWorkflowSubscription` that comes first, as when it is
  disabled before it ever ran, binds it at revision 1 (0009). The idempotency
  key of every call for an enablement is scoped to it and to the Agent Manager
  that names it, so no other gets its answers.

## Options rejected

- **The engineer as the author.** The write is made as the engineer at the
  forge, but the entry says what happened, and the engineer did not write it: a
  `person` in the record is someone who decided something.
- **The agent whose step came before.** A workflow may write with no agent step
  at all, and an agent's message posted by a run was not posted by the agent.
- **`{ type: "kunkodo" }`,** rejected in evidence-pointers-jira 0007 for a
  session's pointers: it would not say which workflow, which is what a reader
  wants to know.
- **The `pointer` kind with an optional turn.** It would break older clients'
  feeds at that entry.
- **The action as one word,** as a session's pointer has. A label or a status is
  what a reader of the record looks for, and it is known here, where a session's
  is only guessed from a command.

## Rationale

0005 has each write in the record, marked as the workflow's run. A kind and an
author of its own say so to every reader, and an older one passes over it.
