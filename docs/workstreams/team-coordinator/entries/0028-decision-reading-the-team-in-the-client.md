---
id: 01a2a6a6-4bfc-7258-97df-c4a23757ec3c
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T06:04:06Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0008-decision-team-screens.md
  - 0017-decision-whose-a-session-is.md
  - 0020-decision-cache-projections-restated.md
  - 0022-decision-transcript-upload-and-reads.md
  - 0026-decision-copying-a-workstream-and-switching-coordinators.md
  - packages/client/src/TeamClient.ts
---

## Choice

Members, machines and invitations are three cached projections of the change
log. The authenticated membership read also names the connection's member, role
and enrolled machine, if any, and the Coordinator's local member. The client
reads its own current role from the live member projection. It resolves a
stamped author's name from the member record and also returns the written name.
An unstamped author keeps the written name. Only a matching member id marks an
author as "You."

An attachment carries its existing owner's enrolled machine id, when it has one.
An attachment from before enrolment belongs to the Coordinator's own machine.
The client joins the machine and member records when it shows the attachment. An
import records the destination owner. A detach keeps the last attachment's owner
when the feed saw it. The app verifies a session with its Agent Manager before
sending `AttachSession` or `DetachSession`. It treats a session in the local
list as writable even when its attachment names an earlier enrolment. The
Coordinator decides the write. A definite missing session from the Agent Manager
lets the transcript reader use the Coordinator. It keeps the original cut count
by update cursor through replay. The inbox shows decisions from this Agent
Manager's sessions and from attachments belonging to any of this member's
machines. Input requests come only from this Agent Manager. The sidebar and dock
badge use the same count as the inbox. The count stays marked stale until the
session list and the Coordinator feeds needed to determine ownership are live.
Existing decisions set the alert baseline after those reads are ready.

A team write keeps the latest action in its slot. Invitation creation uses the
submission key, withdrawal uses the invitation, role change and member
revocation each use the affected member, machine revocation uses the machine,
and self-rename has one slot. Confirmation takes the write receipt and the
committed projection at or past its cursor, with the affected record present.
The reply and feed have 15 seconds together. A lost reply is unconfirmed. A
retry uses the original request and key. Only the original caller's result can
hold the invitation code. If that reply is lost, a recovered receipt cannot
supply a code. An admin can withdraw that invitation and make another.

The client stops retrying when the selected team Coordinator identifies its
machine challenge as refused. An unknown enrolment gets the same refusal as a
revoked one because neither credential can connect. A Coordinator that cannot
read its store does not know, so it answers 503 without that mark, and the
client takes it as a Coordinator that does not answer and keeps trying. Other
HTTP errors stay connection problems. The desktop reports join, leave and
transfer outcomes as plain data across preload. Definite refusals carry a reason
and, for a library conflict, the affected workflow name.

## Options rejected

- **Matching names or Agent Manager ids for identity.** A name can change, and
  several enrolments can claim the same Agent Manager id.
- **Confirming from feed rows alone.** A teammate can make the same change. The
  receipt ties the confirmation to this submission.
- **Keeping invitation codes with pending actions.** A later screen or cache
  read could surface a credential intended for the form that asked for it.
- **Reading an IPC exception's message in the renderer.** Electron drops custom
  fields when it serializes a rejection, and wording can change.

## Rationale

The client can identify the engineer and the owning machine without guessing
from names. It can show what a write did, or that its result is still unknown,
without exposing the one-time code beyond the caller that asked for it.
