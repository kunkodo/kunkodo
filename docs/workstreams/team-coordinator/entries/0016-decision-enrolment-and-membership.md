---
id: 01a2a3fd-fc43-7cf9-829c-79b1d9315ba0
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T17:41:01Z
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
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - 0003-decision-members-and-machines.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - packages/protocol/src/Team.ts
  - apps/workstream-coordinator/src/TeamStore.ts
---

## Choice

A Coordinator with Postgres, a non-default listen host or a public authority
starts in team mode when its database is empty. An existing solo database with
recorded changes keeps its configured engineer as the first local member even if
the operator configures a public address during the upgrade. A bootstrap
invitation already in the log identifies a team still awaiting enrolment. Once
assigned, the first member stays the identity of the local token for client
writes, including after a rename. Health and Shutdown work with the local token
while a new team awaits enrolment.

A new team writes `admin-code` with mode 0600 before committing its bootstrap
invitation. A restart while still empty replaces the code and expires the
previous invitation. When used, the desktop can send the first member's name
beside the machine label. A caller that sends only a label uses it as the first
admin's name. The file can be discarded after enrolment because the database
marks the code used. A secret, hash or code is never in a change log entry.

Members can list the roster and enrol more of their own machines with `Invite`
without a name. An invitation with a name requires an admin and creates an
ordinary member when used. Active admins can change roles, revoke members or
machines, and withdraw any unused, unexpired invitation. The store refuses any
change that removes the last active admin. Invitations record the issuing member
and, for an enrolled connection, the issuing machine. Bootstrap invitations have
neither. Demoting an inviter expires their unused invitations for new members.
Revoking a member expires all their unused invitations. Revoking a machine
expires the unused invitations issued by that machine. The same transaction logs
the expirations and the role change, revocation or withdrawal. Team changes
carry the member id acting on them where the change has a human actor.

The code's SHA-256 hash is its lookup key. The route checks for a live
invitation before taking the change-log write lock, then checks it again within
the enrolment transaction. An invitation's receipt can be replayed by its
idempotency key, and its code appears only in the original response.

Step 3 enables machine credentials on the client group. Step 4 opens the manager
group to machines when session and enablement ownership go into the store. The
local Agent Manager can still use its existing protocol.

## Options rejected

- Selecting team mode only from Postgres. A SQLite-backed Coordinator can accept
  clients through a configured proxy and also needs an initial admin.
- Creating the first member when the invite is issued. The first admin names
  themselves at enrolment, and an unused invitation has enrolled nobody.
- Keeping the plaintext code in the idempotency receipt, or minting a new one
  whenever a request retries. The first would disclose it again and the second
  would change the meaning of a retry.
- Letting an admin remove the last active admin. The team could lose its only
  way to admit or revoke machines.
- Letting enrolled machines use the old manager group before step 4. The old
  calls name sessions and managers in their payload, so they cannot enforce
  which work belongs to the caller's machine.

## Rationale

The store remains the authority for profiles and access decisions, even when
clients have an older roster. Bootstrap gives the operator one private code from
an empty database and avoids a second administrative protocol. The same
enrolment exchange then works for additional members and their machines.
