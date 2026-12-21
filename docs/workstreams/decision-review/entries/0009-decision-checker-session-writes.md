---
id: 01a2903d-26de-7b87-8d02-8d7cb8b6cd1e
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T21:37:36Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-the-checker.md
  - packages/protocol/src/ManagerCoordinatorRpcs.ts
  - apps/workstream-coordinator/src/WorkstreamStore.ts
---

## Choice

The Agent Manager sets `role: "checker"` on `AttachStartedSession` when starting
a checker. It uses the same stage transition as any session started in a
workstream. The Coordinator records the role in the attachment transaction,
keyed by session ID. The role survives a move, detachment or restart. Sessions
without a declaration have the ordinary agent role.

The manager group's `WriteSessionCheck` is the checker session's only agent
write. Checker sessions retain the usual reads. The Coordinator checks the
session's role and current attachment, then validates the report and every
decision against earlier entries of the expected kind in that workstream. The
Agent Manager is responsible for selecting the decisions from the reporting
session's interval. A check uses the session's usual idempotency scope and
appends one change. A retry returns the original check and cursor, including
after the session moves.

## Options rejected

- **Accepting a role on each check write.** The Coordinator would have no prior
  declaration against which to verify the writer.
- **Keeping the role on the attachment.** The Coordinator deletes an attachment
  on detach, which would make a reattached checker an ordinary agent.
- **Allowing normal agent writes from a checker.** A second path to writing
  decisions or reports would let the checker change the record it is evaluating
  and could start another checker.

## Rationale

The Agent Manager already names the session for every tool call. Declaring its
role when it attaches the session lets the Coordinator enforce the write limit
where it holds the record.
